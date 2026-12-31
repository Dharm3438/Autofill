"""
Inverter photos: the customer's own link (/photo/<token>, no login) to send two
photos of the installed inverter (its front, its serial number sticker), and the admin's page that sends the links,
checks the photos and marks them uploaded on the government portal.
What is stored and what each state means: services/inverter_photo.py.

Photos go straight from the browser to R2 (presigned PUT, a new file name each
time, so an accepted photo can't be overwritten). The browser adds the badges
and joins the two into one file (utils/inverterPhoto.js): the phone has the full
quality photos, and the server does no picture work. A send carries only text
and is checked against what is really in R2.
"""
import asyncio
import re
import secrets
from datetime import datetime, timedelta, timezone
from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from ..core import rate_limit
from ..core.config import settings
from ..core.database import get_db
from ..core.localtime import local_today
from ..core.permissions import P, parse_object_id, require
from ..services import activity, storage
from ..services import inverter_photo as ip
from ..services import whatsapp as wa
from ..services.dealer_update_send import _RANK, _STATUS
from ..services.fuzzy_search import search_plan, similar_ids, similar_last
from ..services.site_capture import clean_geo, photo_key as site_photo_key, token_hash

router = APIRouter(prefix="/inverter-photo", tags=["inverter-photo"])
admin_router = APIRouter(prefix="/inverter-photos", tags=["inverter-photos"])

UPLOAD_SECONDS = 3600
PER_HOUR = 30            # upload links / sends per customer link
LIMITS = (20, 50, 200)
SEND_MAX = 50            # customers in one WhatsApp send
CLAIM_MINUTES = 10       # a send that never finished can be tried again after this

_READ = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "INSTALLATION_CITY": 1,
    "INSTALLATION_TYPE": 1,
    "DEALER_NAME": 1, "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1, "INVERTER_SR_NO": 1, "REGISTERED_DATE": 1,
    "SUBSIDY_APP_DATE": 1, "CONSUMER_APP_DATE": 1, "created_at": 1, "portal_found": 1, "on_hold": 1,
    "installation_steps.key": 1, "installation_steps.status": 1, "inverter_photo": 1,
    "site.inverter.photos": 1, "site.inverter.sent_at": 1, "site.inverter.worker": 1,
}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def photo_url(token: str) -> str:
    return f"{settings.FRONTEND_URL.rstrip('/')}/photo/{token}"


# ── The customer's link ───────────────────────────────────────────────────────

async def _by_token(db, token: str) -> dict:
    if not 20 <= len(token or "") <= 100:
        raise HTTPException(status_code=404, detail="This link is not valid")
    c = await db.customers.find_one({"inverter_photo.token": token}, _READ)
    if not c:
        raise HTTPException(status_code=404, detail="This link is not valid")
    return c


def _closed(c: dict) -> bool:
    return ip.state(c) in ("checked", "uploaded")


@router.get("/{token}")
async def open_photo_link(token: str):
    """What the customer sees: their name, village and inverter make. No phone,
    address or numbers: the link may be passed around."""
    db = get_db()
    c = await _by_token(db, token)
    doc = c["inverter_photo"]
    if not doc.get("opened_at"):
        await db.customers.update_one({"_id": c["_id"], "inverter_photo.opened_at": None},
                                      {"$set": {"inverter_photo.opened_at": _now()}})
    state = ip.state(c)
    return {"success": True, "data": {
        "name": c.get("CONSUMER_NAME"), "city": c.get("INSTALLATION_CITY"), "make": c.get("INVERTER_MAKE"),
        "state": "closed" if _closed(c) else state if state in ("received", "retake") else "open",
        "reason": (doc.get("retake") or {}).get("reason") if state == "retake" else None,
    }}


async def _upload_urls(c: dict) -> dict:
    photo_id = secrets.token_hex(8)
    cid = str(c["_id"])
    urls = await asyncio.to_thread(lambda: {
        k or "joined": storage.presigned_put_url(ip.photo_key(cid, photo_id, k), UPLOAD_SECONDS, "image/jpeg")
        for k in (*ip.PARTS, "")})
    return {"id": photo_id, **urls}


@router.post("/{token}/upload-urls")
async def customer_upload_urls(token: str):
    db = get_db()
    c = await _by_token(db, token)
    if _closed(c):
        raise HTTPException(status_code=409, detail="The photo is already accepted")
    await rate_limit.enforce(db, f"inverter-photo:{token_hash(token)[:24]}", PER_HOUR, 3600)
    return {"success": True, "data": await _upload_urls(c)}


class PartIn(BaseModel):
    geo: Optional[dict] = None
    taken_at: Optional[str] = Field(default=None, max_length=40)


class PhotoIn(BaseModel):
    id: str = Field(pattern=ip.PHOTO_ID_RE.pattern)
    front: PartIn
    serial: PartIn


async def _photo_doc(c: dict, body: PhotoIn, source: str) -> dict:
    """The photos as stored, after checking their files really are in R2."""
    cid = str(c["_id"])
    keys = (*ip.PARTS, "")
    sizes = dict(zip(keys, await asyncio.gather(*(
        asyncio.to_thread(storage.object_size, ip.photo_key(cid, body.id, k)) for k in keys))))
    if None in sizes.values():
        raise HTTPException(status_code=422, detail="The photos haven't finished uploading yet")
    if sizes[""] > ip.MAX_JOINED_BYTES or max(sizes[p] for p in ip.PARTS) > ip.MAX_RAW_BYTES:
        raise HTTPException(status_code=422, detail="The photo is too large")
    parts = {p: {"bytes": sizes[p], "geo": clean_geo(getattr(body, p).geo), "taken_at": getattr(body, p).taken_at}
             for p in ip.PARTS}
    return {"id": body.id, "parts": parts, "bytes": sizes[""], "sent_at": _now(), "source": source}


async def _drop_old(c: dict, new_id: str) -> None:
    """The replaced photo's files. Best effort: the new one is already saved."""
    old = (c.get("inverter_photo") or {}).get("photo") or {}
    if old.get("id") and old["id"] != new_id:
        keys = [ip.photo_key(str(c["_id"]), old["id"], k) for k in ((*ip.PARTS, "") if old.get("parts") else ("raw", ""))]
        try:
            await asyncio.to_thread(storage.delete_keys, keys)
        except Exception as e:
            print(f"inverter photo: old files not deleted for {c['_id']}: {e}")


async def _save_photo(db, c: dict, photo: dict) -> None:
    """Only while the office hasn't accepted / replaced what we read."""
    doc = c.get("inverter_photo") or {}
    res = await db.customers.update_one(
        {"_id": c["_id"], "inverter_photo.photo.id": (doc.get("photo") or {}).get("id"),
         "inverter_photo.checked": doc.get("checked"), "inverter_photo.portal": doc.get("portal")},
        {"$set": {"inverter_photo.photo": photo}})
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="This photo was just changed by someone else. Load it again.")
    await _drop_old(c, photo["id"])


@router.post("/{token}/send")
async def customer_send(token: str, body: PhotoIn):
    db = get_db()
    c = await _by_token(db, token)
    if ((c["inverter_photo"].get("photo") or {}).get("id")) == body.id:
        return {"success": True, "message": "Photo received"}   # the answer to the first try was lost
    if _closed(c):
        raise HTTPException(status_code=409, detail="The photo is already accepted")
    await rate_limit.enforce(db, f"inverter-photo-send:{token_hash(token)[:24]}", PER_HOUR, 3600)
    photo = await _photo_doc(c, body, "customer")
    await _save_photo(db, c, photo)
    await activity.record("inverter_photo_received", {"name": "Customer (photo link)"}, customer=c,
                          detail={"location": ip.has_location(photo)})
    return {"success": True, "message": "Photo received"}


# ── The admin's page ──────────────────────────────────────────────────────────

def _links(c: dict, photo: dict) -> list:
    """[{key, label, url}] to look at (R2 links): the joined file first, then
    each photo as taken. A worker's come joined from the phone too; when they
    didn't, the page joins the two (badges on)."""
    cid = str(c["_id"])
    try:
        if photo["source"] == "worker":
            return [{"key": k, "label": label, "url": storage.presigned_url(site_photo_key(cid, "inverter", slot))}
                    for k, label, slot in (*((("joined", "Both, as uploaded", "joined"),) if photo.get("joined") else ()),
                                           ("front", "Inverter", "inverter"), ("serial", "Serial number", "label"))]
        return [{"key": k or "joined", "label": label, "url": storage.presigned_url(ip.photo_key(cid, photo["id"], k))}
                for k, label in (("", "Both, as uploaded"), ("front", "Inverter"), ("serial", "Serial number"))]
    except Exception as e:  # R2 not configured (dev)
        print(f"inverter photo link failed: {e}")
        return []


def _older(c: dict) -> Optional[dict]:
    """A worker's inverter photos that don't count, only to look at."""
    slots = ip.older_worker_slots(c)
    if not slots:
        return None
    labels = {"joined": "Both", "inverter": "Inverter", "label": "Serial number"}
    doc = c["site"]["inverter"]
    try:
        files = [{"key": s, "label": labels[s], "url": storage.presigned_url(site_photo_key(str(c["_id"]), "inverter", s))}
                 for s in slots]
    except Exception as e:  # R2 not configured (dev)
        print(f"inverter photo link failed: {e}")
        files = []
    return {"files": files, "worker": doc.get("worker"), "sent_at": doc.get("sent_at")}


async def namesakes(db, names) -> set:
    """Those of `names` more than one customer has (their files need telling apart)."""
    seen = {}
    async for c in db.customers.find({"CONSUMER_NAME": {"$in": [n for n in set(names) if n]}}, {"CONSUMER_NAME": 1}):
        seen[c["CONSUMER_NAME"]] = seen.get(c["CONSUMER_NAME"], 0) + 1
    return {n for n, count in seen.items() if count > 1}


def _row(c: dict, same_names=frozenset()) -> dict:
    doc = c.get("inverter_photo") or {}
    photo = ip.current_photo(c)
    return {
        "id": str(c["_id"]), "name": c.get("CONSUMER_NAME"), "phone": c.get("CONSUMER_PHONE"),
        "type": c.get("INSTALLATION_TYPE"),
        "phone_ok": ip.good_phone(c.get("CONSUMER_PHONE")),
        "consumer_no": c.get("CONSUMER_NO"), "np_no": c.get("SUBSIDY_APP_NO"), "city": c.get("INSTALLATION_CITY"),
        "dealer": c.get("DEALER_NAME"), "make": c.get("INVERTER_MAKE"), "kw": c.get("INVERTER_CAPACITY"),
        "serial": c.get("INVERTER_SR_NO"), "registered": c.get("REGISTERED_DATE"),
        "portal_found": bool(c.get("portal_found")), "state": ip.state(c),
        "inverter_ticked": ip.installed(c), "wiring_ticked": ip.wiring_ticked(c), "older_photo": _older(c),
        "url": photo_url(doc["token"]) if doc.get("token") else None,
        "sent_at": doc.get("sent_at"), "sends": doc.get("sends") or 0, "opened_at": doc.get("opened_at"),
        "wa": {k: (doc.get("wa") or {}).get(k) for k in ("status", "error")} if doc.get("wa") else None,
        "reason": (doc.get("retake") or {}).get("reason"),
        "uploaded_at": (doc.get("portal") or {}).get("at"),
        "photo": photo and {
            "id": photo["id"], "source": photo["source"], "worker": photo.get("worker"), "sent_at": photo.get("sent_at"),
            "parts": photo["parts"], "has_location": ip.has_location(photo),
            "files": _links(c, photo), "file_name": ip.file_name(c, c.get("CONSUMER_NAME") in same_names),
        },
    }


@admin_router.get("")
async def list_inverter_photos(_user=Depends(require(P.SITE_REVIEW)), state: str = "pending", search: str = "",
                               dealer: str = "", city: str = "", period: str = "",
                               inverter: Literal["", "ticked", "not_ticked"] = "",
                               portal: Literal["", "found", "missing"] = "", page: int = 1, limit: int = 50):
    """Every customer, installed or not (`inverter` filters on the tick). `state` =
    one of STATES, "pending" (still to collect) or "all"; `dealer` "none" = no dealer set."""
    if period and not re.fullmatch(r"\d{4}-\d{2}|fy\d{4}", period):
        raise HTTPException(status_code=422, detail="Unknown period")
    db = get_db()
    limit = limit if limit in LIMITS else 50
    plan = await search_plan(db.customers, (search or "").strip()[:100])
    query = plan.filter or {}
    everyone = [c async for c in db.customers.find(query, _READ)]

    def text(c, field):
        return (c.get(field) or "").strip()

    options = {
        "dealers": sorted({text(c, "DEALER_NAME") for c in everyone} - {""}, key=str.lower),
        "cities": sorted({text(c, "INSTALLATION_CITY") for c in everyone} - {""}, key=str.lower),
        "months": sorted({ip.month(c) for c in everyone} - {""}, reverse=True),
    }
    if not plan.filter:   # a search looks at everyone
        everyone = [c for c in everyone if ip.in_period(ip.month(c), period)
                    and (not inverter or ip.installed(c) == (inverter == "ticked"))
                    and (not portal or bool(c.get("portal_found")) == (portal == "found"))
                    and (not city or text(c, "INSTALLATION_CITY") == city)
                    and (not dealer or text(c, "DEALER_NAME").lower() == ("" if dealer == "none" else dealer.lower()))]
    states = {str(c["_id"]): ip.state(c) for c in everyone}
    counts = {s: 0 for s in ip.STATES}
    for s in states.values():
        counts[s] += 1
    counts["pending"] = sum(counts[s] for s in ip.PENDING)
    counts["all"] = len(everyone)
    wanted = None if state == "all" else ip.PENDING if state == "pending" else (state,)
    rows = [c for c in everyone if wanted is None or states[str(c["_id"])] in wanted]
    if state in ("received", "checked"):   # first in, first checked / uploaded
        rows.sort(key=lambda c: ip.current_photo(c).get("sent_at") or "")
    else:
        rows.sort(key=lambda c: (c.get("REGISTERED_DATE") or "", str(c["_id"])), reverse=True)
    listed = [{"id": str(c["_id"]), "c": c} for c in rows]
    if plan.exact:
        listed = similar_last(listed, await similar_ids(db.customers, query, plan))
    total = len(listed)
    pages = max((total + limit - 1) // limit, 1)
    page = min(max(page, 1), pages)
    shown = listed[(page - 1) * limit: page * limit]
    same_names = await namesakes(db, [x["c"].get("CONSUMER_NAME") for x in shown])
    return {"success": True, "data": {
        "rows": [{**_row(x["c"], same_names), "similar": bool(x.get("similar"))} for x in shown],
        "total": total, "page": page, "pages": pages, "limit": limit, "counts": counts, "options": options,
        "whatsapp": bool(settings.MSG91_AUTHKEY and settings.MSG91_WHATSAPP_NUMBER),
        "template": settings.INVERTER_PHOTO_TEMPLATE, "send_max": SEND_MAX,
    }}


async def _customer(db, customer_id: str) -> dict:
    c = await db.customers.find_one({"_id": parse_object_id(customer_id)}, _READ)
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    return c


async def _ensure_link(db, c: dict) -> str:
    """The customer's one link, made the first time it is needed."""
    token = (c.get("inverter_photo") or {}).get("token")
    if token:
        return token
    token = secrets.token_urlsafe(16)
    res = await db.customers.update_one(
        {"_id": c["_id"], "inverter_photo.token": None},
        {"$set": {"inverter_photo.token": token, "inverter_photo.created_at": _now()}})
    if res.matched_count != 1:   # someone else just made it
        c = await db.customers.find_one({"_id": c["_id"]}, {"inverter_photo.token": 1})
        token = c["inverter_photo"]["token"]
    return token


class IdsIn(BaseModel):
    customer_ids: list[str] = Field(min_length=1, max_length=200)


async def _customers(db, ids: list[str]) -> list:
    oids = [parse_object_id(i) for i in dict.fromkeys(ids)]
    return [c async for c in db.customers.find({"_id": {"$in": oids}}, _READ)]


@admin_router.post("/links")
async def make_links(body: IdsIn, _user=Depends(require(P.SITE_REVIEW))):
    """{customer id: link}. Making a link sends nothing."""
    db = get_db()
    return {"success": True, "data": {str(c["_id"]): photo_url(await _ensure_link(db, c))
                                      for c in await _customers(db, body.customer_ids)}}


class SentIn(BaseModel):
    via: Literal["whatsapp", "copy"]


@admin_router.put("/{customer_id}/sent")
async def mark_link_sent(customer_id: str, body: SentIn, user=Depends(require(P.SITE_REVIEW))):
    """The admin opened WhatsApp with the message (or copied it)."""
    db = get_db()
    c = await _customer(db, customer_id)
    if not (c.get("inverter_photo") or {}).get("token"):
        raise HTTPException(status_code=409, detail="Make the link first")
    await db.customers.update_one({"_id": c["_id"]}, {
        "$set": {"inverter_photo.sent_at": _now(), "inverter_photo.sent_by": str(user["_id"]),
                 "inverter_photo.via": body.via},
        "$inc": {"inverter_photo.sends": 1}})
    await activity.record("inverter_link_sent", user, customer=c, detail={"via": body.via})
    return {"success": True, "message": "Marked as sent"}


# ── WhatsApp through MSG91 ────────────────────────────────────────────────────

async def _send_whatsapp(db, c: dict, user: dict) -> tuple[str, Optional[str]]:
    """("sent" | "skipped" | "failed", why). Claimed first, so a double click
    or two people never message the same customer twice."""
    if ip.state(c) not in ip.PENDING:
        return "skipped", "a photo is already in"
    if not ip.good_phone(c.get("CONSUMER_PHONE")):
        return "skipped", "no valid mobile"
    now = datetime.now(timezone.utc)
    if ((c.get("inverter_photo") or {}).get("sent_at") or "") > (now - timedelta(hours=12)).isoformat():
        return "skipped", "already sent in the last 12 hours"
    token = await _ensure_link(db, c)
    claimed = await db.customers.update_one(
        {"_id": c["_id"], "inverter_photo.sent_at": (c.get("inverter_photo") or {}).get("sent_at"),
         "$or": [{"inverter_photo.wa_claim": None},
                 {"inverter_photo.wa_claim": {"$lt": (now - timedelta(minutes=CLAIM_MINUTES)).isoformat()}}]},
        {"$set": {"inverter_photo.wa_claim": now.isoformat()}})
    if claimed.matched_count != 1:
        return "skipped", "being sent already"
    try:
        answer = await asyncio.to_thread(
            wa.send_template, settings.INVERTER_PHOTO_TEMPLATE, c["CONSUMER_PHONE"], language="mr",
            body=[c.get("CONSUMER_NAME") or "ग्राहक", photo_url(token)])
    except Exception as e:   # shown on the page; one customer never stops the rest
        error = str(e)[:300]
        await db.customers.update_one({"_id": c["_id"]}, {
            "$set": {"inverter_photo.wa": {"status": "failed", "error": error, "at": _now()}},
            "$unset": {"inverter_photo.wa_claim": ""}})
        return "failed", error
    await db.customers.update_one({"_id": c["_id"]}, {
        "$set": {"inverter_photo.wa": {"status": "sent", "request_id": (answer or {}).get("request_id"), "at": _now()},
                 "inverter_photo.sent_at": _now(), "inverter_photo.sent_by": str(user["_id"]),
                 "inverter_photo.via": "msg91"},
        "$inc": {"inverter_photo.sends": 1}, "$unset": {"inverter_photo.wa_claim": ""}})
    return "sent", None


class SendIn(BaseModel):
    customer_ids: list[str] = Field(min_length=1, max_length=SEND_MAX)


@admin_router.post("/send")
async def send_links(body: SendIn, user=Depends(require(P.SITE_REVIEW))):
    """WhatsApp the approved template with each customer's own link."""
    if not (settings.MSG91_AUTHKEY and settings.MSG91_WHATSAPP_NUMBER):
        raise HTTPException(status_code=409, detail="WhatsApp sending is not set up on the server (MSG91)")
    db = get_db()
    gate = asyncio.Semaphore(5)

    async def one(c):
        async with gate:
            return c, await _send_whatsapp(db, c, user)

    out = {"sent": [], "skipped": [], "failed": []}
    for c, (result, why) in await asyncio.gather(*(one(c) for c in await _customers(db, body.customer_ids))):
        out[result].append({"name": c.get("CONSUMER_NAME"), "why": why})
    if out["sent"]:
        await activity.record("inverter_links_sent", user, detail={
            "count": len(out["sent"]), "failed": len(out["failed"]), "names": [x["name"] for x in out["sent"]]})
    return {"success": True, "data": out}


@admin_router.post("/refresh")
async def refresh_delivery(_user=Depends(require(P.SITE_REVIEW))):
    """MSG91's report for the last 3 days: delivered, read or failed (e.g. the
    number has no WhatsApp: that customer needs a call or a visit)."""
    db = get_db()
    today = local_today()
    since = (datetime.now(timezone.utc) - timedelta(days=3)).isoformat()
    pending = [c async for c in db.customers.find(
        {"inverter_photo.wa.at": {"$gte": since}, "inverter_photo.wa.request_id": {"$ne": None},
         "inverter_photo.wa.status": {"$in": ["sent", "delivered"]}}, {"inverter_photo.wa": 1})]
    changed = 0
    if pending:
        try:
            report = await asyncio.to_thread(wa.delivery_logs, (today - timedelta(days=2)).isoformat(), today.isoformat())
        except (wa.WhatsAppError, wa.WhatsAppNotConfigured) as e:
            raise HTTPException(status_code=502, detail=str(e)[:300])
        rows = report.get("data") if isinstance(report, dict) else None
        by_request = {r["requestId"]: r for r in rows or [] if isinstance(r, dict) and r.get("requestId")}
        for c in pending:
            was = c["inverter_photo"]["wa"]
            row = by_request.get(was["request_id"])
            new = _STATUS.get(str((row or {}).get("status") or "").lower())
            if not new or new == was["status"] or (new != "failed" and _RANK.get(new, 0) <= _RANK.get(was["status"], 0)):
                continue
            await db.customers.update_one(
                {"_id": c["_id"], "inverter_photo.wa.request_id": was["request_id"]},
                {"$set": {"inverter_photo.wa.status": new,
                          "inverter_photo.wa.error": row.get("failureReason") if new == "failed" else None}})
            changed += 1
    return {"success": True, "message": f"{changed} updated"}


# ── Photos: added by the office, checked, uploaded on the portal ──────────────

@admin_router.post("/{customer_id}/upload-urls")
async def office_upload_urls(customer_id: str, _user=Depends(require(P.SITE_REVIEW))):
    return {"success": True, "data": await _upload_urls(await _customer(get_db(), customer_id))}


@admin_router.put("/{customer_id}/photo")
async def office_photo(customer_id: str, body: PhotoIn, user=Depends(require(P.SITE_REVIEW))):
    """The two photos, when the customer sent them another way. They get the
    badge only from the GPS position inside the files, never a typed one."""
    db = get_db()
    c = await _customer(db, customer_id)
    if ip.state(c) == "uploaded":
        raise HTTPException(status_code=409, detail="Already uploaded on the portal. Undo that first.")
    photo = await _photo_doc(c, body, "office")
    await _save_photo(db, c, photo)
    await activity.record("inverter_photo_added", user, customer=c, detail={"location": ip.has_location(photo)})
    return {"success": True, "message": "Photos added"}


class CheckIn(BaseModel):
    photo_id: str
    ok: bool
    reason: Optional[Literal["serial", "blurry", "wrong", "far", "location", "again"]] = None


@admin_router.put("/{customer_id}/check")
async def check_photo(customer_id: str, body: CheckIn, user=Depends(require(P.SITE_REVIEW))):
    """Accept the photo on screen, or ask for another one."""
    if not body.ok and not body.reason:
        raise HTTPException(status_code=422, detail="Say what is wrong with the photo")
    db = get_db()
    c = await _customer(db, customer_id)
    photo = ip.current_photo(c)
    if not photo or photo["id"] != body.photo_id:
        raise HTTPException(status_code=409, detail="A newer photo came in. Load the page again.")
    if ip.state(c) == "uploaded":
        raise HTTPException(status_code=409, detail="Already uploaded on the portal. Undo that first.")
    mark = {"at": _now(), "by": str(user["_id"]), "photo_id": photo["id"]}
    change = ({"$set": {"inverter_photo.checked": mark}, "$unset": {"inverter_photo.retake": ""}} if body.ok else
              {"$set": {"inverter_photo.retake": {**mark, "reason": body.reason}},
               "$unset": {"inverter_photo.checked": ""}})
    res = await db.customers.update_one(
        {"_id": c["_id"], "inverter_photo.photo.id": ((c.get("inverter_photo") or {}).get("photo") or {}).get("id")}, change)
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="A newer photo came in. Load the page again.")
    await activity.record("inverter_photo_checked", user, customer=c, detail={"ok": body.ok, "reason": body.reason})
    return {"success": True, "message": "Photo accepted" if body.ok else "Marked: needs a new photo"}


class UploadedIn(IdsIn):
    on: bool = True


@admin_router.put("/uploaded")
async def mark_uploaded(body: UploadedIn, user=Depends(require(P.SITE_REVIEW))):
    """Uploaded on the government portal (or undo). Only accepted photos."""
    db = get_db()
    done = []
    for c in await _customers(db, body.customer_ids):
        if ip.state(c) != ("checked" if body.on else "uploaded"):
            continue
        q = {"_id": c["_id"], "inverter_photo.checked": (c.get("inverter_photo") or {}).get("checked")}
        res = await db.customers.update_one(q, (
            {"$set": {"inverter_photo.portal": {"at": _now(), "by": str(user["_id"])}}} if body.on
            else {"$unset": {"inverter_photo.portal": ""}}))
        if res.matched_count == 1:
            done.append(c)
    if done:
        await activity.record("inverter_photo_uploaded", user, customer=done[0] if len(done) == 1 else None,
                              detail={"on": body.on, "count": len(done), "names": [c.get("CONSUMER_NAME") for c in done]})
    return {"success": True, "data": {"done": len(done), "left_out": len(set(body.customer_ids)) - len(done)}}
