"""
Site work: one link per customer that workers open on site to send the panel
serials + customer installation photo, the wiring photos and the inverter
serial (services/site_capture.py has the parts and the checks).

  • The link (/site/<token>, 7 days) needs no login: the token is the key.
    The admin makes it from Installations → Manage ("Site link").
  • Photos never pass through Render: the page asks for one-object R2 upload
    links (presigned PUT) and uploads straight to R2; a send carries only text
    and is checked against what is really in R2 (exists, ≤ MAX_PHOTO_BYTES).
  • A send is saved at once (no approval): panel serials, the inverter serial
    into INVERTER_SR_NO, the installation photo as the customer's installation
    photo document, and the part's steps ticked done (date = today, Done by =
    the worker). A step already done is left as it is.
  • One link, many workers: the first worker to send a part owns it; only the
    same name on the same phone (device key) may change it. The admin reviews
    and corrects everything on the Site work page (`site:review`).

Everything is kept on the customer as `site` (never sent in customer answers,
see routers/customers._INTERNAL_FIELDS) and `site_panel_serials` (the panel
serials, unique across customers by index).
"""
import asyncio
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Query
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError

from ..core import rate_limit
from ..core.config import settings
from ..core.database import get_db
from ..core.localtime import local_today
from ..core.permissions import P, parse_object_id, require
from ..models.installation import group_step_keys, merge_steps, workers_for
from ..services import activity, storage
from ..services import site_capture as sc
from ..services.workers import worker_roster
from . import installations
from .uploads import store_installation_photo

router = APIRouter(prefix="/site", tags=["site"])
admin_router = APIRouter(tags=["site-work"])

SITE_LINK_DAYS = 7
SENDS_PER_HOUR = 60          # per link
UPLOAD_URLS_PER_HOUR = 200   # per link
REVIEW_LIST_MAX = 300
VIEW_LINK_SECONDS = 3600

# Steps a part's send ticks done.
PART_STEPS = {
    "panels": ("panels",),
    "wiring": tuple(group_step_keys("wiring")),
    "inverter": ("inverter",),
}

_SITE_READ = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "CONSUMER_ADDRESS": 1, "INSTALLATION_CITY": 1,
    "INSTALLATION_DISTRICT": 1, "PIN_CODE": 1, "SOLAR_CAPACITY": 1, "NO_OF_PANEL": 1, "PANEL_COMPANY": 1,
    "PANEL_WATT": 1, "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1, "INVERTER_SR_NO": 1, "today_assign": 1,
    "site": 1, "site_panel_serials": 1, "uploads": 1, "installation_steps": 1, "dcr.serials": 1,
}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def site_url(token: str) -> str:
    return f"{settings.FRONTEND_URL.rstrip('/')}/site/{token}"


def _site_user(worker: str) -> dict:
    """Who the activity log names for a worker's send (no app account)."""
    return {"name": f"{worker} (site link)"}


async def _first(cursor, n: int) -> list:
    out = []
    async for doc in cursor:
        out.append(doc)
        if len(out) >= n:
            break
    return out


# ── Link lookup ───────────────────────────────────────────────────────────────

async def _link_customer(db, token: str) -> dict:
    """The customer whose live link this is: 404 unknown, 410 cancelled/expired."""
    if not token or len(token) > 100:
        raise HTTPException(status_code=404, detail="This link is not valid")
    c = await db.customers.find_one({"site.link.token": token}, _SITE_READ)
    if not c:
        raise HTTPException(status_code=404, detail="This link is not valid. Ask the office for a new one.")
    link = (c.get("site") or {}).get("link") or {}
    if link.get("cancelled_at"):
        raise HTTPException(status_code=410, detail="This link was cancelled. Ask the office for a new one.")
    if (link.get("expires_at") or "") <= _iso(_now()):
        raise HTTPException(status_code=410, detail="This link has expired. Ask the office for a new one.")
    return c


def _owned_by_other(part_doc: dict | None, device: str, worker: Optional[str]) -> Optional[str]:
    """The owner's name when someone else sent this part, else None."""
    if not part_doc or not part_doc.get("device"):
        return None
    if part_doc["device"] == sc.device_hash(device) and (worker is None or part_doc.get("worker") == worker):
        return None
    return part_doc.get("worker") or "someone else"


def _check_device(device_key: str) -> str:
    key = (device_key or "").strip()
    if not 16 <= len(key) <= 100:
        raise HTTPException(status_code=400, detail="This phone has no device key. Reload the page.")
    return key


async def _rate(db, token: str, what: str, limit: int) -> None:
    await rate_limit.enforce(db, f"site-{what}:{sc.token_hash(token)[:24]}", limit, 3600,
                             message="Too many tries from this link. Please wait {wait}.")


# ── Learned serial shapes (warnings) ──────────────────────────────────────────

async def _shapes(db, c: dict) -> dict:
    out = {"panels": None, "inverter": None}
    if c.get("PANEL_COMPANY"):
        docs = await _first(db.customers.find(
            {"PANEL_COMPANY": c["PANEL_COMPANY"], "_id": {"$ne": c["_id"]},
             "$or": [{"site_panel_serials.0": {"$exists": True}}, {"dcr.serials.0": {"$exists": True}}]},
            {"site_panel_serials": 1, "dcr.serials": 1}), 20)
        vals = [v for d in docs for v in (d.get("site_panel_serials") or (d.get("dcr") or {}).get("serials") or [])]
        out["panels"] = sc.serial_shape(vals)
    if c.get("INVERTER_MAKE"):
        docs = await _first(db.customers.find(
            {"INVERTER_MAKE": c["INVERTER_MAKE"], "_id": {"$ne": c["_id"]},
             "INVERTER_SR_NO": {"$nin": [None, ""]}}, {"INVERTER_SR_NO": 1}), 50)
        vals = [p for d in docs for p in str(d.get("INVERTER_SR_NO") or "").split(",") if p.strip()]
        out["inverter"] = sc.serial_shape(vals)
    return out


async def _panels_elsewhere(db, oid, values: list[str]) -> dict:
    """{serial: customer name} for panel serials already on another customer
    (sent from site, or read from their DCR)."""
    if not values:
        return {}
    found = {}
    async for d in db.customers.find(
            {"_id": {"$ne": oid}, "$or": [{"site_panel_serials": {"$in": values}}, {"dcr.serials": {"$in": values}}]},
            {"CONSUMER_NAME": 1, "site_panel_serials": 1, "dcr.serials": 1}):
        theirs = set(d.get("site_panel_serials") or []) | set((d.get("dcr") or {}).get("serials") or [])
        for v in values:
            if v in theirs:
                found.setdefault(v, d.get("CONSUMER_NAME") or "another customer")
    return found


# ── What the pages see ────────────────────────────────────────────────────────

def _photo_links(cid: str, part: str, part_doc: dict) -> dict:
    """{slot: view link} for the part's photos (R2 links: free to download)."""
    out = {}
    for slot in (part_doc.get("photos") or {}):
        try:
            out[slot] = storage.presigned_url(sc.photo_key(cid, part, slot), VIEW_LINK_SECONDS)
        except Exception as e:  # R2 not configured (dev / tests)
            print(f"site photo link failed: {e}")
            out[slot] = None
    return out


def _part_out(cid: str, part: str, doc: dict | None, device: Optional[str]) -> Optional[dict]:
    if not doc:
        return None
    return {
        "worker": doc.get("worker"),
        "sent_at": doc.get("sent_at"),
        "send_count": doc.get("send_count") or 0,
        "mine": bool(device) and doc.get("device") == sc.device_hash(device),
        "owner_cleared": not doc.get("device"),
        "serials": doc.get("serials"),
        "serial": doc.get("serial"),
        "photos": _photo_links(cid, part, doc),
        "labels": doc.get("labels") or {},
        "panel_count": doc.get("panel_count"),
    }


def _customer_head(c: dict) -> dict:
    return {
        "name": c.get("CONSUMER_NAME"),
        "phone": c.get("CONSUMER_PHONE"),
        "address": c.get("CONSUMER_ADDRESS"),
        "city": c.get("INSTALLATION_CITY"),
        "district": c.get("INSTALLATION_DISTRICT"),
        "kw": c.get("SOLAR_CAPACITY"),
        "panels": c.get("NO_OF_PANEL"),
        "panel_company": c.get("PANEL_COMPANY"),
        "panel_watt": c.get("PANEL_WATT"),
        "inverter_make": c.get("INVERTER_MAKE"),
        "inverter_capacity": c.get("INVERTER_CAPACITY"),
    }


@router.get("/{token}")
async def open_site_link(token: str, x_site_device: Optional[str] = Header(None)):
    db = get_db()
    c = await _link_customer(db, token)
    cid = str(c["_id"])
    site = c.get("site") or {}
    roster = await worker_roster(db)
    assigned = {part: (((c.get("today_assign") or {}).get(part) or {}).get("name")) for part in sc.PARTS}
    return {"success": True, "data": {
        "customer_id": cid,
        "customer": _customer_head(c),
        "expires_at": site["link"]["expires_at"],
        "workers": roster.site,
        "assigned": assigned,
        "parts": {p: _part_out(cid, p, site.get(p), x_site_device) for p in sc.PARTS},
        "shapes": await _shapes(db, c),
        "max_photo_kb": sc.MAX_PHOTO_BYTES // 1024,
        "wiring_slots": list(sc.WIRING_SLOTS),
    }}


class UploadUrlsIn(BaseModel):
    device_key: str
    worker: Optional[str] = None
    part: str
    slots: list[str] = Field(default_factory=list, max_length=70)


@router.post("/{token}/upload-urls")
async def site_upload_urls(token: str, body: UploadUrlsIn):
    """One-object R2 upload links for the part's photo slots (valid until the
    link expires)."""
    db = get_db()
    c = await _link_customer(db, token)
    await _rate(db, token, "urls", UPLOAD_URLS_PER_HOUR)
    device = _check_device(body.device_key)
    if body.part not in sc.PARTS:
        raise HTTPException(status_code=400, detail="Unknown part")
    owner = _owned_by_other((c.get("site") or {}).get(body.part), device, body.worker)
    if owner:
        raise HTTPException(status_code=403, detail=f"Sent by {owner}. Ask the office to change it.")
    expires_at = datetime.fromisoformat(c["site"]["link"]["expires_at"])
    seconds = int((expires_at - _now()).total_seconds())
    cid = str(c["_id"])
    urls = {}
    for slot in dict.fromkeys(body.slots):
        if not sc.slot_allowed(body.part, slot):
            raise HTTPException(status_code=400, detail=f"Unknown photo: {slot}")
        urls[slot] = await asyncio.to_thread(
            storage.presigned_put_url, sc.photo_key(cid, body.part, slot), seconds, "image/jpeg")
    return {"success": True, "data": {"urls": urls, "content_type": "image/jpeg"}}


class SendIn(BaseModel):
    device_key: str
    worker: str = Field(min_length=1, max_length=80)
    serials: Optional[list[dict]] = Field(default=None, max_length=sc.MAX_PANELS)
    serial: Optional[dict] = None
    photos: dict[str, bool] = Field(default_factory=dict)
    labels: dict[str, str] = Field(default_factory=dict)
    panel_count: Optional[int] = None


async def _check_photos(cid: str, part: str, photos: dict) -> dict:
    """{slot: bytes} after checking every photo is really in R2 and small."""
    sizes = {}
    for slot in photos:
        size = await asyncio.to_thread(storage.object_size, sc.photo_key(cid, part, slot))
        label = sc.SLOT_LABELS.get(slot) or slot.replace("label_", "Panel label ")
        if size is None:
            raise HTTPException(status_code=422, detail=f"{label} hasn't finished uploading yet")
        if size > sc.MAX_PHOTO_BYTES:
            raise HTTPException(status_code=422, detail=f"{label} is too large ({size // 1024} KB). Take it again.")
        sizes[slot] = size
    return sizes


def _tick(steps: list, keys, worker: str, roster) -> None:
    """Mark these pending steps done today with the worker as "Done by" (when
    the Workers list allows them). Done steps keep their date and worker;
    a group's newly ticked members take the group's existing date / worker."""
    today = local_today().isoformat()
    for s in steps:
        if s["key"] not in keys or s["status"] == "done":
            continue
        allowed = workers_for(s["key"], roster) or []
        date, by = today, (worker if worker in allowed else None)
        if s.get("group"):
            done = next((o for o in steps if o.get("group") == s["group"] and o["status"] == "done"), None)
            if done:
                date, by = done["completed_date"] or today, done.get("performed_by")
        s.update(status="done", completed_date=date, performed_by=by)


async def _tick_steps(db, cid: str, keys, worker: str) -> None:
    roster = await worker_roster(db)

    async def change(_c, steps):
        _tick(steps, keys, worker, roster)

    try:
        await installations._change_steps(db, cid, change, _site_user(worker))
    except HTTPException as e:  # never fail a send that is already saved
        print(f"site: steps not ticked for {cid}: {e.detail}")


async def _apply_installation_photo(db, cid: str) -> bool:
    """Make the site photo the customer's installation photo document."""
    try:
        raw = await asyncio.to_thread(storage.download_bytes, sc.photo_key(cid, "panels", "installation"))
        await store_installation_photo(cid, raw)
    except Exception as e:
        print(f"site: installation photo not applied for {cid}: {e}")
        return False
    await db.customers.update_one({"_id": parse_object_id(cid)},
                                  {"$set": {"site.panels.photo_applied": True, "site.panels.photo_waiting": False}})
    return True


@router.post("/{token}/send/{part}")
async def site_send(token: str, part: str, body: SendIn):
    """Save one part. Sending it again (same worker, same phone) replaces it."""
    if part not in sc.PARTS:
        raise HTTPException(status_code=404, detail="Unknown part")
    db = get_db()
    c = await _link_customer(db, token)
    await _rate(db, token, "send", SENDS_PER_HOUR)
    device = _check_device(body.device_key)
    worker = body.worker.strip()
    roster = await worker_roster(db)
    site = c.get("site") or {}
    old = site.get(part) or {}
    if roster.site and worker not in roster.site and worker != old.get("worker"):
        raise HTTPException(status_code=422, detail=f"{worker} is not in the Workers list")
    owner = _owned_by_other(old, device, worker)
    if owner:
        raise HTTPException(status_code=403, detail=f"Sent by {owner}. Ask the office to change it.")

    try:
        clean = sc.CLEANERS[part](body.model_dump(), c)
    except sc.SiteError as e:
        raise HTTPException(status_code=422, detail=str(e))
    cid = str(c["_id"])
    sizes = await _check_photos(cid, part, clean["photos"])
    clean["photos"] = {slot: {"bytes": sizes[slot]} for slot in clean["photos"]}

    now = _iso(_now())
    doc = {
        **clean,
        "worker": worker,
        "device": sc.device_hash(device),
        "sent_at": now,
        "first_sent_at": old.get("first_sent_at") or now,
        "send_count": (old.get("send_count") or 0) + 1,
    }
    fields = {f"site.{part}": doc, "site.last_sent_at": now}
    flt = {"_id": c["_id"], f"site.{part}.device": old.get("device")}

    if part == "panels":
        # A label the office already read keeps its value while the worker
        # sends the same photo-only slot again.
        before = old.get("serials") or []
        for i, e in enumerate(doc["serials"]):
            if not e["value"] and i < len(before) and before[i].get("how") == "photo" and before[i].get("value"):
                e["value"], e["read_by_office"] = before[i]["value"], True
        values = sc.panel_values(doc)
        elsewhere = await _panels_elsewhere(db, c["_id"], values)
        if elsewhere:
            v, name = next(iter(elsewhere.items()))
            raise HTTPException(status_code=409, detail=f"Panel {v} is already saved for {name}. Scan the right panel.")
        fields["site_panel_serials"] = values
        doc["photo_applied"] = bool(old.get("photo_applied"))
        office_photo = bool((c.get("uploads") or {}).get("installation")) and not old.get("photo_applied")
        doc["photo_waiting"] = office_photo

    if part == "inverter":
        value = doc["serial"]["value"]
        current = c.get("INVERTER_SR_NO") or ""
        applied = old.get("applied") or ""
        doc["applied"], doc["conflict"] = applied or None, None
        if value:
            if not current.strip() or current == applied:
                fields["INVERTER_SR_NO"] = value
                doc["applied"] = value
                flt["INVERTER_SR_NO"] = c.get("INVERTER_SR_NO")
            elif current == value:
                doc["applied"] = value
            else:
                doc["conflict"] = current

    try:
        res = await db.customers.update_one(flt, {"$set": fields})
    except DuplicateKeyError:
        raise HTTPException(status_code=409, detail="One of these panels was just saved for another customer. Check the serials.")
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="Someone else just saved this part. Reload the page.")

    if part == "panels" and not doc["photo_waiting"]:
        await _apply_installation_photo(db, cid)
    keys = PART_STEPS[part]
    if part == "inverter" and not doc["serial"]["value"]:
        keys = ()   # the Inverter step waits for its serial (the office reads it from the photo)
    if keys:
        await _tick_steps(db, cid, keys, worker)

    detail = {"part": part, "worker": worker, "send": doc["send_count"]}
    if part == "panels":
        detail["serials"] = len(doc["serials"])
        detail["from_photo"] = sum(1 for s in doc["serials"] if s["how"] == "photo")
    if part == "inverter":
        detail["serial"] = doc["serial"]["value"]
    await activity.record("site_part_sent", _site_user(worker), customer=c, detail=detail)
    fresh = await db.customers.find_one({"_id": c["_id"]}, {"site": 1})
    return {"success": True, "message": "Sent to office",
            "data": {"part": _part_out(cid, part, (fresh.get("site") or {}).get(part), device)}}


# ── Admin: link ───────────────────────────────────────────────────────────────

async def _worker_phones(db) -> dict:
    return {d["value"]: d.get("phone") async for d in db.catalog_items.find(
        {"type": "worker", "active": {"$ne": False}}, {"value": 1, "phone": 1})}


@admin_router.post("/site-link/{customer_id}")
async def make_site_link(customer_id: str, renew: bool = Query(False), user=Depends(require(P.SITE_REVIEW))):
    """The customer's site link: the live one, or a new one (7 days) when there
    is none, it expired / was cancelled, or `renew` (the old one stops working)."""
    db = get_db()
    oid = parse_object_id(customer_id)
    c = await db.customers.find_one({"_id": oid}, {"CONSUMER_NAME": 1, "CONSUMER_ADDRESS": 1, "INSTALLATION_CITY": 1,
                                                   "CONSUMER_PHONE": 1, "site.link": 1, "today_assign": 1})
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    link = (c.get("site") or {}).get("link") or {}
    live = link.get("token") and not link.get("cancelled_at") and (link.get("expires_at") or "") > _iso(_now())
    if not live or renew:
        now = _now()
        link = {"token": secrets.token_urlsafe(24), "issued_at": _iso(now),
                "expires_at": _iso(now + timedelta(days=SITE_LINK_DAYS)), "issued_by": str(user["_id"])}
        await db.customers.update_one({"_id": oid}, {"$set": {"site.link": link}})
        await activity.record("site_link_sent", user, customer=c, detail={"renew": bool(renew)})
    phones = await _worker_phones(db)
    assigned = []
    for part in sc.PARTS:
        name = ((c.get("today_assign") or {}).get(part) or {}).get("name")
        if name and name not in [a["name"] for a in assigned]:
            assigned.append({"name": name, "phone": phones.get(name)})
    return {"success": True, "data": {
        "url": site_url(link["token"]), "expires_at": link["expires_at"], "issued_at": link.get("issued_at"),
        "customer_name": c.get("CONSUMER_NAME"), "city": c.get("INSTALLATION_CITY"),
        "address": c.get("CONSUMER_ADDRESS"), "phone": c.get("CONSUMER_PHONE"),
        "assigned": assigned, "workers": [{"name": n, "phone": p} for n, p in sorted(phones.items())],
    }}


@admin_router.delete("/site-link/{customer_id}")
async def cancel_site_link(customer_id: str, user=Depends(require(P.SITE_REVIEW))):
    db = get_db()
    res = await db.customers.update_one({"_id": parse_object_id(customer_id), "site.link.token": {"$exists": True}},
                                        {"$set": {"site.link.cancelled_at": _iso(_now())}})
    if res.matched_count != 1:
        raise HTTPException(status_code=404, detail="No site link for this customer")
    return {"success": True, "message": "Link cancelled"}


# ── Admin: review ─────────────────────────────────────────────────────────────

def _part_summary(part: str, doc: dict | None) -> Optional[dict]:
    if not doc:
        return None
    out = {"worker": doc.get("worker"), "sent_at": doc.get("sent_at"), "send_count": doc.get("send_count") or 0,
           "photos": len(doc.get("photos") or {})}
    if part == "panels":
        out["serials"] = len(doc.get("serials") or [])
        out["read"] = sum(1 for s in doc.get("serials") or [] if s.get("value"))
    if part == "inverter":
        out["serial"] = (doc.get("serial") or {}).get("value")
    return out


@admin_router.get("/site-work")
async def list_site_work(_user=Depends(require(P.SITE_REVIEW))):
    """Customers with something sent from site, latest first (the page groups
    and filters them in the browser)."""
    db = get_db()
    rows = []
    read = {k: 1 for k in _SITE_READ if k not in ("installation_steps", "today_assign")}
    cursor = db.customers.find({"site.last_sent_at": {"$exists": True}}, read).sort([("site.last_sent_at", -1)]).limit(REVIEW_LIST_MAX)
    async for c in cursor:
        site = c.get("site") or {}
        parts = {p: _part_summary(p, site.get(p)) for p in sc.PARTS}
        rows.append({
            "id": str(c["_id"]),
            "name": c.get("CONSUMER_NAME"),
            "phone": c.get("CONSUMER_PHONE"),
            "city": c.get("INSTALLATION_CITY"),
            "last_sent_at": site.get("last_sent_at"),
            "parts": parts,
            "workers": sorted({v["worker"] for v in parts.values() if v and v.get("worker")}),
            "attention": sc.needs_attention(site, c),
        })
    rows.sort(key=lambda r: r["last_sent_at"] or "", reverse=True)
    return {"success": True, "data": {"rows": rows}}


async def _review(db, c: dict) -> dict:
    cid = str(c["_id"])
    site = c.get("site") or {}
    shapes = await _shapes(db, c)
    panels = site.get("panels") or {}
    values = sc.panel_values(panels)
    elsewhere = await _panels_elsewhere(db, c["_id"], values)
    dcr = set((c.get("dcr") or {}).get("serials") or [])
    serial_rows = []
    for i, s in enumerate(panels.get("serials") or [], start=1):
        v = s.get("value")
        warn = [w for w in (sc.shape_warning(v, shapes["panels"]),) if w]
        if v and v in elsewhere:
            warn.append(f"Also on {elsewhere[v]}")
        if v and dcr and v not in dcr:
            warn.append("Not in the DCR")
        serial_rows.append({**s, "slot": i, "warnings": warn})
    inv = site.get("inverter") or {}
    inv_serial = inv.get("serial") or {}
    link = site.get("link") or {}
    return {
        "customer_id": cid,
        "customer": {**_customer_head(c), "inverter_sr_no": c.get("INVERTER_SR_NO") or ""},
        "link": {"url": site_url(link["token"]) if link.get("token") else None,
                 "expires_at": link.get("expires_at"), "cancelled": bool(link.get("cancelled_at"))},
        "parts": {p: _part_out(cid, p, site.get(p), None) for p in sc.PARTS},
        "panel_rows": serial_rows,
        "dcr_missing": sorted(dcr - set(values)) if dcr and values else [],
        "inverter": {**inv_serial, "conflict": inv.get("conflict"),
                     "warnings": [w for w in (sc.shape_warning(inv_serial.get("value"), shapes["inverter"]),) if w]},
        "photo_waiting": bool(panels.get("photo_waiting")),
        "attention": sc.needs_attention(site, c),
        "shapes": shapes,
    }


async def _review_customer(db, customer_id: str) -> dict:
    c = await db.customers.find_one({"_id": parse_object_id(customer_id)}, _SITE_READ)
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    return c


@admin_router.get("/site-work/{customer_id}")
async def get_site_work(customer_id: str, _user=Depends(require(P.SITE_REVIEW))):
    db = get_db()
    return {"success": True, "data": await _review(db, await _review_customer(db, customer_id))}


class PanelSerialsEdit(BaseModel):
    serials: list[Optional[str]] = Field(max_length=sc.MAX_PANELS)
    base: list[Optional[str]] = Field(max_length=sc.MAX_PANELS)


@admin_router.put("/site-work/{customer_id}/panels")
async def edit_panel_serials(customer_id: str, body: PanelSerialsEdit, user=Depends(require(P.SITE_REVIEW))):
    """Correct the panel serials, or type the ones sent as a label photo. Only
    if they are still what the page showed (`base`), else 409."""
    db = get_db()
    c = await _review_customer(db, customer_id)
    panels = (c.get("site") or {}).get("panels") or {}
    stored = panels.get("serials") or []
    if [s.get("value") for s in stored] != list(body.base) or len(body.serials) != len(stored):
        raise HTTPException(status_code=409, detail="The serials changed meanwhile. Reload to see them.")
    new, seen, changes = [], {}, []
    for i, (s, raw) in enumerate(zip(stored, body.serials), start=1):
        value = sc.clean_serial(raw) or None
        if value:
            problem = sc.serial_problem(value)
            if problem:
                raise HTTPException(status_code=422, detail=f"Panel {i}: {problem}")
            if value in seen:
                raise HTTPException(status_code=422, detail=f"Panel {i} is the same as panel {seen[value]}")
            seen[value] = i
        if value != s.get("value"):
            changes.append({"slot": i, "from": s.get("value"), "to": value})
            s = {**s, "value": value, "read_by_office": True}
        new.append(s)
    if not changes:
        return {"success": True, "data": await _review(db, c)}
    values = [s["value"] for s in new if s.get("value")]
    elsewhere = await _panels_elsewhere(db, c["_id"], values)
    if elsewhere:
        v, name = next(iter(elsewhere.items()))
        raise HTTPException(status_code=409, detail=f"Panel {v} is already saved for {name}")
    try:
        res = await db.customers.update_one(
            {"_id": c["_id"], "site.panels.serials": stored},
            {"$set": {"site.panels.serials": new, "site_panel_serials": values}})
    except DuplicateKeyError:
        raise HTTPException(status_code=409, detail="One of these panels is saved for another customer")
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="The serials changed meanwhile. Reload to see them.")
    await activity.record("site_serials_edited", user, customer=c, detail={"part": "panels", "changes": changes})
    return {"success": True, "message": "Serials saved",
            "data": await _review(db, await _review_customer(db, customer_id))}


class InverterSerialEdit(BaseModel):
    value: str = Field(min_length=1, max_length=40)
    base: Optional[str] = None


@admin_router.put("/site-work/{customer_id}/inverter")
async def edit_inverter_serial(customer_id: str, body: InverterSerialEdit, user=Depends(require(P.SITE_REVIEW))):
    """Set the inverter serial (typed from the label photo, a correction, or
    picking between the site's and the saved one): saved as INVERTER_SR_NO
    too, and the Inverter step ticked if it wasn't."""
    db = get_db()
    c = await _review_customer(db, customer_id)
    inv = (c.get("site") or {}).get("inverter")
    if not inv:
        raise HTTPException(status_code=404, detail="No inverter sent from site")
    value = sc.clean_serial(body.value)
    problem = sc.serial_problem(value)
    if problem:
        raise HTTPException(status_code=422, detail=problem)
    old_value = (inv.get("serial") or {}).get("value")
    if old_value != body.base:
        raise HTTPException(status_code=409, detail="The serial changed meanwhile. Reload to see it.")
    res = await db.customers.update_one(
        {"_id": c["_id"], "site.inverter.serial.value": old_value},
        {"$set": {"site.inverter.serial": {**(inv.get("serial") or {}), "value": value, "read_by_office": True},
                  "site.inverter.applied": value, "site.inverter.conflict": None, "INVERTER_SR_NO": value}})
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="The serial changed meanwhile. Reload to see it.")
    await activity.record("site_serials_edited", user, customer=c, detail={
        "part": "inverter", "changes": [{"from": c.get("INVERTER_SR_NO") or None, "to": value}]})
    await _tick_steps(db, customer_id, ("inverter",), inv.get("worker") or "")
    return {"success": True, "message": "Inverter serial saved",
            "data": await _review(db, await _review_customer(db, customer_id))}


@admin_router.post("/site-work/{customer_id}/panels/use-photo")
async def use_site_photo(customer_id: str, user=Depends(require(P.SITE_REVIEW))):
    """Replace the office's installation photo with the one sent from site."""
    db = get_db()
    c = await _review_customer(db, customer_id)
    if "installation" not in (((c.get("site") or {}).get("panels") or {}).get("photos") or {}):
        raise HTTPException(status_code=404, detail="No installation photo sent from site")
    if not await _apply_installation_photo(db, customer_id):
        raise HTTPException(status_code=502, detail="Could not use the photo. Please try again.")
    await activity.record("site_photo_used", user, customer=c, detail={})
    return {"success": True, "message": "Installation photo replaced",
            "data": await _review(db, await _review_customer(db, customer_id))}


@admin_router.post("/site-work/{customer_id}/{part}/clear-owner")
async def clear_part_owner(customer_id: str, part: str, user=Depends(require(P.SITE_REVIEW))):
    """Let anyone send this part again (the next sender owns it): for a lost
    phone or the wrong worker. What was sent stays until then."""
    if part not in sc.PARTS:
        raise HTTPException(status_code=404, detail="Unknown part")
    db = get_db()
    c = await _review_customer(db, customer_id)
    doc = (c.get("site") or {}).get(part)
    if not doc:
        raise HTTPException(status_code=404, detail="Nothing sent for this part")
    await db.customers.update_one({"_id": c["_id"]}, {"$set": {f"site.{part}.device": None}})
    await activity.record("site_owner_cleared", user, customer=c, detail={"part": part, "worker": doc.get("worker")})
    return {"success": True, "message": "Anyone can send it again now",
            "data": await _review(db, await _review_customer(db, customer_id))}
