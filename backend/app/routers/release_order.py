"""Release order (Customers page, admin): the customer's details and
generation meter photo, sent by hand on WhatsApp to a chosen number
(services/release_order.py). The server sends nothing itself.

The photo is the one uploaded here, else the wiring part's generation meter
photo from the site link; without either the message goes alone."""
import asyncio
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, File, HTTPException, Response, UploadFile
from pydantic import BaseModel, Field

from ..core.database import get_db
from ..core.permissions import P, parse_object_id, require
from ..services import activity, compress, storage
from ..services import release_order as ro
from ..services import site_capture as sc
from ..services.doc_generation import DOWNLOAD_LINK_SECONDS, sanitize
from ..services.work_steps import auto_tick
from .uploads import _read_limited

router = APIRouter(prefix="/release-order", tags=["release-order"])

PHOTO_KEY = "uploads/release_order_meter.jpg"
PHOTO_MAX_PX = 1600


class SentIn(BaseModel):
    what: Literal["message", "photo", "both"]   # both = one message, the photo with its text
    phone: str | None = Field(default=None, pattern=r"^[6-9]\d{9}$")   # who it went to


async def _customer(customer_id: str) -> dict:
    customer = await get_db().customers.find_one({"_id": parse_object_id(customer_id)}, {
        "CONSUMER_NAME": 1, "CONSUMER_NO": 1, "CONSUMER_ADDRESS": 1, "CONSUMER_APP_NO": 1, "SOLAR_CAPACITY": 1,
        "INSTALLATION_CITY": 1, "ZONE": 1, "portal.sub_division": 1, "site.wiring.photos.gen_meter": 1,
        "release_order": 1})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    return customer


def _photo_key(customer: dict) -> tuple[str, str] | None:
    cid = str(customer["_id"])
    wiring = (customer.get("site") or {}).get("wiring") or {}
    if (customer.get("release_order") or {}).get("photo_at"):
        return storage.customer_prefix(cid) + PHOTO_KEY, "upload"
    if (wiring.get("photos") or {}).get("gen_meter"):
        return sc.photo_key(cid, "wiring", "gen_meter"), "site"
    return None


def _photo(customer: dict) -> dict | None:
    found = _photo_key(customer)
    if not found:
        return None
    key, source = found
    return {"url": storage.presigned_url(key, DOWNLOAD_LINK_SECONDS), "source": source,
            "name": f"{sanitize(customer.get('CONSUMER_NAME') or 'Customer')}_Generation_Meter.jpg"}


async def _state(customer: dict) -> dict:
    return {"recipients": await ro.recipients(get_db()), "message": ro.message(customer), "missing": ro.missing(customer),
            "photo": _photo(customer), "release_order": customer.get("release_order")}


@router.get("/{customer_id}")
async def get_release_order(customer_id: str, _=Depends(require(P.RELEASE_ORDER_SEND))):
    return {"success": True, "data": await _state(await _customer(customer_id))}


@router.get("/{customer_id}/photo")
async def get_photo(customer_id: str, _=Depends(require(P.RELEASE_ORDER_SEND))):
    """The photo itself, only for a browser that couldn't fetch the R2 link:
    everyone else gets it from R2, which costs no Render bandwidth."""
    found = _photo_key(await _customer(customer_id))
    if not found:
        raise HTTPException(status_code=404, detail="No photo for this customer")
    try:
        data = await asyncio.to_thread(storage.download_bytes, found[0])
    except Exception as exc:
        if storage.is_missing(exc):
            raise HTTPException(status_code=404, detail="The photo is no longer stored. Upload it again.")
        raise
    return Response(data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


def _jpeg(raw: bytes) -> bytes:
    return compress.jpeg_under(compress.open_photo(raw, PHOTO_MAX_PX), compress.DOC_MAX_BYTES, PHOTO_MAX_PX)


@router.put("/{customer_id}/photo")
async def upload_photo(customer_id: str, file: UploadFile = File(...), user=Depends(require(P.RELEASE_ORDER_SEND))):
    customer = await _customer(customer_id)
    raw = await _read_limited(file)
    try:
        jpeg = await asyncio.to_thread(_jpeg, raw)
    except (ValueError, OSError):   # OSError: a picture cut off midway
        raise HTTPException(status_code=400, detail="Could not read the photo. Upload a JPG or PNG.")
    await asyncio.to_thread(storage.upload_bytes, jpeg, storage.customer_prefix(customer_id) + PHOTO_KEY, "image/jpeg")
    await get_db().customers.update_one({"_id": customer["_id"]}, {"$set": {
        "release_order.photo_at": datetime.now(timezone.utc).isoformat()}})
    await activity.record("release_order_photo", user, customer=customer)
    return {"success": True, "message": "Photo saved", "data": await _state(await _customer(customer_id))}


@router.put("/{customer_id}/sent")
async def mark_sent(customer_id: str, body: SentIn, user=Depends(require(P.RELEASE_ORDER_SEND))):
    """The admin tapped Send: WhatsApp doesn't tell us more than that."""
    customer = await _customer(customer_id)
    now = datetime.now(timezone.utc).isoformat()
    fields = {}
    if body.what != "photo":
        fields.update({"release_order.sent_at": now, "release_order.sent_by": str(user["_id"])})
    if body.what != "message":
        fields["release_order.photo_sent_at"] = now
    if body.phone:
        fields["release_order.sent_to"] = body.phone
    await get_db().customers.update_one({"_id": customer["_id"]}, {"$set": fields})
    await activity.record("release_order_sent", user, customer=customer, detail={"what": body.what, "to": body.phone})
    # The release order goes out once the RTS is done: tick RTS Upload, with a
    # photo or without. The photo alone (iPhone's first tap) isn't the order yet.
    rts = body.what != "photo" and await auto_tick(get_db(), customer_id, "rts_upload", source="release_order", user=user)
    return {"success": True, "message": "Marked as sent" + (" — RTS Upload ticked" if rts else ""),
            "data": {"release_order": (await _customer(customer_id)).get("release_order"), "rts_ticked": rts}}
