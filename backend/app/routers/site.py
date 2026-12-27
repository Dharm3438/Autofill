"""
Site work: each worker's own link for a customer, opened on site to send the
photos of the work given to them — structure, cement grouting, colour, panel
serials + customer installation photo, inverter serial, wiring photos
(services/site_capture.py has the parts and the checks).

  • The link (/site/<token>, SITE_LINK_DAYS) needs no login: the token is the
    key. It is made (or the worker's open one renewed) only when the admin
    taps Send for that worker on the Today page (POST /site-links).
  • It shows only the jobs given to that worker (`link_view`): the Today
    page's Assign (`today_assign.<job>`) is read every time the link opens,
    so giving a job to someone else takes it off this link at once, and
    giving it back brings it back. Structure, grouting and colour are one to
    one. Wiring & inverter is ONE job (both sections, each send ticks its
    own steps) and stays on the link until both are done. The panels
    worker's link shows wiring & inverter too: they may send whatever nobody
    has sent yet. Parts the worker already sent stay on it, to look at.
  • Photos never pass through Render: the page asks for one-object R2 upload
    links (presigned PUT) and uploads straight to R2; a send carries only text
    and is checked against what is really in R2 (exists, ≤ MAX_PHOTO_BYTES).
  • A send is saved at once (no approval): panel serials, the inverter serial
    into INVERTER_SR_NO, the installation photo as the customer's installation
    photo document, and the part's steps ticked done (date = today, Done by =
    the worker). A step already done is left as it is.
  • One link per worker (`site.links[]`, made when the admin sends it to that
    worker): the page shows that worker's name, fixed. The worker who sends a
    part owns it (`owner`); only their link may change it until the admin lets
    someone else send it. The admin reviews and corrects everything on the
    Site work page (`site:review`).
  • Links made before per-worker links (`site.link`, one shared link where the
    worker picked their name) no longer open (410: ask the office for your own
    link). Parts sent from them stay; their worker owns them.

Everything is kept on the customer as `site` (never sent in customer answers,
see routers/customers._INTERNAL_FIELDS) and `site_panel_serials` (the panel
serials, unique across customers by index).
"""
import asyncio
import secrets
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from pymongo.errors import DuplicateKeyError

from ..core import rate_limit
from ..core.config import settings
from ..core.database import get_db
from ..core.permissions import P, parse_object_id, require
from ..core.localtime import BUSINESS_TZ, local_today
from ..models.installation import compute_installation_date, merge_steps
from ..models.work_rules import JOB_STEPS, Work
from ..services.site_location import location_from, save_location
from ..services import activity, inverter_photo, storage, work_steps
from ..services import site_capture as sc
from ..services.doc_generation import INSTALLATION_UPLOAD_KEY
from ..services.fuzzy_search import search_plan, similar_ids, similar_last
from .inverter_photos import namesakes
from .uploads import store_installation_photo

router = APIRouter(prefix="/site", tags=["site"])
admin_router = APIRouter(tags=["site-work"])

SITE_LINK_DAYS = 30          # renewed on every Send from the Today page
OLD_LINKS_KEPT = 10          # expired / cancelled links kept per customer (older ones dropped)
SENDS_PER_HOUR = 60          # per link
UPLOAD_URLS_PER_HOUR = 300   # per link (the page asks while the worker works)
VIEW_LINK_SECONDS = 3600

PART_STEPS = sc.PART_STEPS   # the steps a part's send ticks done

_SITE_READ = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "CONSUMER_ADDRESS": 1, "INSTALLATION_CITY": 1,
    "INSTALLATION_DISTRICT": 1, "PIN_CODE": 1, "SOLAR_CAPACITY": 1, "NO_OF_PANEL": 1, "PANEL_COMPANY": 1,
    "PANEL_WATT": 1, "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1, "INVERTER_SR_NO": 1, "today_assign": 1, "DEALER_NAME": 1,
    "site": 1, "site_panel_serials": 1, "uploads": 1, "installation_steps": 1, "dcr.serials": 1,
    "doc_started_at": 1, "INSTALLATION_DATE": 1,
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

def _live(link: dict) -> bool:
    return bool(link.get("token")) and not link.get("cancelled_at") and (link.get("expires_at") or "") > _iso(_now())


# The Today jobs a site link can carry, and the job each link part is
# assigned under: wiring and the inverter are one job ("wiring" = Wiring &
# inverter), every other part is its own job.
LINK_JOBS = ("structure", "grouting", "painting", "wiring", "panels")
PART_JOB = {"structure": "structure", "grouting": "grouting", "painting": "painting",
            "panels": "panels", "wiring": "wiring", "inverter": "wiring"}
WI_PARTS = ("wiring", "inverter")
# Jobs whose link shows the wiring & inverter sections: their own job, and
# the panels (the panels worker may send them too, if nobody has yet).
WI_JOBS = frozenset({"wiring", "panels"})


def _assigned_job(c: dict, job: str) -> Optional[str]:
    """Who the Today page gives this job to."""
    return ((c.get("today_assign") or {}).get(job) or {}).get("name")


def _assigned(c: dict, part: str) -> Optional[str]:
    """Who the Today page gives this part's job to."""
    return _assigned_job(c, PART_JOB[part])


def _part_finished(work: Work, part: str) -> bool:
    return work.all_reached(PART_STEPS[part])


def link_jobs(link: dict) -> list:
    """The jobs a link was sent for (links sent before Wiring & inverter
    became one job may name "inverter")."""
    return list(dict.fromkeys(PART_JOB.get(j, j) for j in link.get("jobs") or []))


def link_view(c: dict, link: dict, work: Optional[Work] = None) -> tuple[list, dict]:
    """(scope, locked) for a worker's link. `scope` = the parts the page
    shows, in page order; `locked` = those of them it may only look at, part →
    {why: "sent", by}. One to one with the Today page:
      • structure, grouting, colour, panels: shown while that job is assigned
        to this worker now, and they send it;
      • wiring & inverter (both sections) on the link of the worker the
        Wiring & inverter job is assigned to, AND on the panels worker's
        link. Either may send a section nobody else has sent; a section sent
        by someone else is look only. Wiring & inverter stays assigned until
        both are done, so sending one never takes the other off the link. A
        panels worker keeps the two sections after the panels are done
        (their link was sent for panels).
      • a job this link was sent for that is now done and given to nobody
        else stays: ticked in Manage without photos it can still be sent
        (the send then takes over the Manage tick, with the photos' date);
        once sent it stays editable on that worker's own link (a resend
        replaces what they sent) while the link is live.
    A part sent by someone else is look only.
    Nothing else: a part given to someone else, or done and un-ticked in
    Manage since (no longer done, not assigned), is gone from the link.
    Links made before links came from the Today page (no `scoped`) show
    every part."""
    if not link.get("scoped"):
        return list(sc.PARTS), {}
    worker = link.get("worker")
    site = c.get("site") or {}
    work = work or Work(merge_steps(c.get("installation_steps")))
    now = {j for j in LINK_JOBS if _assigned_job(c, j) == worker}
    # Jobs this link was sent for, or that this worker sent a part of, that
    # are finished (their assignment is cleared when the job is done) and not
    # given to anyone else since.
    theirs = set(link_jobs(link)) | {PART_JOB[p] for p in sc.PARTS
                                     if (site.get(p) or {}).get("worker") == worker}
    held = {j for j in theirs
            if j not in now and _assigned_job(c, j) is None and work.job_finished(j)}
    wi_open = bool(WI_JOBS & now)
    wi_shown = wi_open or bool(WI_JOBS & held)
    scope, locked = [], {}
    for p in sc.PARTS:
        doc = site.get(p) or {}
        if p in WI_PARTS and wi_shown:
            scope.append(p)
            other = _owned_by_other(doc, link) if doc else None
            if other:
                locked[p] = {"why": "sent", "by": other}
            elif doc and not wi_open and not _mine(doc, link) and _part_finished(work, p):
                locked[p] = {"why": "sent", "by": doc.get("worker")}
        elif p in WI_PARTS:
            continue
        elif PART_JOB[p] in now:
            scope.append(p)
        elif PART_JOB[p] in held:
            scope.append(p)
            if doc and not _mine(doc, link):
                locked[p] = {"why": "sent", "by": doc.get("worker")}
        elif doc.get("worker") == worker and _part_finished(work, p):
            scope.append(p)   # their own send: they may still correct it
    return scope, locked


def link_scope(c: dict, link: dict, work: Optional[Work] = None) -> list:
    """The parts this worker's link shows (see link_view)."""
    return link_view(c, link, work)[0]


def _in_scope(c: dict, link: dict, part: str) -> None:
    """403 unless this link may send the part now."""
    scope, locked = link_view(c, link)
    if part in scope and part not in locked:
        return
    who = _assigned(c, part)
    label = sc.PART_LABELS[part]
    lock = locked.get(part) or {}
    if lock.get("why") == "sent" and lock.get("by") and lock["by"] != link.get("worker"):
        detail = f"{label} was already sent by {lock['by']}. Ask the office if something needs changing."
    elif lock.get("why") == "sent":
        detail = f"You already sent {label}. Ask the office if something needs changing."
    elif part in scope:
        detail = f"{label} is already done. Ask the office if something needs changing."
    elif who and who != link.get("worker"):
        detail = f"{label} was given to {who}. Ask the office."
    else:
        detail = f"{label} is not on your list for this customer. Ask the office."
    raise HTTPException(status_code=403, detail=detail)


async def _link_customer(db, token: str) -> tuple[dict, dict]:
    """(customer, link) for a worker's live link: 404 unknown, 410 cancelled,
    expired, or an old shared link (retired: every link is now one worker's)."""
    if not token or len(token) > 100:
        raise HTTPException(status_code=404, detail="This link is not valid")
    c = await db.customers.find_one({"$or": [{"site.links.token": token}, {"site.link.token": token}]}, _SITE_READ)
    site = (c or {}).get("site") or {}
    link = next((x for x in site.get("links") or [] if x.get("token") == token), None)
    if link is None and (site.get("link") or {}).get("token") == token:
        raise HTTPException(status_code=410, detail="This is an old shared link. Ask the office to send you your own link.")
    if not c or link is None:
        raise HTTPException(status_code=404, detail="This link is not valid. Ask the office for a new one.")
    if link.get("cancelled_at"):
        raise HTTPException(status_code=410, detail="This link was cancelled. Ask the office for a new one.")
    if (link.get("expires_at") or "") <= _iso(_now()):
        raise HTTPException(status_code=410, detail="This link has expired. Ask the office for a new one.")
    return c, link


def part_owner(part_doc: dict | None) -> Optional[str]:
    """Who may change a sent part (None = anyone: nothing sent, or the admin
    let someone else send it). Parts sent before `owner` existed belong to
    their worker while their phone (device) is set."""
    if not part_doc:
        return None
    if "owner" in part_doc:
        return part_doc["owner"]
    return part_doc.get("worker") if part_doc.get("device") else None


def _owned_by_other(part_doc: dict | None, link: dict) -> Optional[str]:
    """The owner's name when someone else sent this part, else None."""
    owner = part_owner(part_doc)
    return None if owner is None or owner == link["worker"] else owner


def _mine(part_doc: dict | None, link: dict) -> bool:
    return bool(part_doc) and part_doc.get("worker") == link.get("worker")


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


def _part_out(cid: str, part: str, doc: dict | None, link: Optional[dict] = None) -> Optional[dict]:
    if not doc:
        return None
    return {
        "worker": doc.get("worker"),
        "sent_at": doc.get("sent_at"),
        "send_count": doc.get("send_count") or 0,
        "mine": _mine(doc, link) if link else False,
        "owner_cleared": part_owner(doc) is None,
        "geo": doc.get("geo"),
        "serials": doc.get("serials"),
        "serial": doc.get("serial"),
        "photos": _photo_links(cid, part, doc),
        "labels": doc.get("labels") or {},
        # Where each inverter photo was taken (source "site": copied from the installation photo).
        "geos": {slot: m["geo"] for slot, m in (doc.get("photos") or {}).items()
                 if isinstance(m, dict) and m.get("geo")},
        "panel_count": doc.get("panel_count"),
        "rotations": rotations(doc),
        # The day its steps were ticked with = the day the photos were taken.
        "work_day": doc.get("work_day"),
        "day_notes": doc.get("day_notes") or [],
        "taken": {slot: m["taken_at"] for slot, m in (doc.get("photos") or {}).items()
                  if isinstance(m, dict) and m.get("taken_at")},
    }


ROTATIONS = (0, 90, 180, 270)


def rotations(doc: dict) -> dict:
    """{slot: degrees} the office turned each photo to (Site work review), so
    it opens the right way up next time. Only turned photos are listed."""
    out = {}
    for slot, meta in (doc.get("photos") or {}).items():
        r = (meta or {}).get("rotate") if isinstance(meta, dict) else None
        if r in ROTATIONS and r:
            out[slot] = r
    return out


def _customer_head(c: dict) -> dict:
    return {
        "name": c.get("CONSUMER_NAME"),
        "phone": c.get("CONSUMER_PHONE"),
        "address": c.get("CONSUMER_ADDRESS"),
        "city": c.get("INSTALLATION_CITY"),
        "district": c.get("INSTALLATION_DISTRICT"),
        "pin": c.get("PIN_CODE"),
        # The same details the Today page's WhatsApp gave the worker; the
        # page's "Share on WhatsApp" sends them back with the photos.
        "dealer": c.get("DEALER_NAME"),
        "kw": c.get("SOLAR_CAPACITY"),
        "panels": c.get("NO_OF_PANEL"),
        "panel_company": c.get("PANEL_COMPANY"),
        "panel_watt": c.get("PANEL_WATT"),
        "inverter_make": c.get("INVERTER_MAKE"),
        "inverter_capacity": c.get("INVERTER_CAPACITY"),
    }


@router.get("/{token}")
async def open_site_link(token: str):
    db = get_db()
    c, link = await _link_customer(db, token)
    cid = str(c["_id"])
    site = c.get("site") or {}
    if not link.get("opened_at"):
        # The Today page shows the admin that the worker opened it.
        await db.customers.update_one(
            {"_id": c["_id"], "site.links": {"$elemMatch": {"token": token, "opened_at": None}}},
            {"$set": {"site.links.$.opened_at": _iso(_now())}})
    scope, locked = link_view(c, link)
    return {"success": True, "data": {
        "customer_id": cid,
        "customer": _customer_head(c),
        "expires_at": link["expires_at"],
        "worker": link["worker"],   # the link's own worker, fixed
        "scope": scope,             # the parts this worker sees
        "locked": locked,           # those they may only look at: part → {why, …}
        "parts": {p: _part_out(cid, p, site.get(p), link) for p in scope},
        "shapes": await _shapes(db, c),
        "max_photo_kb": sc.MAX_PHOTO_BYTES // 1024,
        "wiring_slots": list(sc.WIRING_SLOTS),
        "photo_parts": {p: {"required": n, "slots": list(sc.photo_slots(p))} for p, n in sc.PHOTO_PARTS.items()},
    }}


class UploadUrlsIn(BaseModel):
    device_key: str
    part: str
    slots: list[str] = Field(default_factory=list, max_length=70)


@router.post("/{token}/upload-urls")
async def site_upload_urls(token: str, body: UploadUrlsIn):
    """One-object R2 upload links for the part's photo slots (valid until the
    link expires)."""
    db = get_db()
    c, link = await _link_customer(db, token)
    await _rate(db, token, "urls", UPLOAD_URLS_PER_HOUR)
    _check_device(body.device_key)
    if body.part not in sc.PARTS:
        raise HTTPException(status_code=400, detail="Unknown part")
    _in_scope(c, link, body.part)
    owner = _owned_by_other((c.get("site") or {}).get(body.part), link)
    if owner:
        raise HTTPException(status_code=403, detail=f"Sent by {owner}. Ask the office to change it.")
    expires_at = datetime.fromisoformat(link["expires_at"])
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
    serials: Optional[list[dict]] = Field(default=None, max_length=sc.MAX_PANELS)
    serial: Optional[dict] = None
    photos: dict[str, bool] = Field(default_factory=dict)
    labels: dict[str, str] = Field(default_factory=dict)
    panel_count: Optional[int] = None
    geo: Optional[dict] = None
    # Where the photos were taken: {slot: geo} (the installation photo's is `geo`).
    photo_geo: dict[str, dict] = Field(default_factory=dict, max_length=10)
    # Wiring: where the phone was while its photos were taken (optional).
    location: Optional[dict] = None
    # When each photo (slot) / the scanned serial ("serial") was taken:
    # {key: {at: ISO time, how: camera | exif | file}} (sc.clean_taken).
    taken: dict[str, dict] = Field(default_factory=dict, max_length=sc.MAX_TAKEN)


async def _check_photos(cid: str, part: str, photos: dict) -> dict:
    """{slot: bytes} after checking every photo is really in R2 and small.
    One LIST of the part's folder (a send can carry 25+ photos), a HEAD only
    for a photo the list doesn't show."""
    sizes = {}
    listed = {}
    if photos:
        prefix = sc.photo_key(cid, part, "x")[:-len("x.jpg")]
        try:
            listed = {o["key"]: o["size"] for o in await asyncio.to_thread(storage.list_objects, prefix)}
        except Exception as e:
            print(f"site: list of {prefix} failed, checking each photo: {e}")
    for slot in photos:
        key = sc.photo_key(cid, part, slot)
        size = listed.get(key)
        if size is None:
            size = await asyncio.to_thread(storage.object_size, key)
        label = sc.SLOT_LABELS.get(slot) or slot.replace("label_", "Panel label ")
        if size is None:
            raise HTTPException(status_code=422, detail=f"{label} hasn't finished uploading yet")
        if size > sc.MAX_PHOTO_BYTES:
            raise HTTPException(status_code=422, detail=f"{label} is too large ({size // 1024} KB). Take it again.")
        sizes[slot] = size
    return sizes


async def _tick_steps(db, cid: str, part: str, keys, worker: str, user: Optional[dict] = None,
                      day: Optional[str] = None) -> Optional[dict]:
    """Tick the part's steps with the worker as "Done by" where the Workers
    list allows it, and remember on the part which ones the site ticked
    (`ticked`), so a reset unticks exactly those.

    With `day` (a worker's send: the day its photos were taken) the photos
    are the proof: the steps become done on that day by that worker even
    when someone ticked them by hand in Manage (work_steps.site_tick).
    Without it (an admin typing the serial in review) only steps still
    pending are ticked. `user` = who did it when it isn't the worker's own
    send; the worker by default. Returns the work_steps answer, None when
    nothing could be ticked."""
    try:
        if day:
            out = await work_steps.site_tick(db, cid, keys, worker=worker, day=day,
                                             user=user or _site_user(worker))
        else:
            out = await work_steps.tick(db, cid, keys, source="site", user=user or _site_user(worker),
                                        performed_by=worker or work_steps.UNSET, by_if_allowed=True)
    except HTTPException as e:  # never fail a send that is already saved
        print(f"site: steps not ticked for {cid}: {e.detail}")
        return None
    if out["ticked"]:
        await db.customers.update_one({"_id": parse_object_id(cid), f"site.{part}": {"$type": "object"}},
                                      {"$addToSet": {f"site.{part}.ticked": {"$each": out["ticked"]}}})
    return out


async def _note_install_date(db, c: dict, part: str, out: Optional[dict], now: str) -> None:
    """The send moved INSTALLATION_DATE (printed on Annexure-1 and the
    guarantee certificate) on a customer whose documents were already made:
    Site work review says to make them again (sc.needs_attention)."""
    if not out or not c.get("doc_started_at"):
        return
    was = compute_installation_date(out["before"]) or None
    new = compute_installation_date(out["steps"]) or None
    if was == new:
        return
    await db.customers.update_one({"_id": c["_id"], f"site.{part}": {"$type": "object"}},
                                  {"$set": {f"site.{part}.install_date_changed": {"from": was, "to": new, "at": now}}})


_background: set = set()


def _later(coro) -> None:
    """Run after the answer is sent (a reference is kept so it isn't collected)."""
    task = asyncio.get_running_loop().create_task(coro)
    _background.add(task)
    task.add_done_callback(_background.discard)


async def _apply_installation_photo(db, cid: str) -> bool:
    """Make the site photo the customer's installation photo document."""
    try:
        raw = await asyncio.to_thread(storage.download_bytes, sc.photo_key(cid, "panels", "installation"))
        await store_installation_photo(cid, raw, from_site=True)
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
    c, link = await _link_customer(db, token)
    await _rate(db, token, "send", SENDS_PER_HOUR)
    device = _check_device(body.device_key)
    _in_scope(c, link, part)
    site = c.get("site") or {}
    old = site.get(part) or {}
    worker = link["worker"]
    owner = _owned_by_other(old, link)
    if owner:
        raise HTTPException(status_code=403, detail=f"Sent by {owner}. Ask the office to change it.")

    try:
        clean = sc.CLEANERS[part](body.model_dump(), c)
    except sc.SiteError as e:
        raise HTTPException(status_code=422, detail=str(e))
    cid = str(c["_id"])
    sizes = await _check_photos(cid, part, clean["photos"])
    clean["photos"] = {slot: {"bytes": sizes[slot]} for slot in clean["photos"]}
    taken = sc.clean_taken(body.taken, set(clean["photos"]))
    # The office's rotation, and the capture time, stay on a photo sent again
    # unchanged (same size); a retaken photo starts upright.
    for slot, meta in clean["photos"].items():
        before = (old.get("photos") or {}).get(slot)
        same = isinstance(before, dict) and before.get("bytes") == meta["bytes"]
        if same and before.get("rotate"):
            meta["rotate"] = before["rotate"]
        if same and before.get("geo"):
            meta["geo"] = before["geo"]   # stamped on the photo itself
        if slot not in taken and same and before.get("taken_at"):
            taken[slot] = {"at": before["taken_at"], "how": before.get("taken_how") or "file"}
        if slot in taken:
            meta["taken_at"], meta["taken_how"] = taken[slot]["at"], taken[slot]["how"]
    # Location is compulsory on these photos: a new one without it is refused.
    geos = {"installation": clean.get("geo")} if part == "panels" else \
        {slot: sc.clean_geo(g) for slot, g in body.photo_geo.items() if slot in clean["photos"]}
    no_gps = sc.geo_missing(part, clean["photos"], old.get("photos"), geos)
    if no_gps:
        raise HTTPException(status_code=422, detail=f"{' and '.join(no_gps)}: no location (GPS). Reload this page, "
                                                    "turn on Location and take the photo again.")
    if part != "panels":
        for slot, g in geos.items():
            if g and not g.get("missing"):
                clean["photos"][slot]["geo"] = {k: v for k, v in g.items() if v is not None}
    if part == "inverter":
        serial = clean.get("serial") or {}
        if "serial" in taken and serial.get("how") == "scan":
            serial["taken_at"] = taken["serial"]["at"]
        elif serial.get("how") == "scan" and serial.get("value") == ((old.get("serial") or {}).get("value")) \
                and (old.get("serial") or {}).get("taken_at"):
            serial["taken_at"] = old["serial"]["taken_at"]
            taken["serial"] = {"at": serial["taken_at"], "how": "camera"}
        else:
            taken.pop("serial", None)
    # The day the work was done = the day its photos were taken.
    day, day_notes = sc.work_day(taken, local_today())

    now = _iso(_now())
    doc = {
        **clean,
        "worker": worker,
        "owner": worker,
        "device": sc.device_hash(device),
        "sent_at": now,
        "first_sent_at": old.get("first_sent_at") or now,
        "send_count": (old.get("send_count") or 0) + 1,
        "ticked": list(old.get("ticked") or []),
        "work_day": day,
        "day_notes": day_notes,
    }
    if old and ("ticked" not in old or old.get("ticks_unknown")):
        doc["ticks_unknown"] = True   # sent before ticks were recorded: a reset asks which to untick
    fields = {f"site.{part}": doc, "site.last_sent_at": now}
    # Only if nobody sent this part since it was read.
    flt = {"_id": c["_id"], f"site.{part}.sent_at": old.get("sent_at")}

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
        if doc.get("geo") is None and old.get("geo"):
            doc["geo"] = old["geo"]   # sent again without a new installation photo
        doc["photo_applied"] = bool(old.get("photo_applied"))
        office_photo = bool((c.get("uploads") or {}).get("installation")) and not old.get("photo_applied")
        doc["photo_waiting"] = office_photo

    if part == "wiring":
        where = sc.clean_geo(body.location)
        doc["geo"] = where if where and not where.get("missing") else old.get("geo")

    if part == "inverter":
        value = (doc["serial"] or {}).get("value")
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
    try:
        await save_location(db, c["_id"], part, doc)
    except Exception as e:   # the part itself is saved
        print(f"site location not saved for {cid}: {e!r}")

    if part == "panels" and not doc["photo_waiting"]:
        # Turning the photo into the PDF document takes a few seconds on
        # Render: done after answering, so the worker isn't kept waiting.
        _later(_apply_installation_photo(db, cid))
    # Every send ticks its part's steps, on the day the photos were taken,
    # over a tick made by hand in Manage. The inverter too when only its
    # photo (or a label photo) came: like a panel serial, the office types
    # the serial afterwards (Site work review → "Inverter serial …" needs a look).
    out = await _tick_steps(db, cid, part, PART_STEPS[part], worker, day=day)
    await _note_install_date(db, c, part, out, now)

    detail = {"part": part, "worker": worker, "send": doc["send_count"], "day": day}
    if part == "panels":
        detail["serials"] = len(doc["serials"])
        detail["from_photo"] = sum(1 for s in doc["serials"] if s["how"] == "photo")
    if part == "inverter":
        detail["serial"] = (doc["serial"] or {}).get("value")
    await activity.record("site_part_sent", _site_user(worker), customer=c, detail=detail)
    fresh = await db.customers.find_one({"_id": c["_id"]}, {"site": 1})
    return {"success": True, "message": "Sent to office",
            "data": {"part": _part_out(cid, part, (fresh.get("site") or {}).get(part), link)}}


# ── Admin: link ───────────────────────────────────────────────────────────────

async def _worker_phones(db) -> dict:
    return {d["value"]: d.get("phone") async for d in db.catalog_items.find(
        {"type": "worker", "active": {"$ne": False}}, {"value": 1, "phone": 1})}


def link_out(link: dict) -> dict:
    """A link as the admin pages show it (Today's status pill, Site work)."""
    return {"worker": link.get("worker"), "url": site_url(link["token"]), "issued_at": link.get("issued_at"),
            "sent_at": link.get("sent_at") or link.get("issued_at"), "opened_at": link.get("opened_at"),
            "expires_at": link.get("expires_at"), "jobs": link_jobs(link),
            "scoped": bool(link.get("scoped"))}


def live_links(c: dict) -> list:
    return [link_out(x) for x in (c.get("site") or {}).get("links") or [] if _live(x)]


_LINK_READ = {"CONSUMER_NAME": 1, "site.links": 1, "today_assign": 1, "installation_steps": 1}


async def _link_target(db, customer_id: str) -> dict:
    c = await db.customers.find_one({"_id": parse_object_id(customer_id)}, _LINK_READ)
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    return c


async def issue_link(db, customer_id: str, worker: str, user: dict, job: Optional[str] = None) -> Optional[dict]:
    """The worker's link for this customer, at the moment the admin sends it:
    their open link (renewed for SITE_LINK_DAYS), or a new one. None when no
    site job of this customer is assigned to them (nothing for a link to
    show), or `job` (the one Send was tapped on) isn't. A job whose steps are
    all ticked doesn't count: links aren't sent for ticked work (a page opened
    before the tick may still offer it). Remembers the jobs it was sent for (`jobs`, see link_view). A
    link of theirs made before links came from the Today page is cancelled."""
    for _ in range(3):
        c = await _link_target(db, customer_id)
        work = Work(merge_steps(c.get("installation_steps")))
        jobs = [j for j in LINK_JOBS if _assigned_job(c, j) == worker
                and not all(work.is_done(k) for k in JOB_STEPS[j])]
        if not jobs or (job and job not in jobs):
            return None
        stored = (c.get("site") or {}).get("links")
        links = list(stored or [])
        now = _now()
        mine = [i for i, x in enumerate(links) if x.get("worker") == worker and _live(x)]
        keep = next((i for i in reversed(mine) if links[i].get("scoped")), None)
        for i in mine:
            if i != keep:
                links[i] = {**links[i], "cancelled_at": _iso(now)}
        renew = {"expires_at": _iso(now + timedelta(days=SITE_LINK_DAYS)), "sent_at": _iso(now)}
        if keep is not None:
            old = links[keep]
            link = {**old, **renew, "jobs": [j for j in LINK_JOBS if j in set(link_jobs(old)) | set(jobs)],
                    "sends": (old.get("sends") or 1) + 1}
            links[keep] = link
        else:
            link = {"token": secrets.token_urlsafe(24), "worker": worker, "issued_at": _iso(now),
                    "issued_by": str(user["_id"]), "scoped": True, "jobs": jobs, "sends": 1, **renew}
            links.append(link)
        links = [x for x in links if _live(x)] + [x for x in links if not _live(x)][-OLD_LINKS_KEPT:]
        res = await db.customers.update_one({"_id": c["_id"], "site.links": stored}, {"$set": {"site.links": links}})
        if res.matched_count == 1:
            await activity.record("site_link_sent", user, customer=c, detail={
                "worker": worker, "jobs": jobs, "new": keep is None})
            return link
    raise HTTPException(status_code=409, detail="Someone else just changed the links. Please try again.")


class SiteLinksIn(BaseModel):
    worker: str = Field(min_length=1, max_length=80)
    customer_ids: list[str] = Field(min_length=1, max_length=100)
    job: Optional[str] = Field(default=None, max_length=20)   # the job Send was tapped on


@admin_router.post("/site-links")
async def send_site_links(body: SiteLinksIn, user=Depends(require(P.SITE_REVIEW))):
    """The Today page's Send: the worker's link for each customer (made or
    renewed now — never before Send). `links` = {customer id: link, or null
    when nothing of that customer (or not `job`) is pending and assigned to
    them as site work}."""
    if body.job and body.job not in LINK_JOBS:
        raise HTTPException(status_code=422, detail="Unknown job")
    db = get_db()
    worker = body.worker.strip()
    phones = await _worker_phones(db)
    if worker not in phones:
        raise HTTPException(status_code=422, detail=f"{worker} is not in the Workers list")
    out = {}
    for cid in dict.fromkeys(body.customer_ids):
        link = await issue_link(db, cid, worker, user, body.job)
        out[cid] = link_out(link) if link else None
    return {"success": True, "data": {"links": out, "worker_phone": phones.get(worker)}}


@admin_router.delete("/site-link/{customer_id}")
async def cancel_site_link(customer_id: str, worker: Optional[str] = Query(None),
                           user=Depends(require(P.SITE_REVIEW))):
    """Cancel one worker's link (`worker`), or every link of the customer."""
    db = get_db()
    c = await _link_target(db, customer_id)
    site = c.get("site") or {}
    now = _iso(_now())
    hit = []
    links = []
    for x in site.get("links") or []:
        if _live(x) and (worker is None or x.get("worker") == worker):
            x = {**x, "cancelled_at": now}
            hit.append(x.get("worker"))
        links.append(x)
    if not hit:
        raise HTTPException(status_code=404, detail="No open site link")
    res = await db.customers.update_one({"_id": c["_id"], "site.links": site.get("links")}, {"$set": {"site.links": links}})
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="The links changed meanwhile. Please try again.")
    await activity.record("site_link_cancelled", user, customer=c, detail={"workers": hit})
    c = await _link_target(db, customer_id)
    return {"success": True, "message": "Link cancelled", "data": {"links": live_links(c)}}


# ── Admin: review ─────────────────────────────────────────────────────────────

def _part_summary(part: str, doc: dict | None) -> Optional[dict]:
    if not doc:
        return None
    out = {"worker": doc.get("worker"), "sent_at": doc.get("sent_at"), "send_count": doc.get("send_count") or 0,
           "photos": sc.photo_count(doc)}
    if part == "panels":
        out["serials"] = len(doc.get("serials") or [])
        out["read"] = sum(1 for s in doc.get("serials") or [] if s.get("value"))
    if part == "inverter":
        out["serial"] = (doc.get("serial") or {}).get("value")
    return out


def _ticked_link_worker(c: dict, part: str, work: Work, links: dict) -> Optional[str]:
    """Who still has an open link for a finished job nothing came back for.
    Ticking a job in Manage clears its assignment, but the link it was sent
    on still takes the photos (`held` in link_view), so Site work keeps
    showing it. Several such links: the step's "Done by", else the last sent."""
    job = PART_JOB[part]
    if not work.job_finished(job):
        return None
    out = []
    for worker, link in links.items():
        if job in link_jobs(link):
            scope, locked = link_view(c, link, work)
            if part in scope and part not in locked:
                out.append(worker)
    by = {(work.by_key.get(k) or {}).get("performed_by") for k in PART_STEPS[part]}
    return max(out, key=lambda w: (w in by, links[w].get("sent_at") or ""), default=None)


def _job_line(c: dict, part: str, work: Work, links: dict) -> dict:
    """One job of a customer on the Site work list: who, how far (sent /
    link opened / link sent / assigned / nothing), what was sent, the step."""
    site = c.get("site") or {}
    doc = site.get(part)
    assigned = _assigned(c, part)
    worker = (doc or {}).get("worker") or assigned
    if not worker and not doc:
        worker = _ticked_link_worker(c, part, work, links)
    link = links.get(worker) if worker else None
    if link is not None and part not in link_scope(c, link, work):
        link = None
    status = ("sent" if doc else "opened" if link and link.get("opened_at") else "link_sent" if link
              else "assigned" if assigned else "none")
    keys = PART_STEPS[part]
    done = [work.by_key[k] for k in keys if work.is_done(k)]
    step = ({"date": done[0].get("completed_date"), "by": done[0].get("performed_by"),
             "all": len(done) == len(keys), "source": done[0].get("source")} if done else None)
    return {"part": part, "worker": worker, "assigned": assigned, "status": status,
            "link_sent_at": (link or {}).get("sent_at") or (link or {}).get("issued_at"),
            "opened_at": (link or {}).get("opened_at"), "sent": _part_summary(part, doc), "step": step}


# ── Admin: the Site work list ────────────────────────────────────────────────
# Two views, paged on the server (only one page goes to the browser):
#   back    = one row per customer something came back from (a part was sent);
#   waiting = one row per job given out on a link that is still open and has
#             not come back (link sent / opened), also once its step is
#             ticked in Manage (`ticked`: only the photos are missing). Jobs assigned with no link
#             sent are on neither: the Today page is where links go out.
# Plus /site-work/summary (the counts, for the side menu's badge) and
# /site-work/team (per worker: what came back in a period) and
# /site-work/days (day by day: what was done, Manage ticks too).

SITE_WORK_MAX = 3000          # customers read for the list (site links are a few hundred)
SITE_WORK_LIMITS = (10, 20, 50)
SITE_WORK_VIEWS = ("back", "waiting")
SITE_WORK_SORTS = ("latest", "oldest", "name")
# The list's Job filter: Today's jobs (wiring & the inverter are one job).
JOB_PARTS = {"structure": ("structure",), "grouting": ("grouting",), "painting": ("painting",),
             "wiring": ("wiring", "inverter"), "panels": ("panels",)}
JOB_LABELS = {"structure": "Structure", "grouting": "Cement grouting", "painting": "Colour",
              "wiring": "Wiring & inverter", "panels": "Panels"}

# Only what the list, the counts and "Needs a look" read: never the photos of
# the panels (a label photo per panel) or anything else under `site`.
_PART_LIST_FIELDS = ("worker", "sent_at", "send_count", "work_day", "day_notes", "install_date_changed")
_LIST_READ = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "INSTALLATION_CITY": 1,
    "PIN_CODE": 1, "DEALER_NAME": 1, "SOLAR_CAPACITY": 1, "INSTALLATION_TYPE": 1, "NO_OF_PANEL": 1,
    "PANEL_COMPANY": 1, "PANEL_WATT": 1, "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1, "today_assign": 1,
    "installation_steps": 1, "doc_started_at": 1, "site.links": 1, "site.last_sent_at": 1,
    **{f"site.{p}.{f}": 1 for p in sc.PARTS for f in _PART_LIST_FIELDS},
    **{f"site.{p}.photos": 1 for p in sc.PARTS if p != "panels"},
    "site.panels.serials": 1, "site.panels.panel_count": 1, "site.panels.photo_waiting": 1, "site.panels.geo": 1, "site.panels.looked": 1,
    "site.inverter.serial": 1, "site.inverter.conflict": 1,
}


def _site_work_query() -> dict:
    return {"$or": [{"site.last_sent_at": {"$exists": True}},
                    {"site.links.expires_at": {"$gt": _iso(_now())}}]}


def _num(v) -> str:
    return f"{v:g}" if isinstance(v, float) else str(v)


def _customer_brief(c: dict) -> dict:
    """The customer's basics on a Site work row / the review header."""
    kw = c.get("INVERTER_CAPACITY")
    inverter = " ".join(x for x in (c.get("INVERTER_MAKE") or "", f"{_num(kw)} kW" if kw else "") if x)
    watt, count = c.get("PANEL_WATT"), c.get("NO_OF_PANEL")
    size = " × ".join(x for x in (f"{watt} W" if watt else "", str(count) if count else "") if x)
    return {
        "name": c.get("CONSUMER_NAME"), "phone": c.get("CONSUMER_PHONE"), "city": c.get("INSTALLATION_CITY"),
        "consumer_no": c.get("CONSUMER_NO"), "np_no": c.get("SUBSIDY_APP_NO"), "dealer": c.get("DEALER_NAME"),
        "kw": c.get("SOLAR_CAPACITY"), "type": c.get("INSTALLATION_TYPE"),
        "inverter": inverter or None, "panels": " ".join(x for x in (c.get("PANEL_COMPANY") or "", size) if x) or None,
    }


def _india_day(iso: Optional[str]) -> Optional[str]:
    if not iso:
        return None
    try:
        return datetime.fromisoformat(iso).astimezone(BUSINESS_TZ).date().isoformat()
    except ValueError:
        return iso[:10]


def _days_since(iso: Optional[str]) -> Optional[int]:
    day = _india_day(iso)
    if not day:
        return None
    try:
        return max((local_today() - date.fromisoformat(day)).days, 0)
    except ValueError:
        return None


def _opened_key(user: dict) -> str:
    return f"site.opened.{user['_id']}"


def _opened_state(site: dict, user: Optional[dict]) -> dict:
    """Has this person opened the review since everything on it came in?
    `site.opened.<user id>` = {at, seen: {part: the sent_at they saw}}, so a
    part sent (again) later is new to them. state: new | updated | opened."""
    mark = (site.get("opened") or {}).get(str(user["_id"])) if user else None
    if not mark:
        return {"state": "new", "at": None, "parts": []}
    seen = mark.get("seen") or {}
    fresh = [p for p in sc.PARTS if site.get(p) and site[p].get("sent_at") != seen.get(p)]
    return {"state": "updated" if fresh else "opened", "at": mark.get("at"), "parts": fresh}


def _entry(c: dict, user: Optional[dict] = None) -> Optional[dict]:
    """Everything the list needs about one customer, worked out once."""
    site = c.get("site") or {}
    live = [x for x in site.get("links") or [] if _live(x)]
    sent = [p for p in sc.PARTS if site.get(p)]
    if not sent and not live:
        return None
    links = {}
    for x in live:   # the newest open link per worker
        links[x.get("worker")] = x
    work = Work(merge_steps(c.get("installation_steps")))
    jobs = [_job_line(c, p, work, links) for p in sc.PARTS]
    return {"c": c, "site": site, "links": links, "jobs": jobs, "sent": sent, "work": work,
            "opened": _opened_state(site, user),
            "attention": sc.needs_attention(site, c) if sent else []}


def _office_line(work: Work, key: str) -> Optional[dict]:
    """An office step (DCR Ready / RTS Upload) ticked: when, by whom, how; None = pending."""
    step = work.by_key.get(key) if work.is_done(key) else None
    return {"date": step.get("completed_date"), "by": step.get("performed_by"),
            "source": step.get("source")} if step else None


def _back_row(e: dict) -> dict:
    c, site, jobs = e["c"], e["site"], e["jobs"]
    last = max(e["sent"], key=lambda p: site[p].get("sent_at") or "")
    doc = site[last]
    return {
        "id": str(c["_id"]), **_customer_brief(c),
        "jobs": jobs,
        "sent": len(e["sent"]),
        "waiting": [j["part"] for j in jobs if j["status"] in ("link_sent", "opened")],
        "workers": sorted({j["worker"] for j in jobs if j["worker"]} | set(e["links"])),
        "attention": e["attention"],
        "opened": e["opened"],
        "dcr": _office_line(e["work"], "dcr_ready"),
        "rts": _office_line(e["work"], "rts_upload"),
        "last": {"part": last, "worker": doc.get("worker"), "sent_at": doc.get("sent_at"),
                 "summary": next(j["sent"] for j in jobs if j["part"] == last)},
        "last_sent_at": site.get("last_sent_at") or doc.get("sent_at"),
    }


def _waiting_rows(e: dict) -> list:
    """One row per (job, worker) out on an open link with nothing back yet."""
    c, groups = e["c"], {}
    for j in e["jobs"]:
        if j["status"] in ("link_sent", "opened"):
            groups.setdefault((PART_JOB[j["part"]], j["worker"]), []).append(j)
    rows = []
    for (job, worker), js in groups.items():
        link = e["links"].get(worker) or {}
        sent_at = link.get("sent_at") or link.get("issued_at")
        brief = _customer_brief(c)
        rows.append({
            "key": f"{c['_id']}:{job}:{worker}", "id": str(c["_id"]),
            "name": brief["name"], "city": brief["city"], "phone": brief["phone"],
            "consumer_no": brief["consumer_no"], "dealer": brief["dealer"],
            "job": job, "job_label": JOB_LABELS[job] if len(js) > 1 or job != "wiring" else sc.PART_LABELS[js[0]["part"]],
            "worker": worker, "sent_at": sent_at, "opened_at": link.get("opened_at"),
            # Ticked in Manage already; only the photos are missing.
            "ticked": all((j["step"] or {}).get("all") for j in js),
            "days": _days_since(sent_at), "url": site_url(link["token"]) if link.get("token") else None,
        })
    return rows


async def _site_entries(db, extra: Optional[dict] = None, user: Optional[dict] = None) -> list:
    query = _site_work_query()
    if extra:
        query = {"$and": [query, extra]}
    read = {**_LIST_READ, _opened_key(user): 1} if user else _LIST_READ
    cursor = db.customers.find(query, read).sort([("site.last_sent_at", -1)]).limit(SITE_WORK_MAX)
    out = []
    async for c in cursor:
        e = _entry(c, user)
        if e:
            out.append(e)
    return out


def _counts(entries: list) -> dict:
    back = [e for e in entries if e["sent"]]
    return {"back": len(back), "look": sum(1 for e in back if e["attention"]),
            "waiting": sum(len(_waiting_rows(e)) for e in entries)}


@admin_router.get("/site-work")
async def list_site_work(user=Depends(require(P.SITE_REVIEW)), view: str = "back", search: str = "",
                         worker: str = "", job: str = "", look: bool = False, sort: str = "",
                         dcr_pending: bool = False, rts_pending: bool = False, unopened: bool = False,
                         page: int = 1, limit: int = 20):
    """One page of the Site work list (see the comment above). Counts per
    view follow the search, worker and job filters (not `look` / paging)."""
    if view not in SITE_WORK_VIEWS:
        raise HTTPException(status_code=422, detail="Unknown view")
    if job and job not in JOB_PARTS:
        raise HTTPException(status_code=422, detail="Unknown job")
    sort = sort if sort in SITE_WORK_SORTS else ("oldest" if view == "waiting" else "latest")
    limit = limit if limit in SITE_WORK_LIMITS else 20
    page = max(int(page or 1), 1)
    db = get_db()
    plan = await search_plan(db.customers, (search or "").strip()[:100], scope=_site_work_query())
    found = plan.filter
    entries = await _site_entries(db, found or None, user)
    workers = sorted({w for e in entries for w in
                      [j["worker"] for j in e["jobs"] if j["worker"]] + list(e["links"]) if w})

    back = [e for e in entries if e["sent"]]
    waiting = [r for e in entries for r in _waiting_rows(e)]
    if worker:
        back = [e for e in back if worker in {j["worker"] for j in e["jobs"]} | set(e["links"])]
        waiting = [r for r in waiting if r["worker"] == worker]
    if job:
        back = [e for e in back if any(p in e["sent"] for p in JOB_PARTS[job])]
        waiting = [r for r in waiting if r["job"] == job]
    counts = {"back": len(back), "look": sum(1 for e in back if e["attention"]), "waiting": len(waiting),
              "unopened": sum(1 for e in back if e["opened"]["state"] != "opened"),
              "dcr_pending": sum(1 for e in back if not e["work"].is_done("dcr_ready")),
              "rts_pending": sum(1 for e in back if not e["work"].is_done("rts_upload"))}

    if view == "back":
        if dcr_pending:
            back = [e for e in back if not e["work"].is_done("dcr_ready")]
        if rts_pending:
            back = [e for e in back if not e["work"].is_done("rts_upload")]
        if unopened:
            back = [e for e in back if e["opened"]["state"] != "opened"]
        rows = [_back_row(e) for e in back if e["attention"] or not look]
        key = (lambda r: (r["name"] or "").lower()) if sort == "name" else (lambda r: r["last_sent_at"] or "")
    else:
        rows = waiting
        key = (lambda r: (r["name"] or "").lower()) if sort == "name" else (lambda r: r["sent_at"] or "")
    rows.sort(key=key, reverse=sort == "latest")
    # A search lists the exact matches first, then similar spellings (marked).
    rows = similar_last(rows, await similar_ids(db.customers, {"$and": [_site_work_query(), found]}, plan)
                        if plan.exact else set())
    total = len(rows)
    pages = max((total + limit - 1) // limit, 1)
    page = min(page, pages)
    rows = rows[(page - 1) * limit: page * limit]
    return {"success": True, "data": {
        "view": view, "rows": rows, "total": total, "page": page, "pages": pages, "limit": limit,
        "sort": sort, "counts": counts, "workers": workers,
        "parts": [{"key": p, "label": sc.PART_LABELS[p]} for p in sc.PARTS],
        "jobs": [{"key": k, "label": v} for k, v in JOB_LABELS.items()],
    }}


@admin_router.get("/site-work/summary")
async def site_work_summary(_user=Depends(require(P.SITE_REVIEW))):
    """The counts alone (came back, needs a look, waiting): the side menu's badge."""
    return {"success": True, "data": _counts(await _site_entries(get_db()))}


def _check_day(value: str, name: str) -> str:
    try:
        return date.fromisoformat(value).isoformat()
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail=f"{name} must be a date (YYYY-MM-DD)")


@admin_router.get("/site-work/team")
async def site_work_team(_user=Depends(require(P.SITE_REVIEW)), date_from: str = "", date_to: str = ""):
    """What each worker sent back in a period, counted on the day the work
    was done (the photos' day, else the send day): jobs per part, panels in
    units (serials sent) and inverters. `waiting` and `look` are now, not
    the period: jobs out on their links, and customers needing a look that
    they sent something for."""
    today = local_today().isoformat()
    start = _check_day(date_from, "From") if date_from else today[:8] + "01"
    end = _check_day(date_to, "To") if date_to else today
    if start > end:
        raise HTTPException(status_code=422, detail="From is after To")
    entries = await _site_entries(get_db())
    blank = lambda: {**{p: 0 for p in sc.PARTS}, "jobs": 0, "panel_units": 0, "waiting": 0, "look": 0}   # noqa: E731
    people = {}
    totals = blank()
    for e in entries:
        site = e["site"]
        senders = set()
        for p in e["sent"]:
            doc = site[p]
            who = doc.get("worker")
            if not who:
                continue
            senders.add(who)
            day = doc.get("work_day") or _india_day(doc.get("sent_at"))
            if not day or not (start <= day <= end):
                continue
            units = len(doc.get("serials") or []) or (e["c"].get("NO_OF_PANEL") or 0) if p == "panels" else 0
            for t in (people.setdefault(who, blank()), totals):
                t[p] += 1
                t["jobs"] += 1
                t["panel_units"] += units
        for r in _waiting_rows(e):
            if r["worker"]:
                people.setdefault(r["worker"], blank())["waiting"] += 1
                totals["waiting"] += 1
        if e["attention"]:
            for who in senders:
                people.setdefault(who, blank())["look"] += 1
            totals["look"] += 1
    rows = [{"worker": w, **t} for w, t in people.items()]
    rows.sort(key=lambda r: (-r["jobs"], -r["waiting"], r["worker"].lower()))
    return {"success": True, "data": {"from": start, "to": end, "rows": rows, "totals": totals,
                                      "parts": [{"key": p, "label": sc.PART_LABELS[p]} for p in sc.PARTS]}}


# ── Admin: Day by day ────────────────────────────────────────────────────────
# What was done on each day, whoever recorded it: a part sent from a site link
# (on its work day, the photos' day) and a site step ticked in Manage with
# nothing sent (on its completed date). A part that was sent counts once, on
# the site link's day: the same day the Team summary uses.

DAYS_MAX = 92                 # days in one answer
_DAYS_READ = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "INSTALLATION_CITY": 1,
    "DEALER_NAME": 1, "SOLAR_CAPACITY": 1, "INSTALLATION_TYPE": 1, "NO_OF_PANEL": 1, "PANEL_COMPANY": 1,
    "PANEL_WATT": 1, "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1, "installation_steps": 1,
    **{f"site.{p}.{f}": 1 for p in sc.PARTS for f in ("worker", "sent_at", "first_sent_at", "work_day")},
    **{f"site.{p}.photos": 1 for p in sc.PARTS if p != "panels"},
    "site.panels.serials.value": 1, "site.inverter.serial.value": 1,
}


def _days_query(start: str, end: str) -> dict:
    """Customers with something that may fall in the period (a little wide:
    stored times are UTC, `_day_jobs` decides on India's day)."""
    lo = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
    hi = (date.fromisoformat(end) + timedelta(days=2)).isoformat()
    between = {"$gte": start, "$lte": end}
    around = {"$gte": lo, "$lt": hi}
    step = {"key": {"$in": list(sc.STEP_PART)}, "status": "done"}
    return {"$or": [
        *({f"site.{p}.work_day": between} for p in sc.PARTS),
        *({f"site.{p}.sent_at": around} for p in sc.PARTS),
        {"installation_steps": {"$elemMatch": {**step, "completed_date": between}}},
        # Ticked without a date: the day it was ticked.
        {"installation_steps": {"$elemMatch": {**step, "completed_date": {"$in": [None, ""]}, "ticked_at": around}}},
    ]}


def _day_jobs(c: dict) -> list:
    """Every site job done at a customer: part, day, worker, what came in.
    `photos` False = ticked with nothing sent from a site link."""
    site = c.get("site") or {}
    by_key = {s["key"]: s for s in merge_steps(c.get("installation_steps"))}
    out = []
    for part in sc.PARTS:
        doc = site.get(part)
        if doc:
            # The first send: photos corrected later don't make the work late.
            sent_day = _india_day(doc.get("first_sent_at") or doc.get("sent_at"))
            day = doc.get("work_day") or sent_day
            if day:
                units = len(doc.get("serials") or []) or c.get("NO_OF_PANEL") or 0
                out.append({"part": part, "day": day, "worker": doc.get("worker"), "photos": True,
                            "at": doc.get("sent_at"), "sent": _part_summary(part, doc),
                            "late": sent_day if sent_day and sent_day > day else None,
                            "units": units if part == "panels" else None, "steps": None})
            continue
        # Ticked by hand: the wiring steps can carry different days / names.
        groups = {}
        for key in PART_STEPS[part]:
            s = by_key[key]
            day = (s.get("completed_date") or _india_day(s.get("ticked_at"))) if s.get("status") == "done" else None
            if day:
                groups.setdefault((day, s.get("performed_by")), []).append(s)
        for (day, worker), steps in groups.items():
            out.append({"part": part, "day": day, "worker": worker, "photos": False,
                        "at": max((s.get("ticked_at") or "" for s in steps), default="") or None,
                        "sent": None, "late": None,
                        "units": (c.get("NO_OF_PANEL") or 0) if part == "panels" else None,
                        # Only some of the part's steps that day: which ones.
                        "steps": [s["label"] for s in steps] if len(steps) < len(PART_STEPS[part]) else None})
    return out


@admin_router.get("/site-work/days")
async def site_work_days(_user=Depends(require(P.SITE_REVIEW)), date_from: str = "", date_to: str = "",
                         search: str = "", worker: str = ""):
    """The work done in a period (today and yesterday unless asked): one row
    per customer, day and worker (jobs ticked without photos on their own
    row), latest day first."""
    today = local_today()
    end = _check_day(date_to, "To") if date_to else today.isoformat()
    start = _check_day(date_from, "From") if date_from else (date.fromisoformat(end) - timedelta(days=1)).isoformat()
    if start > end:
        raise HTTPException(status_code=422, detail="From is after To")
    if (date.fromisoformat(end) - date.fromisoformat(start)).days >= DAYS_MAX:
        raise HTTPException(status_code=422, detail=f"Pick at most {DAYS_MAX} days")
    db = get_db()
    query = _days_query(start, end)
    plan = await search_plan(db.customers, (search or "").strip()[:100], scope=query)
    if plan.filter:
        query = {"$and": [query, plan.filter]}
    rows = {}
    async for c in db.customers.find(query, _DAYS_READ):
        brief = _customer_brief(c)
        for j in _day_jobs(c):
            if not start <= j["day"] <= end:
                continue
            key = f"{j['day']}:{c['_id']}:{j['worker'] or ''}:{int(j['photos'])}"
            row = rows.setdefault(key, {"key": key, "id": str(c["_id"]), **brief, "day": j["day"],
                                        "worker": j["worker"], "photos": j["photos"], "at": "", "jobs": []})
            row["at"] = max(row["at"], j["at"] or "")
            row["jobs"].append({k: j[k] for k in ("part", "sent", "late", "units", "steps")})
    out = list(rows.values())
    workers = sorted({r["worker"] for r in out if r["worker"]})
    if worker:
        out = [r for r in out if r["worker"] == worker]
    # Latest first, a customer's rows of one day kept together.
    latest = {}
    for r in out:
        latest[(r["day"], r["id"])] = max(latest.get((r["day"], r["id"]), ""), r["at"])
    out.sort(key=lambda r: (r["day"], latest[(r["day"], r["id"])], r["id"], r["at"]), reverse=True)
    out = similar_last(out, await similar_ids(db.customers, query, plan) if plan.exact else set())
    return {"success": True, "data": {"from": start, "to": end, "today": today.isoformat(), "rows": out,
                                      "workers": workers}}


def _review_jobs(c: dict) -> list:
    site = c.get("site") or {}
    links = {}
    for x in site.get("links") or []:
        if _live(x):
            links[x.get("worker")] = x
    work = Work(merge_steps(c.get("installation_steps")))
    return [_job_line(c, p, work, links) for p in sc.PARTS]


_REVIEW_READ = {**_SITE_READ, "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "INSTALLATION_TYPE": 1,
                "CONSUMER_ADDRESS": 1, "CONSUMER_EMAIL": 1, "site_location": 1, "inverter_photo.photo": 1}


def _customer_photo(c: dict) -> Optional[dict]:
    photo = inverter_photo.own_photo(c)
    if not photo:
        return None
    try:
        url = storage.presigned_url(inverter_photo.photo_key(str(c["_id"]), photo["id"]), VIEW_LINK_SECONDS)
    except Exception as e:  # R2 not configured (dev / tests)
        print(f"inverter photo link failed: {e}")
        url = None
    return {"url": url, "sent_at": photo.get("sent_at"), "source": photo.get("source"), "geo": photo["parts"]["front"].get("geo")}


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
    return {
        "customer_id": cid,
        "customer": {**_customer_head(c), **_customer_brief(c),
                     "inverter_sr_no": c.get("INVERTER_SR_NO") or "", "pin": c.get("PIN_CODE"),
                     "address": c.get("CONSUMER_ADDRESS"), "email": c.get("CONSUMER_EMAIL")},
        # Sent by the customer or added on the Inverter photos page (not a worker's).
        "customer_photo": _customer_photo(c),
        "inverter_file_name": inverter_photo.file_name(
            c, bool(await namesakes(db, [c.get("CONSUMER_NAME")]))),   # when it is downloaded
        "location": c.get("site_location"),   # the site's, for any later photo or map
        "links": [link_out(x) for x in site.get("links") or [] if _live(x)],
        "jobs": _review_jobs(c),
        "parts": {p: _part_out(cid, p, site.get(p)) for p in sc.PARTS},
        "panel_rows": serial_rows,
        "dcr_missing": sorted(dcr - set(values)) if dcr and values else [],
        "inverter": {**inv_serial, "conflict": inv.get("conflict"),
                     "warnings": [w for w in (sc.shape_warning(inv_serial.get("value"), shapes["inverter"]),) if w]},
        "photo_waiting": bool(panels.get("photo_waiting")),
        "looked": sc.looked_at(panels),
        "attention": sc.needs_attention(site, c),
        "shapes": shapes,
    }


async def _review_customer(db, customer_id: str) -> dict:
    c = await db.customers.find_one({"_id": parse_object_id(customer_id)}, _REVIEW_READ)
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    return c


@admin_router.get("/site-work/{customer_id}")
async def get_site_work(customer_id: str, _user=Depends(require(P.SITE_REVIEW))):
    db = get_db()
    return {"success": True, "data": await _review(db, await _review_customer(db, customer_id))}


class OpenedIn(BaseModel):
    seen: dict[str, Optional[str]] = Field(max_length=len(sc.PARTS))   # part -> the sent_at on screen


@admin_router.put("/site-work/{customer_id}/opened")
async def mark_opened(customer_id: str, body: OpenedIn, user=Depends(require(P.SITE_REVIEW))):
    """Remember what this person has seen of a customer's site work (their own
    mark: nobody else's list changes). The page says what was on its screen,
    so a part that comes in meanwhile still counts as new. Not in the activity
    log: it changes nothing but this person's list."""
    if any(p not in sc.PARTS for p in body.seen):
        raise HTTPException(status_code=422, detail="Unknown part")
    res = await get_db().customers.update_one(
        {"_id": parse_object_id(customer_id), "site": {"$exists": True}},
        {"$set": {_opened_key(user): {"at": _iso(_now()), "seen": body.seen}}})
    if res.matched_count != 1:
        raise HTTPException(status_code=404, detail="Customer not found")
    return {"success": True, "message": "Marked as opened"}


@admin_router.delete("/site-work/{customer_id}/opened")
async def mark_not_opened(customer_id: str, user=Depends(require(P.SITE_REVIEW))):
    """Put a customer back under "Not opened" for this person."""
    await get_db().customers.update_one({"_id": parse_object_id(customer_id)}, {"$unset": {_opened_key(user): ""}})
    return {"success": True, "message": "Marked as not opened"}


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
    # The site may have sent only the inverter photo (no serial at all).
    sent_serial = inv.get("serial")
    unchanged = {"site.inverter.serial.value": old_value} if sent_serial else {"site.inverter.serial": None}
    res = await db.customers.update_one(
        {"_id": c["_id"], **unchanged},
        {"$set": {"site.inverter.serial": {**(sent_serial or {"how": "office"}), "value": value, "read_by_office": True},
                  "site.inverter.applied": value, "site.inverter.conflict": None, "INVERTER_SR_NO": value}})
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="The serial changed meanwhile. Reload to see it.")
    await activity.record("site_serials_edited", user, customer=c, detail={
        "part": "inverter", "changes": [{"from": c.get("INVERTER_SR_NO") or None, "to": value}]})
    await _tick_steps(db, customer_id, "inverter", ("inverter",), inv.get("worker") or "", user=user)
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


@admin_router.post("/site-work/{customer_id}/panels/looked")
async def panels_looked(customer_id: str, user=Depends(require(P.SITE_REVIEW))):
    """The office opened the installation photo / serials: their "Needs a look"
    notes go away. Remembered against what was looked at, so a new photo or a
    corrected serial is flagged again if it still needs it."""
    db = get_db()
    c = await _review_customer(db, customer_id)
    panels = (c.get("site") or {}).get("panels")
    if not panels:
        raise HTTPException(status_code=404, detail="Nothing sent for the panels")
    if not sc.looked_at(panels):
        await db.customers.update_one(
            {"_id": c["_id"]},
            {"$set": {"site.panels.looked": {"sig": sc.look_sig(panels), "at": _iso(_now()),
                                             "by": str(user["_id"])}}})
        await activity.record("site_look_done", user, customer=c, detail={})
    return {"success": True, "message": "Marked as looked at",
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
    await db.customers.update_one({"_id": c["_id"]}, {"$set": {f"site.{part}.device": None, f"site.{part}.owner": None}})
    await activity.record("site_owner_cleared", user, customer=c, detail={"part": part, "worker": doc.get("worker")})
    return {"success": True, "message": "Anyone can send it again now",
            "data": await _review(db, await _review_customer(db, customer_id))}


class RotateIn(BaseModel):
    slot: str = Field(min_length=1, max_length=40)
    degrees: int


@admin_router.put("/site-work/{customer_id}/{part}/rotate")
async def rotate_site_photo(customer_id: str, part: str, body: RotateIn, user=Depends(require(P.SITE_REVIEW))):
    """Remember how a site photo is turned (0 / 90 / 180 / 270, clockwise), so
    the review shows it that way for everyone from now on. The photo itself
    in R2 is not changed."""
    if part not in sc.PARTS:
        raise HTTPException(status_code=404, detail="Unknown part")
    if body.degrees not in ROTATIONS:
        raise HTTPException(status_code=422, detail="Rotation must be 0, 90, 180 or 270")
    db = get_db()
    c = await _review_customer(db, customer_id)
    photo = (((c.get("site") or {}).get(part) or {}).get("photos") or {}).get(body.slot)
    if not isinstance(photo, dict):
        raise HTTPException(status_code=404, detail="No such photo")
    before = photo.get("rotate") or 0
    if before == body.degrees:
        return {"success": True, "data": {"slot": body.slot, "degrees": body.degrees}}
    key = f"site.{part}.photos.{body.slot}"
    res = await db.customers.update_one({"_id": c["_id"], key: {"$exists": True}},
                                        {"$set": {f"{key}.rotate": body.degrees}})
    if res.matched_count != 1:
        raise HTTPException(status_code=409, detail="This photo was just sent again. Reload to see it.")
    await activity.record("site_photo_rotated", user, customer=c, detail={
        "part": part, "slot": body.slot, "from": before, "to": body.degrees})
    return {"success": True, "data": {"slot": body.slot, "degrees": body.degrees}}


# ── Admin: reset ──────────────────────────────────────────────────────────────

# Done steps further on that a reset never touches (the popup warns about them).
LATER_STEPS = ("document_upload", "dcr_ready", "rts_upload", "net_meter", "subsidy_received")


def _untick_choices(part: str, doc: dict, steps: list) -> list:
    """The done steps a reset of this part may untick: the ones the site
    ticked (`ticked`, sure), or, for a part sent before that was recorded,
    every done step of the part (ticked at first when "Done by" is the
    worker; the admin picks)."""
    ticked = set(doc.get("ticked") or [])
    unknown = bool(doc.get("ticks_unknown")) or "ticked" not in doc
    out = []
    for s in steps:
        if s["key"] not in PART_STEPS[part] or s["status"] != "done":
            continue
        if s["key"] in ticked:
            # The office ticked it again itself since (Manage): not the
            # site's tick any more, so a reset leaves it.
            if _site_tick_holds(s):
                out.append({**_step_brief(s), "sure": True, "checked": True})
        elif unknown:
            out.append({**_step_brief(s), "sure": False,
                        "checked": bool(doc.get("worker")) and s.get("performed_by") == doc.get("worker")})
    return out


def _site_tick_holds(s: dict) -> bool:
    """The step's tick is still the site's (ticks from before steps carried a
    source have none and count as the site's)."""
    return s.get("source") in ("site", None)


def _step_brief(s: dict) -> dict:
    return {"key": s["key"], "label": s["label"], "date": s.get("completed_date"), "by": s.get("performed_by")}


def _reset_plan(c: dict) -> dict:
    """What a reset would clear, per part (None = nothing sent)."""
    site = c.get("site") or {}
    steps = merge_steps(c.get("installation_steps"))
    parts = {}
    for part in sc.PARTS:
        doc = site.get(part)
        if not doc:
            parts[part] = None
            continue
        out = {"worker": doc.get("worker"), "sent_at": doc.get("sent_at"),
               "photos": sc.photo_count(doc), "steps": _untick_choices(part, doc, steps)}
        if part == "panels":
            out["serials"] = sum(1 for s in doc.get("serials") or [] if s.get("value"))
            out["photo_doc"] = bool(doc.get("photo_applied"))
        if part == "inverter":
            applied = doc.get("applied")
            out["serial"] = (doc.get("serial") or {}).get("value")
            out["clears_serial"] = applied if applied and c.get("INVERTER_SR_NO") == applied else None
        parts[part] = out
    links = [x for x in site.get("links") or [] if _live(x)]
    return {
        "parts": parts,
        "links": [x.get("worker") for x in links],
        "later_done": [_step_brief(s) for s in steps if s["key"] in LATER_STEPS and s["status"] == "done"],
    }


@admin_router.get("/site-work/{customer_id}/reset")
async def site_reset_plan(customer_id: str, _user=Depends(require(P.SITE_REVIEW))):
    db = get_db()
    return {"success": True, "data": _reset_plan(await _review_customer(db, customer_id))}


class ResetIn(BaseModel):
    parts: list[str] = Field(min_length=1, max_length=len(sc.PARTS))
    untick: list[str] = Field(default_factory=list, max_length=20)
    base: dict[str, Optional[str]] = Field(default_factory=dict)   # part → sent_at the popup showed
    cancel_links: bool = False


def _delete_site_photos(cid: str, part: str) -> int:
    keys = [o["key"] for o in storage.list_objects(f"customers/{cid}/site/{part}/")]
    storage.delete_keys(keys)
    return len(keys)


@admin_router.post("/site-work/{customer_id}/reset")
async def reset_site_work(customer_id: str, body: ResetIn, user=Depends(require(P.SITE_REVIEW))):
    """Undo what the site link did, for the parts chosen: the sent records and
    their photos, the panel serials, the inverter serial (only while it is the
    one the site saved), the installation photo document (only while it is the
    site's), and the steps the admin picked from those the site ticked. With
    `cancel_links` every open link stops working too. Nothing the office
    entered itself is touched."""
    parts = list(dict.fromkeys(body.parts))
    if any(p not in sc.PARTS for p in parts):
        raise HTTPException(status_code=400, detail="Unknown part")
    db = get_db()
    c = await _review_customer(db, customer_id)
    cid = str(c["_id"])
    site = c.get("site") or {}
    plan = _reset_plan(c)
    stale = "This changed meanwhile (something was sent from site). Close and look again."
    for part in parts:
        if (site.get(part) or {}).get("sent_at") != body.base.get(part):
            raise HTTPException(status_code=409, detail=stale)
    untick = list(dict.fromkeys(body.untick))
    if any(not any(k in PART_STEPS[q] for q in parts) for k in untick):
        raise HTTPException(status_code=422, detail="Those steps can't be unticked here")
    # A step the popup offered that is no longer the site's (the office ticked
    # it again since) is left alone.
    allowed = {s["key"] for p in parts for s in (plan["parts"][p] or {}).get("steps") or []}
    untick = [k for k in untick if k in allowed]
    sent = [p for p in parts if site.get(p)]
    if not sent and not body.cancel_links:
        raise HTTPException(status_code=404, detail="Nothing sent from site to reset")

    flt = {"_id": c["_id"]}
    unset, sets = {}, {}
    for part in sent:
        flt[f"site.{part}.sent_at"] = site[part].get("sent_at")
        unset[f"site.{part}"] = ""
    if "panels" in sent:
        unset["site_panel_serials"] = ""
    # A location that came from a part going away: the next best one, or none.
    if (c.get("site_location") or {}).get("part") in sent:
        left = location_from({p: site.get(p) for p in sc.PARTS if p not in sent})
        flt["site_location"] = c["site_location"]
        if left:
            sets["site_location"] = left
        else:
            unset["site_location"] = ""
    cleared_serial = (plan["parts"].get("inverter") or {}).get("clears_serial") if "inverter" in sent else None
    if cleared_serial:
        sets["INVERTER_SR_NO"] = None
        flt["INVERTER_SR_NO"] = cleared_serial
    remaining = [site[p]["sent_at"] for p in sc.PARTS if p not in sent and site.get(p) and site[p].get("sent_at")]
    if remaining:
        sets["site.last_sent_at"] = max(remaining)
    elif "last_sent_at" in site:
        unset["site.last_sent_at"] = ""
    links_cancelled = []
    if body.cancel_links:
        now = _iso(_now())
        links = []
        for x in site.get("links") or []:
            if _live(x):
                x = {**x, "cancelled_at": now}
                links_cancelled.append(x.get("worker"))
            links.append(x)
        if links_cancelled:
            sets["site.links"] = links
            flt["site.links"] = site.get("links")
    update = {k: v for k, v in (("$set", sets), ("$unset", unset)) if v}
    if update:
        res = await db.customers.update_one(flt, update)
        if res.matched_count != 1:
            raise HTTPException(status_code=409, detail=stale)

    # The rest is best effort: the records are already gone.
    problems = []
    photo_doc = "panels" in sent and bool(site["panels"].get("photo_applied"))
    if photo_doc:
        try:
            key = storage.customer_prefix(cid) + INSTALLATION_UPLOAD_KEY
            await asyncio.to_thread(storage.delete_keys, [key])
            await db.customers.update_one({"_id": c["_id"]}, {"$set": {"uploads.installation": False}})
        except Exception as e:
            print(f"site reset: installation photo not removed for {cid}: {e!r}")
            problems.append("the installation photo document")
    photos = 0
    for part in sent:
        try:
            photos += await asyncio.to_thread(_delete_site_photos, cid, part)
        except Exception as e:
            print(f"site reset: photos not deleted for {cid}/{part}: {e!r}")
            problems.append(f"the {part} photos")
    if untick:
        try:
            # A step the site ticked goes only while that tick still holds:
            # one the office ticked again in Manage since stays. (A part sent
            # before ticks were recorded: the admin picked each step.)
            sure = {k for p in sent for k in site[p].get("ticked") or []}
            await work_steps.untick(db, cid, untick, source="site", user=user,
                                    only=lambda s: s["key"] not in sure or _site_tick_holds(s))
        except HTTPException as e:
            print(f"site reset: steps not unticked for {cid}: {e.detail}")
            problems.append("the steps")

    await activity.record("site_reset", user, customer=c, detail={
        "parts": sent,
        "sent": {p: {k: v for k, v in (plan["parts"][p] or {}).items() if k != "steps"} for p in sent},
        "serials": sc.panel_values(site.get("panels") or {}) if "panels" in sent else [],
        "unticked": untick, "inverter_cleared": cleared_serial, "photo_doc_removed": photo_doc,
        "photos_deleted": photos, "links_cancelled": links_cancelled,
    })
    message = "Site work reset" + (f". Could not clear {', '.join(problems)}: try again." if problems else "")
    fresh = await _review_customer(db, customer_id)
    return {"success": True, "message": message,
            "data": {"review": await _review(db, fresh), "problems": problems,
                     "anything_left": any((fresh.get("site") or {}).get(p) for p in sc.PARTS)}}
