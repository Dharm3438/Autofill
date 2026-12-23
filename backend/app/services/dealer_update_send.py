"""Sending the dealers' daily updates on WhatsApp (MSG91 template with the dealer's PDF).

Two reports (`REPORTS`), each with its own template, pause switch and daily send:
  • payment   — panels pending / not started, money to collect (services/dealer_update.py).
  • agreement — Upload agreement pending: Aadhaar copy + signature to collect
                (services/dealer_agreement.py). Dealers with nothing left to send get none.

  • `load_updates(db, today)`   — every dealer's figures (services/dealer_update.py).
  • `send_one(...)`             — make the PDF, put it in R2, send the template to one number.
  • `run_daily(db, today)`      — the morning run: every dealer with a mobile, at most once a
                                  day each. Called by POST /api/dealer-updates/daily (the GitHub
                                  Actions timer) or by an admin's "Send to all now".

Both reports list only customers found on the government portal (`portal_found`, set by the
Portal page's upload), new and not on hold (`LISTED`).

Every send is a `dealer_update_sends` record {report (missing = payment), day, dealer, dealer_key, to, kind daily|manual|test,
status sending|sent|failed|delivered|read, request_id, error, figures, at, by}. A daily send carries
`daily_key` = "<day>:<dealer key>" (payment) / "<day>:agreement:<dealer key>" (unique index): claiming it before sending means a retried or
overlapping run never sends a dealer twice; a failed one can be tried again.

Settings live in `app_meta` _id "dealer_updates" (payment) / "dealer_updates_agreement":
{paused, template, language}. Paused stops only
the automatic morning run; an admin can still send by hand. New setups start paused.
"""
import asyncio
import re
from datetime import date, datetime, timedelta, timezone

from pymongo.errors import DuplicateKeyError

from ..core.config import settings
from ..models.customer import NEW_NOT_ON_HOLD, PORTAL_QUERIES
from . import activity, storage
from . import whatsapp as wa
from . import dealer_agreement as agr
from .dealer_update import FIELDS, build_dealer_updates, dealer_key, message_values
from .dealer_update_pdf import agreement_pdf, dealer_pdf
from .pdf_work import run_pdf

SETTINGS_ID = "dealer_updates"
DEFAULTS = {"paused": True, "template": "dealer_daily_update", "language": "mr"}
LINK_SECONDS = 7 * 24 * 3600          # WhatsApp fetches the PDF when it sends; a week is plenty
SENDING_STALE = timedelta(minutes=15)  # a "sending" claim older than this was cut off midway


# Who can be on any report: new, not on hold, and on the government portal's application list.
LISTED = {**NEW_NOT_ON_HOLD, **PORTAL_QUERIES["found"]}


def _payment_figures(update: dict) -> dict:
    t = update["totals"]
    return {
        "panels": t["panels"]["count"], "panels_to_collect": t["panels"]["to_collect"],
        "not_started": t["not_started"]["count"], "not_started_to_collect": t["not_started"]["to_collect"],
        "late": update["late"],
    }


# Each report: where its settings live, its default template, who it reads, how it builds, draws
# and fills the template, and whether a dealer gets a message at all.
REPORTS = {
    "payment": {
        "settings_id": SETTINGS_ID, "template": "dealer_daily_update", "key": "",
        "query": {}, "fields": FIELDS, "build": build_dealer_updates, "pdf": dealer_pdf,
        "values": message_values, "figures": _payment_figures, "stem": "update",
        "folder": "dealer-updates", "wanted": lambda u: True,
        "label": "payment update",
    },
    "agreement": {
        "settings_id": "dealer_updates_agreement", "template": "dealer_agreement_pending", "key": "agreement:",
        "query": {"portal_stage": "agreement"}, "fields": agr.FIELDS, "build": agr.build_agreement_updates,
        "pdf": agreement_pdf, "values": agr.agreement_values, "figures": agr.agreement_figures,
        "stem": "agreement_pending", "folder": "dealer-agreement", "wanted": lambda u: u["count"] > 0,
        "label": "agreement pending list",
    },
}


def report_conf(report: str) -> dict:
    if report not in REPORTS:
        raise ValueError(f"unknown report {report!r}")
    return REPORTS[report]


def configured() -> bool:
    return bool(settings.MSG91_AUTHKEY and settings.MSG91_WHATSAPP_NUMBER)


def _defaults(report: str) -> dict:
    return {**DEFAULTS, "template": report_conf(report)["template"]}


async def get_settings(db, report: str = "payment") -> dict:
    doc = await db.app_meta.find_one({"_id": report_conf(report)["settings_id"]}) or {}
    return {k: doc.get(k, v) for k, v in _defaults(report).items()}


async def save_settings(db, changes: dict, report: str = "payment") -> dict:
    changes = {k: v for k, v in changes.items() if k in DEFAULTS and v is not None}
    if changes:
        await db.app_meta.update_one({"_id": report_conf(report)["settings_id"]}, {"$set": changes}, upsert=True)
    return await get_settings(db, report)


async def load_updates(db, today: date, report: str = "payment") -> dict:
    r = report_conf(report)
    customers = [c async for c in db.customers.find({**LISTED, **r["query"]}, r["fields"])]
    dealers = [d async for d in db.catalog_items.find({"type": "dealer"}, {"value": 1, "phone": 1, "active": 1})]
    return r["build"](customers, dealers, today)


def pdf_name(dealer: str, today: date, report: str = "payment") -> str:
    safe = re.sub(r"[^A-Za-z0-9]+", "_", dealer).strip("_") or "Dealer"
    return f"{safe}_{report_conf(report)['stem']}_{today.strftime('%d-%m-%Y')}.pdf"


async def pdf_link(update: dict, today: date, report: str = "payment") -> tuple:
    """Make the dealer's PDF, store it in R2, answer (link, file name, size)."""
    r = report_conf(report)
    data = await run_pdf(r["pdf"], update, today)
    name = pdf_name(update["dealer"], today, report)
    key = f"whatsapp/{r['folder']}/{today.isoformat()}/{name}"
    await asyncio.to_thread(storage.upload_bytes, data, key, "application/pdf")
    url = storage.presigned_url(key, LINK_SECONDS, filename=name, content_type="application/pdf")
    return url, name, len(data)


def figures(update: dict, report: str = "payment") -> dict:
    return report_conf(report)["figures"](update)


async def _deliver(db, record_id, update: dict, to: str, today: date, conf: dict, report: str) -> dict:
    """Send and write the outcome onto the send record. Never raises."""
    try:
        url, name, size = await pdf_link(update, today, report)
        answer = await asyncio.to_thread(
            wa.send_template, conf["template"], to, language=conf["language"],
            body=report_conf(report)["values"](update, today), document_url=url, filename=name)
        result = {"status": "sent", "request_id": (answer or {}).get("request_id"), "pdf": name, "pdf_bytes": size}
    except Exception as e:   # the outcome is shown on the page; one dealer never stops the rest
        result = {"status": "failed", "error": str(e)[:500]}
    result["finished_at"] = datetime.now(timezone.utc)
    await db.dealer_update_sends.update_one({"_id": record_id}, {"$set": result})
    return result


async def send_one(db, update: dict, today: date, to: str, kind: str, user: dict | None = None,
                   report: str = "payment") -> dict:
    """Send one dealer's update now (kind "manual" to the dealer, "test" to any number)."""
    conf = await get_settings(db, report)
    doc = {
        "report": report, "day": today.isoformat(), "dealer": update["dealer"], "dealer_key": dealer_key(update["dealer"]),
        "to": wa.wa_number(to), "kind": kind, "status": "sending", "figures": figures(update, report),
        "at": datetime.now(timezone.utc), "by": (user or {}).get("name"),
        "by_id": str(user["_id"]) if user and user.get("_id") is not None else None,
    }
    record_id = (await db.dealer_update_sends.insert_one(doc)).inserted_id
    result = await _deliver(db, record_id, update, to, today, conf, report)
    await activity.record("dealer_update_sent", user, db=db, detail={
        "report": report, "dealer": update["dealer"], "to": doc["to"], "kind": kind, "status": result["status"],
        "error": result.get("error"), **doc["figures"]})
    return {**doc, **result, "_id": str(record_id)}


async def _claim_daily(db, update: dict, today: date, report: str = "payment") -> object | None:
    """The send record's id if this dealer's daily message is ours to send now, else None."""
    key = f"{today.isoformat()}:{report_conf(report)['key']}{dealer_key(update['dealer'])}"
    now = datetime.now(timezone.utc)
    doc = {
        "report": report, "daily_key": key, "day": today.isoformat(), "dealer": update["dealer"],
        "dealer_key": dealer_key(update["dealer"]), "to": wa.wa_number(update["phone"]), "kind": "daily",
        "status": "sending", "figures": figures(update, report), "at": now, "by": None, "by_id": None,
    }
    # An upsert that only inserts: a second run finds the record (the unique index on daily_key
    # also stops two runs at the very same moment).
    try:
        res = await db.dealer_update_sends.update_one({"daily_key": key}, {"$setOnInsert": doc}, upsert=True)
        if res.upserted_id is not None:
            return res.upserted_id
    except DuplicateKeyError:
        pass
    # Already there: take it again only if it failed, or was cut off midway.
    again = await db.dealer_update_sends.find_one_and_update(
        {"daily_key": key, "$or": [{"status": "failed"},
                                   {"status": "sending", "at": {"$lt": now - SENDING_STALE}}]},
        {"$set": {**doc, "error": None}},
    )
    return again["_id"] if again else None


async def run_daily(db, today: date, *, user: dict | None = None, automatic: bool = True,
                    report: str = "payment") -> dict:
    """Send today's update to every dealer with a mobile who hasn't had it yet today."""
    r = report_conf(report)
    conf = await get_settings(db, report)
    if automatic and conf["paused"]:
        return {"report": report, "day": today.isoformat(), "paused": True, "sent": [], "failed": [],
                "skipped": [], "already": []}
    if not configured():
        raise wa.WhatsAppNotConfigured("MSG91_AUTHKEY / MSG91_WHATSAPP_NUMBER are not set")
    data = await load_updates(db, today, report)
    out = {"report": report, "day": today.isoformat(), "paused": False, "sent": [], "failed": [], "skipped": [], "already": [],
           "no_dealer": data["no_dealer"]}
    for update in data["dealers"]:
        if not r["wanted"](update):
            continue
        if not wa.wa_number(update["phone"]) or len(wa.wa_number(update["phone"])) != 12:
            out["skipped"].append({"dealer": update["dealer"], "reason": "no 10-digit mobile in the Dealer list"})
            continue
        record_id = await _claim_daily(db, update, today, report)
        if record_id is None:
            out["already"].append(update["dealer"])
            continue
        result = await _deliver(db, record_id, update, update["phone"], today, conf, report)
        if result["status"] == "sent":
            out["sent"].append(update["dealer"])
        else:
            out["failed"].append({"dealer": update["dealer"], "error": result.get("error")})
    if out["sent"] or out["failed"]:
        await activity.record("dealer_updates_sent", user, db=db, detail={
            "report": report, "automatic": automatic, "sent": len(out["sent"]), "failed": len(out["failed"]),
            "skipped": len(out["skipped"]), "dealers": out["sent"]})
    await db.dealer_update_runs.update_one(
        {"_id": today.isoformat() if report == "payment" else f"{today.isoformat()}:{report}"},
        {"$set": {"last_at": datetime.now(timezone.utc), "last": {k: out[k] for k in ("sent", "failed", "skipped", "already")}},
         "$inc": {"runs": 1}},
        upsert=True,
    )
    return out


# MSG91's delivery report statuses → ours (anything else is kept as MSG91 says it).
_STATUS = {"sent": "sent", "delivered": "delivered", "read": "read", "failed": "failed"}
_RANK = {"sending": 0, "sent": 1, "delivered": 2, "read": 3}


async def refresh_delivery(db, today: date) -> int:
    """Read MSG91's delivery report for today and yesterday and update the send records.
    Answers how many records changed."""
    pending = [s async for s in db.dealer_update_sends.find(
        {"day": {"$gte": (today - timedelta(days=1)).isoformat()}, "request_id": {"$ne": None},
         "status": {"$in": ["sent", "delivered"]}}, {"request_id": 1, "status": 1})]
    if not pending:
        return 0
    report = await asyncio.to_thread(wa.delivery_logs, (today - timedelta(days=1)).isoformat(), today.isoformat())
    rows = (report or {}).get("data") if isinstance(report, dict) else None
    by_request = {}
    for row in rows or []:
        if isinstance(row, dict) and row.get("requestId"):
            by_request[row["requestId"]] = row
    changed = 0
    for s in pending:
        row = by_request.get(s["request_id"])
        if not row:
            continue
        new = _STATUS.get(str(row.get("status") or "").lower())
        if not new or new == s["status"] or (new != "failed" and _RANK.get(new, 0) <= _RANK.get(s["status"], 0)):
            continue
        await db.dealer_update_sends.update_one({"_id": s["_id"]}, {"$set": {
            "status": new, "error": row.get("failureReason") if new == "failed" else None}})
        changed += 1
    return changed
