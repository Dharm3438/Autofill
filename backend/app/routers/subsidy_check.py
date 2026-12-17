"""
Portal page (admin only, `subsidy:check`): upload the portal's MIS export and
its application list (either, or both together: the list's status is up to
date, the MIS has the dates, subsidy amounts and loans). One upload feeds both tabs: Status (every customer's portal stage, what moved,
what to do on the portal) and Subsidy (whose subsidy came in that isn't ticked
here, tick them).

POST /api/subsidy-check              upload the file(s) (`files`) → sync portal status, compare, save the check
GET  /api/subsidy-check              past checks (newest first), counts only
GET  /api/subsidy-check/{id}         one check with its lists
POST /api/subsidy-check/{id}/mark    {customer_ids}: tick Subsidy Received for those
                                     in the check's `new` list, with the portal's
                                     disbursed date, "Done by" Portal MIS

The status sync is services/portal_status.py: an upload writes each customer's
`portal`, `loan`, `portal_found` and `portal_stage` (only where they changed),
nothing else. The subsidy comparison is services/subsidy_check.py; only Mark ticks steps (through
services/work_steps.tick, source "portal") and saves the portal's subsidy
amount + disbursed date on the customer's `portal` (Request payments reads
portal.subsidy_amount).
"""
from datetime import datetime, timezone

from bson import ObjectId
from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from pydantic import BaseModel, Field
from pymongo import UpdateOne

from ..core.database import get_db
from ..core.permissions import P, parse_object_id, require
from ..models.installation import SUBSIDY_STEP
from ..services import activity, portal_status, work_steps
from ..services.subsidy_check import (
    CUSTOMER_FIELDS, PORTAL_MIS_BY, NotMisFile, combine, compare, read_portal_file,
)

router = APIRouter(prefix="/subsidy-check", tags=["subsidy-check"])

MAX_BYTES = 10 * 1024 * 1024  # the MIS export is ~300 KB for 800 applications
HISTORY_LIMIT = 30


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
    }


def _full(doc: dict) -> dict:
    ticked = set(doc.get("ticked") or [])
    return {
        **_summary(doc),
        "new": [{**r, "ticked": r["customer_id"] in ticked} for r in doc.get("new") or []],
        "coming": doc.get("coming") or [],
        "look": doc.get("look") or [],
        "status": doc.get("status"),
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
    updates = status.pop("updates")
    if updates:
        await db.customers.bulk_write([UpdateOne({"_id": oid}, {"$set": fields}) for oid, fields in updates],
                                      ordered=False)
    # Without the MIS there are no disbursed dates or amounts: no subsidy comparison.
    result = compare(lines, customers) if mis[1] else {"counts": {"lines": len(lines)}, "new": [], "coming": [],
                                                       "look": []}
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
        "ticked": [],
    }
    res = await db.subsidy_checks.insert_one(doc)
    doc["_id"] = res.inserted_id
    await activity.record("subsidy_check_uploaded", user, detail={
        "file": doc["file_name"], "files": doc["files"], "counts": result["counts"], "status": status["summary"]})
    return {"success": True, "data": _full(doc)}


@router.get("")
async def list_checks(user=Depends(require(P.SUBSIDY_CHECK))):
    db = get_db()
    docs = [d async for d in db.subsidy_checks.find({}, {"new": 0, "coming": 0, "look": 0, "status.moves": 0,
                                                                     "status.todo": 0, "status.look": 0})
            .sort("at", -1).limit(HISTORY_LIMIT)]
    return {"success": True, "data": [_summary(d) for d in docs]}


@router.get("/{check_id}")
async def get_check(check_id: str, user=Depends(require(P.SUBSIDY_CHECK))):
    return {"success": True, "data": _full(await _check(get_db(), check_id))}


class MarkIn(BaseModel):
    customer_ids: list[str] = Field(..., min_length=1, max_length=2000)


async def _save_portal_subsidy(db, oid: ObjectId, row: dict) -> None:
    """The portal's amount + disbursed date onto customer.portal (a missing or
    null `portal` becomes a new sub-document)."""
    fields = {"subsidy_disbursed_on": row["date"]}
    if row.get("amount"):
        fields["subsidy_amount"] = row["amount"]
    res = await db.customers.update_one({"_id": oid, "portal": {"$type": "object"}},
                                        {"$set": {f"portal.{k}": v for k, v in fields.items()}})
    if res.matched_count == 0:
        await db.customers.update_one({"_id": oid, "portal": {"$not": {"$type": "object"}}},
                                      {"$set": {"portal": fields}})


@router.post("/{check_id}/mark")
async def mark_received(check_id: str, body: MarkIn, user=Depends(require(P.SUBSIDY_CHECK))):
    db = get_db()
    doc = await _check(db, check_id)
    rows = {r["customer_id"]: r for r in doc.get("new") or []}
    wanted = list(dict.fromkeys(body.customer_ids))
    unknown = [cid for cid in wanted if cid not in rows]
    if unknown:
        raise HTTPException(status_code=400, detail="Some customers aren't in this check's list. Reload the page.")

    ticked, already, failed = [], [], []
    for cid in wanted:
        row = rows[cid]
        try:
            out = await work_steps.tick(db, cid, [SUBSIDY_STEP], source="portal", user=user,
                                        completed_date=row["date"], fixed_by=PORTAL_MIS_BY)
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
            "ticked": [{"name": rows[c].get("name"), "date": rows[c]["date"], "amount": rows[c].get("amount")}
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
            "data": {"check": _full(doc), "ticked": ticked, "already": already, "failed": failed}}
