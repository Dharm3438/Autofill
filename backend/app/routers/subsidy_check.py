"""
Portal page (admin only, `subsidy:check`): upload the portal's MIS export and
its application list (either, or both together: the list's status is up to
date, the MIS has the dates, subsidy amounts and loans). One upload feeds both tabs: Status (every customer's portal stage, what moved,
what to do on the portal) and Subsidy (whose subsidy came in that isn't ticked
here, tick them).

POST /api/subsidy-check              upload the file(s) (`files`) → sync portal status, compare, save the check
GET  /api/subsidy-check              past checks (newest first), counts only
GET  /api/subsidy-check/{id}         one check with its lists
GET  /api/subsidy-check/received     ?date_from&date_to&by=portal|ticked: whose subsidy came in, with the
                                     amount and the balance due (the day-wise sheet to share)
POST /api/subsidy-check/{id}/apply-status  {customer_ids, details}: save the status changes the admin
                                     approved (the upload itself saves nothing)
POST /api/subsidy-check/{id}/mark    {customer_ids}: tick Subsidy Received for those
                                     in the check's lists: `new` with the portal's
                                     disbursed date, "Done by" Portal MIS; `awaited` and
                                     `coming` (no date yet; newest upload only) with today,
                                     source "portal_check", until a later MIS has the date
POST /api/subsidy-check/{id}/not-yet {customer_id, on}: checked on the portal by hand,
                                     not there yet (kept on the customer, so it
                                     outlives the next upload)

The status sync is services/portal_status.py: an upload works out each customer's
`portal`, `loan`, `portal_found` and `portal_stage` changes and keeps them on the check as
`pending`; nothing is written to customers until the admin approves (apply-status). The
Status tab lists the stage moves and the customers missing from the portal, each with a tick. The subsidy comparison is services/subsidy_check.py; only Mark ticks steps (through
services/work_steps.tick, source "portal" / "portal_check"). An upload changes a step in one
case: the real date of a subsidy ticked before the MIS had it is filled in (`dated`). Mark also saves the portal's subsidy
amount + disbursed date on the customer's `portal` (Request payments reads
portal.subsidy_amount).
"""
from datetime import date, datetime, time, timedelta, timezone
from typing import Literal

from bson import ObjectId
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field
from pymongo import UpdateOne

from ..core.database import get_db
from ..core.localtime import BUSINESS_TZ, local_today
from ..core.permissions import P, parse_object_id, require
from ..models.installation import SUBSIDY_STEP
from ..services import activity, portal_status, work_steps
from ..services.zones import fill_zones
from ..services.subsidy_check import (
    AWAITED_SOURCE, CUSTOMER_FIELDS, PORTAL_BY, PORTAL_MIS_BY, SHEET_FIELDS, NotMisFile, combine, compare,
    read_portal_file, sheet_row,
)

router = APIRouter(prefix="/subsidy-check", tags=["subsidy-check"])

MAX_BYTES = 10 * 1024 * 1024  # the MIS export is ~300 KB for 800 applications
HISTORY_LIMIT = 30
SHEET_MAX_DAYS = 366


def _who(user) -> str | None:
    return activity.user_label(user)


def _summary(doc: dict) -> dict:
    return {
        "id": str(doc["_id"]),
        "at": doc["at"],
        "by_name": doc.get("by_name"),
        "file_name": doc.get("file_name"),
        "files": doc.get("files") or {"mis": doc.get("file_name")},
        # A list-only upload has no subsidy comparison (no disbursed dates).
        "subsidy_checked": doc.get("subsidy_checked", True),
        "counts": doc.get("counts") or {},
        "ticked_count": len(doc.get("ticked") or []),
        "last_marked_at": doc.get("last_marked_at"),
        # Checks made before the status sync have no `status`.
        "status_counts": (doc.get("status") or {}).get("counts"),
        "status_summary": (doc.get("status") or {}).get("summary"),
        "status_match": (doc.get("status") or {}).get("match"),   # none on checks made before it existed
    }


def _approval_ids(doc: dict) -> tuple[set, set]:
    """(ids the admin ticks one by one: stage moves + missing, ids refreshed together as "details")."""
    status = doc.get("status") or {}
    listed = {p["customer_id"] for m in status.get("moves") or [] for p in m["people"]}
    listed |= {r["customer_id"] for r in status.get("missing") or []}
    pending = {p["customer_id"] for p in doc.get("pending") or []}
    return listed & pending, pending - listed


def _approval(doc: dict) -> dict:
    """What still waits for approval. Checks made before approval existed have no `pending`."""
    applied = set(doc.get("applied") or [])
    listed, details = _approval_ids(doc)
    return {"ticks": sorted(listed - applied),      # rows still waiting for a tick
            "details": len(details - applied),      # plain refreshes that move nobody
            "waiting": len((listed | details) - applied)}


def _checked_day(customer: dict) -> str | None:
    """India's day the admin last saw "not yet" on the portal for this customer."""
    at = (customer.get("subsidy_not_yet") or {}).get("at")
    return datetime.fromisoformat(at).astimezone(BUSINESS_TZ).date().isoformat() if at else None


async def _is_newest(db, doc: dict) -> bool:
    # _id breaks a tie: two uploads can carry the same millisecond.
    last = [d async for d in db.subsidy_checks.find({}, {"_id": 1}).sort([("at", -1), ("_id", -1)]).limit(1)]
    return not last or last[0]["_id"] == doc["_id"]


async def _full(db, doc: dict) -> dict:
    """The check with its lists as the customers are now: `ticked` follows the
    step (ticked or unticked in Manage since), `checked_on` the last Not yet."""
    lists = {k: doc.get(k) or [] for k in ("new", "awaited", "coming")}
    ids = {r["customer_id"] for rows in lists.values() for r in rows if r.get("customer_id")}
    now = {str(c["_id"]): c async for c in db.customers.find(
        {"_id": {"$in": [ObjectId(i) for i in ids]}}, {"installation_steps": 1, "subsidy_not_yet": 1})}
    today = local_today().isoformat()

    def row(r):
        c = now.get(r.get("customer_id"))
        if c is None:
            return {**r, "ticked": r.get("customer_id") in (doc.get("ticked") or []), "gone": bool(r.get("customer_id"))}
        step = next((s for s in c.get("installation_steps") or [] if s.get("key") == SUBSIDY_STEP), {})
        checked = _checked_day(c)
        return {**r, "ticked": step.get("status") == "done", "checked_on": checked, "checked_today": checked == today}

    return {
        **_summary(doc),
        "newest": await _is_newest(db, doc),
        **{k: [row(r) for r in rows] for k, rows in lists.items()},
        "dated": doc.get("dated") or [],
        "look": doc.get("look") or [],
        "status": doc.get("status"),
        "approval": _approval(doc),
    }


async def _check(db, check_id: str) -> dict:
    doc = await db.subsidy_checks.find_one({"_id": parse_object_id(check_id)})
    if not doc:
        raise HTTPException(status_code=404, detail="Subsidy check not found")
    return doc


async def _read_files(uploads: list[UploadFile]) -> dict:
    """{"mis": (name, lines), "list": (name, lines)}: each file told apart by its columns."""
    if not uploads:
        raise HTTPException(status_code=400, detail="Choose the MIS export and/or the application list")
    if len(uploads) > 2:
        raise HTTPException(status_code=400, detail="Upload at most two files: the MIS export and the application list")
    found = {}
    for up in uploads:
        name = (up.filename or "")[:200] or None
        data = await up.read()
        if not data:
            raise HTTPException(status_code=400, detail=f"{name or 'The file'} is empty")
        if len(data) > MAX_BYTES:
            raise HTTPException(status_code=413, detail=f"{name or 'The file'} is bigger than 10 MB. Is it a portal file?")
        try:
            kind, lines = read_portal_file(data, name or "")
        except NotMisFile as e:
            raise HTTPException(status_code=422, detail=f"{name}: {e}" if name else str(e))
        if kind in found:
            what = "MIS exports" if kind == "mis" else "application lists"
            raise HTTPException(status_code=400, detail=f"Both files are {what}. Upload one MIS export and one application list.")
        if not lines:
            raise HTTPException(status_code=422, detail=f"{name or 'The file'} has no applications in it")
        found[kind] = (name, lines)
    return found


@router.post("")
async def upload_check(files: list[UploadFile] = File(default=[]), file: UploadFile | None = File(default=None),
                       user=Depends(require(P.SUBSIDY_CHECK))):
    found = await _read_files([*files, *([file] if file else [])])   # `file`: pages opened before
    mis = found.get("mis", (None, None))
    listed = found.get("list", (None, None))
    lines = combine(mis[1], listed[1])

    db = get_db()
    customers = [c async for c in db.customers.find({}, {**CUSTOMER_FIELDS, **portal_status.SYNC_FIELDS})]
    now = datetime.now(timezone.utc).isoformat()
    status = portal_status.sync(lines, customers, now)
    updates = status.pop("updates")      # kept on the check; written only on approval
    # Without the MIS there are no disbursed dates or amounts: no subsidy comparison.
    result = compare(lines, customers) if mis[1] else {"counts": {"lines": len(lines)}, "new": [], "awaited": [],
                                                       "coming": [], "dated": [], "look": []}
    result["dated"] = await _fill_dates(db, result, user)
    for ln in lines:      # the full MIS values aren't kept on the check
        ln.pop("mis", None)
    doc = {
        "at": now,
        "by": str(user["_id"]) if user.get("_id") is not None else None,
        "by_name": _who(user),
        "file_name": " + ".join(n for n in (mis[0], listed[0]) if n) or None,
        "files": {"mis": mis[0], "list": listed[0]},
        "subsidy_checked": bool(mis[1]),
        **result,
        "status": status,
        "pending": [{"customer_id": str(oid), "fields": fields} for oid, fields in updates],
        "applied": [],
        "ticked": [],
    }
    res = await db.subsidy_checks.insert_one(doc)
    doc["_id"] = res.inserted_id
    await activity.record("subsidy_check_uploaded", user, detail={
        "file": doc["file_name"], "files": doc["files"], "counts": result["counts"], "status": status["summary"]})
    return {"success": True, "data": await _full(db, doc)}


@router.get("")
async def list_checks(user=Depends(require(P.SUBSIDY_CHECK))):
    db = get_db()
    docs = [d async for d in db.subsidy_checks.find({}, {"new": 0, "awaited": 0, "coming": 0, "dated": 0, "look": 0, "pending": 0, "status.moves": 0,
                                                                     "status.todo": 0, "status.look": 0,
                                                                     "status.missing": 0, "status.match_lists": 0})
            .sort("at", -1).limit(HISTORY_LIMIT)]
    return {"success": True, "data": [_summary(d) for d in docs]}


def _utc_start(day: date) -> str:
    """When India's `day` starts, as the UTC text `ticked_at` is stored in."""
    return datetime.combine(day, time.min, BUSINESS_TZ).astimezone(timezone.utc).isoformat()


@router.get("/received")     # before /{check_id}
async def received(date_from: date, date_to: date, by: Literal["portal", "ticked"] = "portal",
                   user=Depends(require(P.SUBSIDY_CHECK, P.PAYMENTS_MANAGE))):
    """`by` = which day counts: the subsidy's date, or the day it was ticked here."""
    if date_to < date_from:
        raise HTTPException(status_code=422, detail="The To date is before the From date")
    if (date_to - date_from).days > SHEET_MAX_DAYS:
        raise HTTPException(status_code=422, detail="Choose at most one year")
    when = ({"completed_date": {"$gte": date_from.isoformat(), "$lte": date_to.isoformat()}} if by == "portal"
            else {"ticked_at": {"$gte": _utc_start(date_from), "$lt": _utc_start(date_to + timedelta(days=1))}})
    query = {"installation_steps": {"$elemMatch": {"key": SUBSIDY_STEP, "status": "done", **when}}}
    rows = [sheet_row(c) async for c in get_db().customers.find(query, SHEET_FIELDS)]
    rows.sort(key=lambda r: r["name"] or "")
    rows.sort(key=lambda r: r["date"] or "", reverse=True)      # newest day first, names A-Z in a day
    return {"success": True, "data": rows}


@router.get("/{check_id}")
async def get_check(check_id: str, user=Depends(require(P.SUBSIDY_CHECK))):
    return {"success": True, "data": await _full(get_db(), await _check(get_db(), check_id))}


class MarkIn(BaseModel):
    customer_ids: list[str] = Field(..., min_length=1, max_length=2000)


async def _save_portal_subsidy(db, oid: ObjectId, row: dict) -> None:
    """The portal's amount + disbursed date (what the row has of them) onto
    customer.portal (a missing or null `portal` becomes a new sub-document)."""
    fields = {k: v for k, v in (("subsidy_disbursed_on", row.get("date")), ("subsidy_amount", row.get("amount"))) if v}
    if not fields:
        return
    res = await db.customers.update_one({"_id": oid, "portal": {"$type": "object"}},
                                        {"$set": {f"portal.{k}": v for k, v in fields.items()}})
    if res.matched_count == 0:
        await db.customers.update_one({"_id": oid, "portal": {"$not": {"$type": "object"}}},
                                      {"$set": {"portal": fields}})


async def _fill_dates(db, result: dict, user) -> list[dict]:
    """The MIS now has the date of subsidies ticked before it did: put it on the
    step. One that can't be saved goes to "Needs a look" instead. Returns those filled."""
    filled = []
    for r in result.get("dated") or []:
        try:
            if not await work_steps.portal_date(db, r["customer_id"], SUBSIDY_STEP, day=r["date"],
                                                by=PORTAL_MIS_BY, user=user):
                continue      # changed in Manage meanwhile: theirs stays
            await _save_portal_subsidy(db, ObjectId(r["customer_id"]), r)
            filled.append(r)
        except HTTPException:
            result["look"].append({**r, "kind": "date_differs"})
            result["counts"]["look"] += 1
    return filled


@router.post("/{check_id}/mark")
async def mark_received(check_id: str, body: MarkIn, user=Depends(require(P.SUBSIDY_CHECK))):
    db = get_db()
    doc = await _check(db, check_id)
    rows = {r["customer_id"]: r for k in ("new", "awaited", "coming") for r in doc.get(k) or [] if r.get("customer_id")}
    wanted = list(dict.fromkeys(body.customer_ids))
    unknown = [cid for cid in wanted if cid not in rows]
    if unknown:
        raise HTTPException(status_code=400, detail="Some customers aren't in this check's list. Reload the page.")
    if any(not rows[cid].get("date") for cid in wanted) and not await _is_newest(db, doc):
        raise HTTPException(status_code=409, detail="A newer upload exists. Mark them from that one.")

    ticked, already, failed = [], [], []
    for cid in wanted:
        row = rows[cid]
        try:
            dated = bool(row.get("date"))      # no date: today, until a later MIS has the real one
            out = await work_steps.tick(db, cid, [SUBSIDY_STEP], source="portal" if dated else AWAITED_SOURCE,
                                        user=user, completed_date=row.get("date"),
                                        fixed_by=PORTAL_MIS_BY if dated else PORTAL_BY)
        except HTTPException as e:
            failed.append({"customer_id": cid, "name": row.get("name"), "reason": str(e.detail)})
            continue
        (ticked if SUBSIDY_STEP in out["ticked"] else already).append(cid)
        await _save_portal_subsidy(db, ObjectId(cid), row)

    done = ticked + already
    if done:
        await db.subsidy_checks.update_one(
            {"_id": doc["_id"]},
            {"$addToSet": {"ticked": {"$each": done}},
             "$set": {"last_marked_at": datetime.now(timezone.utc).isoformat()}})
    if ticked:
        await activity.record("subsidy_check_marked", user, detail={
            "file": doc.get("file_name"),
            "ticked": [{"name": rows[c].get("name"), "date": rows[c].get("date"), "amount": rows[c].get("amount")}
                       for c in ticked],
        })
    doc = await _check(db, check_id)
    n = len(ticked)
    msg = f"Subsidy Received ticked for {n} customer{'s' if n != 1 else ''}"
    if already:
        msg += f"; {len(already)} were already ticked"
    if failed:
        msg += f"; {len(failed)} couldn't be ticked"
    return {"success": True, "message": msg,
            "data": {"check": await _full(db, doc), "ticked": ticked, "already": already, "failed": failed}}


class NotYetIn(BaseModel):
    customer_id: str
    on: bool = True      # False takes a mistaken "Not yet" back


@router.post("/{check_id}/not-yet")
async def not_yet(check_id: str, body: NotYetIn, user=Depends(require(P.SUBSIDY_CHECK))):
    db = get_db()
    doc = await _check(db, check_id)
    row = next((r for r in doc.get("coming") or [] if r.get("customer_id") == body.customer_id), None)
    if row is None:
        raise HTTPException(status_code=400, detail="This customer isn't in this check's list. Reload the page.")
    if not await _is_newest(db, doc):
        raise HTTPException(status_code=409, detail="A newer upload exists. Check them from that one.")
    mark = {"at": datetime.now(timezone.utc).isoformat(),
            "by": str(user["_id"]) if user.get("_id") is not None else None}
    res = await db.customers.update_one({"_id": ObjectId(body.customer_id)},
                                        {"$set": {"subsidy_not_yet": mark}} if body.on
                                        else {"$unset": {"subsidy_not_yet": ""}})
    if res.matched_count == 0:
        raise HTTPException(status_code=404, detail="Customer not found")
    if body.on:
        await activity.record("subsidy_not_yet", user, customer={"CONSUMER_NAME": row.get("name")},
                              customer_id=body.customer_id)
    return {"success": True, "data": await _full(db, doc)}


class ApplyIn(BaseModel):
    customer_ids: list[str] = Field(default_factory=list, max_length=5000)
    details: bool = False      # also save the plain refreshes (dates, loan) that move nobody


@router.post("/{check_id}/apply-status")
async def apply_status(check_id: str, body: ApplyIn, user=Depends(require(P.SUBSIDY_CHECK))):
    db = get_db()
    doc = await _check(db, check_id)
    if not await _is_newest(db, doc):
        raise HTTPException(status_code=409, detail="A newer upload exists. Approve from that one.")
    fields = {p["customer_id"]: p["fields"] for p in doc.get("pending") or []}
    listed, details = _approval_ids(doc)
    chosen = list(dict.fromkeys(body.customer_ids))
    if any(cid not in listed for cid in chosen):
        raise HTTPException(status_code=400, detail="Some customers aren't in this upload's list. Reload the page.")
    applied = set(doc.get("applied") or [])
    ids = [cid for cid in [*chosen, *(sorted(details) if body.details else [])] if cid not in applied]
    if not ids:
        raise HTTPException(status_code=400, detail="Nothing to approve")

    await db.customers.bulk_write([UpdateOne({"_id": ObjectId(cid)}, {"$set": fields[cid]}) for cid in ids],
                                  ordered=False)
    await fill_zones(db, [ObjectId(cid) for cid in ids])
    await db.subsidy_checks.update_one({"_id": doc["_id"]}, {"$addToSet": {"applied": {"$each": ids}}})

    status = doc.get("status") or {}
    moved = {p["customer_id"] for m in status.get("moves") or [] for p in m["people"]}
    gone = [r for r in status.get("missing") or [] if r["customer_id"] in set(ids)]
    await activity.record("portal_status_applied", user, detail={
        "file": doc.get("file_name"),
        "moved": len(moved & set(ids)), "details": len(set(ids) - moved - {r["customer_id"] for r in gone}),
        "missing": [{"name": r.get("name"), "from": r.get("last_stage_label")} for r in gone]})
    doc = await _check(db, check_id)
    return {"success": True, "message": f"Saved {len(ids)} customer{'s' if len(ids) != 1 else ''}",
            "data": await _full(db, doc)}
