"""
Dealer updates (admin only, `dealer_updates:manage`): every morning each dealer gets one WhatsApp
message (MSG91 template, Marathi) with their PDF — customers whose panels are pending, then those
not started, oldest first, with the money to collect. services/dealer_update*.py do the work.

GET  /api/dealer-updates               the page: settings, today's figures per dealer, last sends
POST /api/dealer-updates/preview       {dealer}: make that dealer's PDF, answer an R2 link to it
POST /api/dealer-updates/test          {dealer, to}: send that dealer's update to any number
POST /api/dealer-updates/send          {dealer}: send it to the dealer now
POST /api/dealer-updates/run           send today's update to every dealer not sent yet today
PUT  /api/dealer-updates/settings      {paused?, template?, language?}
POST /api/dealer-updates/refresh       read MSG91's delivery report into the last sends

POST /api/dealer-updates/daily         the morning timer (.github/workflows/dealer-updates.yml), with
                                       X-Digest-Key = DIGEST_KEY; does nothing while paused
"""
import hmac
import re
from datetime import timedelta

from fastapi import APIRouter, Depends, Header, HTTPException
from pydantic import BaseModel, Field

from ..core.config import settings
from ..core.database import get_db
from ..core.localtime import local_today
from ..core.permissions import P, require
from ..services import activity, dealer_update_send as dus
from ..services import whatsapp as wa
from ..services.dealer_update import dealer_key

router = APIRouter(prefix="/dealer-updates", tags=["dealer-updates"])

TEMPLATE_RE = re.compile(r"^[a-z0-9_]{1,512}$")


def _send_out(s: dict) -> dict:
    return {
        "id": str(s["_id"]), "day": s.get("day"), "dealer": s.get("dealer"), "to": s.get("to"),
        "kind": s.get("kind"), "status": s.get("status"), "error": s.get("error"),
        "at": s.get("at"), "by": s.get("by"), "figures": s.get("figures") or {},
    }


def _summary(update: dict) -> dict:
    """A dealer's figures for the page (no customer rows)."""
    return {
        "dealer": update["dealer"], "phone": update["phone"],
        "phone_ok": len(wa.wa_number(update["phone"])) == 12,
        **dus.figures(update), "to_collect": update["to_collect"],
    }


async def _find(db, name: str, today):
    data = await dus.load_updates(db, today)
    for u in data["dealers"]:
        if dealer_key(u["dealer"]) == dealer_key(name):
            return u
    raise HTTPException(status_code=404, detail=f"{name} has no customer with panels pending or not started")


@router.get("", dependencies=[Depends(require(P.DEALER_UPDATES))])
async def overview():
    db = get_db()
    today = local_today()
    data = await dus.load_updates(db, today)
    since = (today - timedelta(days=7)).isoformat()
    sends = [_send_out(s) async for s in db.dealer_update_sends.find({"day": {"$gte": since}}).sort("at", -1).limit(300)]
    last = {}
    for s in sends:   # newest first: the first one per dealer is their latest
        last.setdefault(dealer_key(s["dealer"]), s)
    dealers = [{**_summary(u), "last": last.get(dealer_key(u["dealer"]))} for u in data["dealers"]]
    run = await db.dealer_update_runs.find_one({"_id": today.isoformat()})
    return {"success": True, "message": "", "data": {
        "today": today.isoformat(), "settings": await dus.get_settings(db), "configured": dus.configured(),
        "dealers": dealers, "no_dealer": data["no_dealer"], "sends": sends[:60],
        "run": {"last_at": run.get("last_at"), **(run.get("last") or {})} if run else None,
    }}


class DealerIn(BaseModel):
    dealer: str = Field(min_length=1, max_length=200)


class TestIn(DealerIn):
    to: str = Field(min_length=10, max_length=20)


@router.post("/preview")
async def preview(body: DealerIn, user=Depends(require(P.DEALER_UPDATES))):
    today = local_today()
    update = await _find(get_db(), body.dealer, today)
    url, name, size = await dus.pdf_link(update, today)
    return {"success": True, "message": "", "data": {"url": url, "name": name, "bytes": size}}


def _need_whatsapp():
    if not dus.configured():
        raise HTTPException(status_code=503, detail="WhatsApp is not set up (MSG91_AUTHKEY / MSG91_WHATSAPP_NUMBER)")


@router.post("/test")
async def test_send(body: TestIn, user=Depends(require(P.DEALER_UPDATES))):
    _need_whatsapp()
    if len(wa.wa_number(body.to)) != 12:
        raise HTTPException(status_code=422, detail="Enter a 10-digit mobile number")
    db = get_db()
    today = local_today()
    sent = await dus.send_one(db, await _find(db, body.dealer, today), today, body.to, "test", user)
    if sent["status"] == "failed":
        raise HTTPException(status_code=502, detail=f"Not sent: {sent.get('error')}")
    return {"success": True, "message": "Test sent", "data": _send_out({**sent, "_id": sent["_id"]})}


@router.post("/send")
async def send_now(body: DealerIn, user=Depends(require(P.DEALER_UPDATES))):
    _need_whatsapp()
    db = get_db()
    today = local_today()
    update = await _find(db, body.dealer, today)
    if len(wa.wa_number(update["phone"])) != 12:
        raise HTTPException(status_code=422, detail=f"{update['dealer']} has no 10-digit mobile in the Dealer list")
    sent = await dus.send_one(db, update, today, update["phone"], "manual", user)
    if sent["status"] == "failed":
        raise HTTPException(status_code=502, detail=f"Not sent: {sent.get('error')}")
    return {"success": True, "message": f"Sent to {update['dealer']}", "data": _send_out(sent)}


@router.post("/run")
async def run_now(user=Depends(require(P.DEALER_UPDATES))):
    _need_whatsapp()
    result = await dus.run_daily(get_db(), local_today(), user=user, automatic=False)
    return {"success": True, "message": f"Sent to {len(result['sent'])} dealers", "data": result}


class SettingsIn(BaseModel):
    paused: bool | None = None
    template: str | None = Field(default=None, max_length=512)
    language: str | None = Field(default=None, max_length=10)


@router.put("/settings")
async def update_settings(body: SettingsIn, user=Depends(require(P.DEALER_UPDATES))):
    if body.template is not None and not TEMPLATE_RE.match(body.template):
        raise HTTPException(status_code=422, detail="Template name: small letters, digits and _ only, as in MSG91")
    if body.language is not None and not re.fullmatch(r"[a-z]{2}(_[A-Z]{2})?", body.language):
        raise HTTPException(status_code=422, detail="Language code like mr, hi or en_US")
    db = get_db()
    before = await dus.get_settings(db)
    after = await dus.save_settings(db, body.model_dump())
    if after != before:
        await activity.record("dealer_update_settings", user, db=db, detail={"before": before, "after": after})
    return {"success": True, "message": "Saved", "data": after}


@router.post("/refresh", dependencies=[Depends(require(P.DEALER_UPDATES))])
async def refresh():
    _need_whatsapp()
    try:
        changed = await dus.refresh_delivery(get_db(), local_today())
    except wa.WhatsAppError as e:
        raise HTTPException(status_code=502, detail=str(e))
    return {"success": True, "message": f"{changed} updated", "data": {"changed": changed}}


@router.post("/daily")
async def daily(x_digest_key: str = Header(default="")):
    """The morning timer. Same key as the daily digest (DIGEST_KEY)."""
    if len(settings.DIGEST_KEY) < 32:
        raise HTTPException(status_code=503, detail="Not set up (DIGEST_KEY)")
    if not hmac.compare_digest(x_digest_key.encode(), settings.DIGEST_KEY.encode()):
        raise HTTPException(status_code=403, detail="Wrong key")
    try:
        result = await dus.run_daily(get_db(), local_today())
    except wa.WhatsAppNotConfigured as e:
        raise HTTPException(status_code=503, detail=str(e))
    print(f"dealer updates: {result}")
    return {"success": True, "message": "paused" if result["paused"] else f"sent {len(result['sent'])}", "data": result}
