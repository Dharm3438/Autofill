"""Customers page -> Documents: everything the full signed set needs in one
place, and building it in the office. See services/office_docs.py."""
import asyncio
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field

from ..core.database import get_db
from ..core.permissions import P, parse_object_id, require
from ..services import activity, storage
from ..services import agreement as ag
from ..services import doc_generation as dg
from ..services import office_docs as od
from ..services.doc_status import claim_generation, effective_doc_status, generation_running
from ..services.signed_docs import effective_signing_status, link_signed, signing_problem

router = APIRouter(prefix="/office-docs", tags=["documents"])

FROM_LINK = ("The customer gave this on the signing link, so it can't be changed here. "
             "Send a new signing link to change it.")


class PhotoBody(BaseModel):
    image: str = Field(max_length=3_000_000)   # data URL, cropped in the browser


class BuildBody(BaseModel):
    agreed: bool = False   # the customer agreed to this signature on all documents


async def _customer(customer_id: str) -> dict:
    customer = await get_db().customers.find_one({"_id": parse_object_id(customer_id)})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    return customer


def _state(customer: dict) -> dict:
    prefix = storage.customer_prefix(str(customer["_id"]))
    from_link = link_signed(customer)

    def image(key: str | None, at: str | None) -> dict | None:
        return key and {"url": storage.presigned_url(prefix + key, dg.DOWNLOAD_LINK_SECONDS),
                        "at": at, "from_link": from_link}
    signed_at = customer.get("link_signed_at") or customer.get("signed_docs_at")
    added = od.office_images(customer)
    report = dg.validate_customer_for_generation(customer) or {}
    uploads = customer.get("uploads") or {}
    return {
        "missing_fields": report.get("missing_fields") or [],
        "signature": image(ag.signature_key(customer), signed_at if from_link else added["signature"]),
        "aadhaar": {s: image(od.aadhaar_key(customer, s), signed_at if from_link else added[s]) for s in od.SIDES},
        "agreement": {
            "stamped": bool(uploads.get("np_stamp")),
            "optional": dg.agreement_optional(customer),
            "missing": [f["label"] for f in ag.missing_fields(customer)],
            "changed": [f["label"] for f in ag.changed_since_print(customer)],
        },
        "uploads": {k: bool(uploads.get(k)) for k in ("installation", "dcr")},
        "still_needs": od.missing_for_build(customer),
        "agreed": from_link or od.agreed(customer),
        "row": row_status(customer),
    }


def row_status(customer: dict) -> dict:
    """The document fields a Customers row shows."""
    return {
        "doc_status": effective_doc_status(customer),
        "docs_held": customer.get("docs_held") or [],
        "docs_changed": od.docs_changed(customer),
        "signing_status": effective_signing_status(customer),
        "signing_problem": signing_problem(customer),
        "signed_by": customer.get("signed_by"),
    }


@router.get("/{customer_id}")
async def get_office_docs(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    return {"success": True, "data": _state(await _customer(customer_id))}


@router.put("/{customer_id}/aadhaar/{side}")
async def save_aadhaar(customer_id: str, side: Literal["front", "back"], body: PhotoBody,
                       user=Depends(require(P.DOCUMENTS_MANAGE))):
    from .signing import _compress_photo, _decode_base64_image
    customer = await _customer(customer_id)
    if link_signed(customer):
        raise HTTPException(status_code=409, detail=FROM_LINK)
    try:
        jpg = await asyncio.to_thread(_compress_photo, _decode_base64_image(body.image) or b"")
    except Exception:
        raise HTTPException(status_code=422, detail="Couldn't read that picture. Use a JPG or PNG photo.")
    await asyncio.to_thread(storage.upload_bytes, jpg, storage.customer_prefix(customer_id) + od.SIDES[side][0], "image/jpeg")
    saved = {"at": datetime.now(timezone.utc).isoformat(), "by": str(user["_id"])}
    await get_db().customers.update_one({"_id": customer["_id"]}, {"$set": {f"office_aadhaar.{side}": saved}})
    await activity.record("aadhaar_photo_saved", user, customer=customer, detail={"side": side})
    return {"success": True, "message": "Photo saved", "data": _state(await _customer(customer_id))}


@router.post("/{customer_id}/build")
async def build_documents(customer_id: str, body: BuildBody, background_tasks: BackgroundTasks,
                          user=Depends(require(P.DOCUMENTS_MANAGE))):
    """The whole set with the signature and Aadhaar photos; "signed" once it is
    made."""
    db = get_db()
    customer = await _customer(customer_id)
    missing = od.missing_for_build(customer)
    if missing:
        raise HTTPException(status_code=422, detail=f"Still needed: {', '.join(missing)}.")
    from_link = link_signed(customer)
    if not from_link and not (body.agreed or od.agreed(customer)):
        raise HTTPException(status_code=422, detail="Confirm that the customer has agreed to use this signature on all documents.")
    if generation_running(customer):
        raise HTTPException(status_code=409, detail="The documents are being made already. Please wait a moment.")

    images = None
    if not from_link:
        # The customer is sending theirs from the link this moment: that one wins.
        stale = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
        if await db.signing_submissions.find_one(
                {"customer_id": customer_id, "submitted": {"$ne": True}, "submitting_at": {"$gte": stale}}):
            raise HTTPException(status_code=409, detail="The customer is signing on the link right now. Please wait a moment.")
        images = await _read_images(customer)

    if not await claim_generation(db, customer["_id"]):
        raise HTTPException(status_code=409, detail="The documents are being made already. Please wait a moment.")

    if images:
        prefix = storage.customer_prefix(customer_id)
        try:
            await asyncio.gather(*(asyncio.to_thread(storage.upload_bytes, data, prefix + key, mime) for data, key, mime in (
                (images["signature"], dg.SIGNATURE_KEY, "image/png"),
                (images["aadhar_front"], dg.AADHAR_FRONT_KEY, "image/jpeg"),
                (images["aadhar_back"], dg.AADHAR_BACK_KEY, "image/jpeg"))))
        except Exception as e:
            print(f"Office images for {customer_id} not saved: {e!r}")
            await db.customers.update_one({"_id": customer["_id"]}, {"$set": {"doc_status": customer.get("doc_status") or "none"}})
            raise HTTPException(status_code=502, detail="Couldn't save the photos to storage. Please try again.")
        update = {"signed_by": "office"}
        if not od.agreed(customer):
            await activity.record("office_signature_agreed", user, customer=customer)
        update["office_signing"] = {"at": datetime.now(timezone.utc).isoformat(), "by": str(user["_id"]),
                                    "images": od.office_images(customer)}
        # A set that is signed already stays "signed" while it is made again.
        if customer.get("signing_status") != "signed":
            update["signing_status"] = "finalizing"
        await db.customers.update_one({"_id": customer["_id"]}, {"$set": update, "$unset": {"signing_problem": ""}})

    background_tasks.add_task(_build_task, customer_id, images)
    await activity.record("office_documents_built", user, customer=customer)
    return {"success": True, "message": "Making the documents", "data": _state(await _customer(customer_id))}


async def _read_images(customer: dict) -> dict:
    prefix = storage.customer_prefix(str(customer["_id"]))
    keys = {"signature": ag.signature_key(customer),
            **{f"aadhar_{s}": od.aadhaar_key(customer, s) for s in od.SIDES}}
    try:
        data = await asyncio.gather(*(asyncio.to_thread(storage.download_bytes, prefix + k) for k in keys.values()))
    except Exception as e:
        print(f"Office images for {customer['_id']} not read: {e!r}")
        if storage.is_missing(e):
            raise HTTPException(status_code=400, detail="A photo is no longer in storage. Add the signature and Aadhaar photos again.")
        raise HTTPException(status_code=502, detail="Couldn't read the photos from storage. Please try again.")
    return dict(zip(keys, data))


async def _build_task(customer_id: str, images: dict | None) -> None:
    from ..services.signed_docs import make_documents
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)})
    if customer:
        await make_documents(db, customer, images)
