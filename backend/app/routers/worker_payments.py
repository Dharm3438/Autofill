"""Worker payments: what each worker earned, what they were given, the balance.

Not a page of its own: the same panel opens from the side menu over any page, as
a tab on Site work and from the card in Installations -> Manage
(frontend components/workerPay/).

  GET    /worker-payments                      every worker's account in short
  GET    /worker-payments/worker/{id}          one worker: jobs + payments
  GET    /worker-payments/customer/{id}        one site: who did what, for how much
  PUT    /worker-payments/customer/{id}/gattu  how many gattu on the site
  POST   /worker-payments  ·  PUT /{id}        enter / correct a payment
  DELETE /worker-payments/{id}                 admin only
  PUT    /worker-payments/settings             rates + start date (admin only)
  PUT    /worker-payments/opening/{worker_id}  opening balance (admin only)

`worker_payments:record` (admin, installation) enters and corrects;
`worker_payments:manage` (admin) also deletes, sets rates and sees the totals.
"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pymongo.errors import DuplicateKeyError

from ..core.database import get_db
from ..core.errors import Conflict
from ..core.permissions import P, customer_scope, has_perm, parse_object_id, require
from ..models.installation import check_work_day
from ..models.worker_pay import (
    MAX_GATTU, GattuIn, OpeningIn, WorkerPaymentIn, WorkerPaySettingsIn, gattu_of,
)
from ..services import activity
from ..services.formatting import fmt_date, fmt_inr
from ..services.worker_pay import (
    READ, SETTINGS_ID, account_data, customer_jobs, load_settings, payment_out,
)

router = APIRouter(prefix="/worker-payments", tags=["worker-payments"])

RECORD = P.WORKER_PAYMENTS_RECORD
MANAGE = P.WORKER_PAYMENTS_MANAGE
_SUMMARY = ("id", "name", "active", "phone", "opening", "earned", "given", "balance")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _check_day(value, current=None, what="The date"):
    try:
        check_work_day(value, current, what)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


async def _worker(db, worker_id: str, current: str | None = None) -> dict:
    w = await db.catalog_items.find_one({"_id": parse_object_id(worker_id), "type": "worker"})
    if not w:
        raise HTTPException(status_code=404, detail="Worker not found")
    if w.get("active") is False and worker_id != current:
        raise HTTPException(status_code=422, detail=f"{w['value']} is hidden on the Workers list. Show them again first.")
    return w


@router.get("")
async def list_accounts(user=Depends(require(RECORD))):
    db = get_db()
    data = await account_data(db)
    s = data["settings"]
    workers = [
        {**{f: a[f] for f in _SUMMARY}, "jobs_count": len(a["jobs"])}
        for a in data["accounts"].values()
        if a["active"] or a["jobs"] or a["payments"] or a["opening"]
    ]
    workers.sort(key=lambda w: (-w["balance"], (w["name"] or "").lower()))
    out = {
        "start": s["start"], "versions": s["versions"], "updated_at": s["updated_at"],
        "workers": workers, "problems": data["problems"],
    }
    if has_perm(user, MANAGE):
        out["totals"] = {f: sum(w[f] for w in workers) for f in ("opening", "earned", "given", "balance")}
    return {"success": True, "data": out}


@router.get("/worker/{worker_id}")
async def get_account(worker_id: str, _user=Depends(require(RECORD))):
    data = await account_data(get_db())
    a = data["accounts"].get(worker_id)
    if not a:
        raise HTTPException(status_code=404, detail="Worker not found")
    return {"success": True, "data": {**a, "start": data["settings"]["start"]}}


# ── One site (the card in Installations → Manage) ─────────────────────────────
async def _site(db, customer_id: str, user: dict) -> dict:
    c = await db.customers.find_one({"$and": [{"_id": parse_object_id(customer_id)}, customer_scope(user)]}, READ)
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    return c


async def _site_answer(db, c: dict) -> dict:
    settings = await load_settings(db)
    jobs = customer_jobs(c, settings)
    ids = {}
    async for w in db.catalog_items.find({"type": "worker"}, {"value": 1}):
        ids[w["value"].lower()] = str(w["_id"])
    for j in jobs:
        j["worker_id"] = ids.get((j["worker"] or "").lower())
    return {
        "start": settings["start"], "jobs": jobs, "total": sum(j["amount"] or 0 for j in jobs),
        "gattu": gattu_of(c), "gattu_saved": c.get("gattu_count"), "gattu_max": MAX_GATTU,
    }


@router.get("/customer/{customer_id}")
async def get_site(customer_id: str, user=Depends(require(RECORD))):
    db = get_db()
    return {"success": True, "data": await _site_answer(db, await _site(db, customer_id, user))}


@router.put("/customer/{customer_id}/gattu")
async def set_gattu(customer_id: str, body: GattuIn, user=Depends(require(RECORD))):
    db = get_db()
    c = await _site(db, customer_id, user)
    old = c.get("gattu_count")
    if body.count != old:
        res = await db.customers.update_one({"_id": c["_id"], "gattu_count": body.base},
                                            {"$set": {"gattu_count": body.count}})
        if not res.matched_count:
            raise Conflict("Someone else just changed the gattu count. Check it and try again.")
        c["gattu_count"] = body.count
        await activity.record("gattu_changed", user, customer=c, detail={"from": old, "to": body.count})
    return {"success": True, "data": await _site_answer(db, c)}


# ── Payments ──────────────────────────────────────────────────────────────────
def _detail(doc: dict, **extra) -> dict:
    return {"worker": doc.get("worker_name"), "worker_id": doc.get("worker_id"),
            "amount": doc["amount"], "date": doc["date"], "mode": doc["mode"], "note": doc.get("note"), **extra}


async def _no_twin(db, body: WorkerPaymentIn, skip=None):
    """The same worker, amount and date is often one payment entered twice (by
    two people): ask before saving it."""
    if body.confirm_duplicate:
        return
    twin = await db.worker_payments.find_one(
        {"worker_id": body.worker_id, "amount": body.amount, "date": body.date, "_id": {"$ne": skip}})
    if twin:
        by = f", entered by {twin['created_by_name']}" if twin.get("created_by_name") else ""
        raise Conflict(f"₹{fmt_inr(body.amount)} to {twin['worker_name']} on {fmt_date(body.date)} is already saved{by}.",
                       conflict="duplicate")


async def _saved(db, doc: dict) -> dict:
    return {"success": True, "data": payment_out(doc, (await load_settings(db))["start"])}


@router.post("")
async def add_payment(body: WorkerPaymentIn, user=Depends(require(RECORD))):
    db = get_db()
    if body.client_key:
        same = await db.worker_payments.find_one({"client_key": body.client_key})
        if same:
            return await _saved(db, same)
    worker = await _worker(db, body.worker_id)
    _check_day(body.date)
    await _no_twin(db, body)
    now = _now()
    doc = {
        "worker_id": body.worker_id, "worker_name": worker["value"], "amount": body.amount, "date": body.date,
        "mode": body.mode, "note": body.note, "created_by": str(user["_id"]),
        "created_by_name": activity.user_label(user), "created_at": now, "updated_at": now,
    }
    if body.client_key:
        doc["client_key"] = body.client_key
    try:
        doc["_id"] = (await db.worker_payments.insert_one(doc)).inserted_id
    except DuplicateKeyError:   # the same form sent twice at once
        return await _saved(db, await db.worker_payments.find_one({"client_key": body.client_key}))
    await activity.record("worker_payment_added", user, detail=_detail(doc))
    return await _saved(db, doc)


@router.put("/settings")
async def save_settings(body: WorkerPaySettingsIn, user=Depends(require(MANAGE))):
    """Rates for work done from `rates_from` (a version of that day is replaced;
    earlier work keeps its rates) and the start date."""
    if not body.start or not body.rates_from:
        raise HTTPException(status_code=422, detail="Pick the dates")
    db = get_db()
    s = await load_settings(db)
    if s["updated_at"] != body.base:
        raise Conflict("Someone else just changed the rates. Reopen them and try again.")
    rates = body.rates.model_dump()
    versions = [v for v in s["versions"] if v["from"] != body.rates_from]
    versions = sorted([*versions, {"from": body.rates_from, "rates": rates}], key=lambda v: v["from"])
    now = _now()
    try:   # guarded on what was read; no settings saved yet = created here, once
        res = await db.app_meta.update_one(
            {"_id": SETTINGS_ID, "updated_at": body.base},
            {"$set": {"start": body.start, "versions": versions, "updated_at": now}}, upsert=body.base is None)
        saved = res.matched_count or res.upserted_id
    except DuplicateKeyError:
        saved = None
    if not saved:
        raise Conflict("Someone else just changed the rates. Reopen them and try again.")
    old = s["versions"][-1]["rates"]
    changes = {k: {"from": old.get(k), "to": v} for k, v in rates.items() if old.get(k) != v}
    if s["start"] != body.start:
        changes["start"] = {"from": s["start"], "to": body.start}
    await activity.record("worker_rates_changed", user, detail={"changes": changes, "from_day": body.rates_from})
    return {"success": True, "data": await load_settings(db)}


@router.put("/opening/{worker_id}")
async def save_opening(worker_id: str, body: OpeningIn, user=Depends(require(MANAGE))):
    db = get_db()
    worker = await _worker(db, worker_id, current=worker_id)
    field = f"opening.{worker['_id']}"
    s = await load_settings(db)
    old = int(s["opening"].get(worker_id) or 0)
    refused = Conflict("Someone else just changed this opening balance. Check it and try again.")
    if old != body.base:
        raise refused
    if old != body.amount:
        await db.app_meta.update_one({"_id": SETTINGS_ID}, {"$setOnInsert": {"updated_at": None}}, upsert=True)
        seen = s["opening"].get(worker_id)
        res = await db.app_meta.update_one({"_id": SETTINGS_ID, field: seen}, {"$set": {field: body.amount}})
        if not res.matched_count:
            raise refused
        await activity.record("worker_opening_changed", user, detail={
            "worker": worker["value"], "worker_id": worker_id, "from": old, "to": body.amount})
    return {"success": True, "data": {"worker_id": worker_id, "opening": body.amount}}


async def _entry(db, payment_id: str) -> dict:
    p = await db.worker_payments.find_one({"_id": parse_object_id(payment_id)})
    if not p:
        raise HTTPException(status_code=404, detail="This payment is no longer there. It may have been deleted.")
    return p


@router.put("/{payment_id}")
async def edit_payment(payment_id: str, body: WorkerPaymentIn, user=Depends(require(RECORD))):
    db = get_db()
    p = await _entry(db, payment_id)
    changed = Conflict("Someone else just changed this payment. Reopen it and try again.", conflict="payment")
    if p["updated_at"] != body.base:
        raise changed
    worker = await _worker(db, body.worker_id, current=p["worker_id"])
    _check_day(body.date, p["date"])
    if (body.worker_id, body.amount, body.date) != (p["worker_id"], p["amount"], p["date"]):
        await _no_twin(db, body, skip=p["_id"])
    new = {"worker_id": body.worker_id, "worker_name": worker["value"], "amount": body.amount,
           "date": body.date, "mode": body.mode, "note": body.note}
    changes = activity.field_changes(p, new, skip=("worker_id",))
    if not changes:
        return await _saved(db, p)
    new.update(updated_by=str(user["_id"]), updated_by_name=activity.user_label(user), updated_at=_now())
    res = await db.worker_payments.update_one({"_id": p["_id"], "updated_at": p["updated_at"]}, {"$set": new})
    if not res.matched_count:
        raise changed
    await activity.record("worker_payment_updated", user, detail=_detail({**p, **new}, changes=changes))
    return await _saved(db, {**p, **new})


@router.delete("/{payment_id}")
async def delete_payment(payment_id: str, user=Depends(require(MANAGE))):
    db = get_db()
    p = await _entry(db, payment_id)
    res = await db.worker_payments.delete_one({"_id": p["_id"]})
    if res.deleted_count:
        await activity.record("worker_payment_deleted", user, detail=_detail(p))
    return {"success": True}
