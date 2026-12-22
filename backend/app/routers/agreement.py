"""The NP Agreement on its own (Customers page → Agreement): fill what is
missing, print page 1 on stamp paper, upload it back (POST /uploads/{id}/np-stamp),
add the signature the customer sent, download the complete agreement.
See services/agreement.py."""
import asyncio
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from ..core.database import get_db
from ..core.permissions import P, parse_object_id, require
from ..services import activity, storage
from ..services import agreement as ag
from ..services import doc_generation as dg
from ..services.pdf_work import run_pdf

router = APIRouter(prefix="/agreement", tags=["agreement"])


class SignatureBody(BaseModel):
    image: str = Field(max_length=3_000_000)   # data URL, cleaned up in the browser


class PdfBody(BaseModel):
    part: Literal["first_page", "complete"]


async def _customer(customer_id: str) -> dict:
    customer = await get_db().customers.find_one({"_id": parse_object_id(customer_id)})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    return customer


def _state(customer: dict) -> dict:
    prefix = storage.customer_prefix(str(customer["_id"]))
    key = ag.signature_key(customer)
    return {
        "fields": ag.field_values(customer),
        "missing_fields": ag.missing_fields(customer),
        "first_page_fields": ag.first_page_fields(),
        "stamped": bool((customer.get("uploads") or {}).get("np_stamp")),
        "stamped_at": (customer.get("np_stamp_page") or {}).get("at"),
        "printed_at": (customer.get("agreement_page") or {}).get("at"),
        # Page 1 details changed after it was printed: that stamp paper is out of date.
        "changed_since_print": ag.changed_since_print(customer),
        "signature": None if not key else {
            "url": storage.presigned_url(prefix + key, dg.DOWNLOAD_LINK_SECONDS),
            "at": (customer.get("agreement_signature") or {}).get("at") or customer.get("signed_docs_at"),
            # From the signing link: shown, but not removed from here.
            "from_link": key == dg.SIGNATURE_KEY,
        },
    }


@router.get("/{customer_id}")
async def get_agreement(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    return {"success": True, "data": _state(await _customer(customer_id))}


@router.put("/{customer_id}/signature")
async def save_signature(customer_id: str, body: SignatureBody, user=Depends(require(P.DOCUMENTS_MANAGE))):
    from .signing import _compress_signature, _decode_base64_image
    customer = await _customer(customer_id)
    raw = _decode_base64_image(body.image)
    try:
        png = await asyncio.to_thread(_compress_signature, raw or b"")
    except Exception:
        raise HTTPException(status_code=422, detail="No signature found in this picture. Use a clear photo of the signature on white paper.")
    prefix = storage.customer_prefix(customer_id)
    await asyncio.to_thread(storage.upload_bytes, png, prefix + dg.AGREEMENT_SIGNATURE_KEY, "image/png")
    saved = {"at": datetime.now(timezone.utc).isoformat(), "by": str(user["_id"])}
    await get_db().customers.update_one({"_id": customer["_id"]}, {"$set": {"agreement_signature": saved}})
    await activity.record("agreement_signature_saved", user, customer=customer)
    return {"success": True, "message": "Signature saved", "data": _state({**customer, "agreement_signature": saved})}


@router.delete("/{customer_id}/signature")
async def remove_signature(customer_id: str, user=Depends(require(P.DOCUMENTS_MANAGE))):
    customer = await _customer(customer_id)
    prefix = storage.customer_prefix(customer_id)
    await get_db().customers.update_one({"_id": customer["_id"]}, {"$unset": {"agreement_signature": ""}})
    await asyncio.to_thread(storage.delete_keys, [prefix + dg.AGREEMENT_SIGNATURE_KEY, prefix + dg.AGREEMENT_SIGNED_KEY])
    await activity.record("agreement_signature_removed", user, customer=customer)
    customer.pop("agreement_signature", None)
    return {"success": True, "message": "Signature removed", "data": _state(customer)}


async def _download(key: str) -> bytes | None:
    """None only when the file isn't there; any other R2 failure raises."""
    try:
        return await asyncio.to_thread(storage.download_bytes, key)
    except Exception as e:
        if storage.is_missing(e):
            return None
        raise HTTPException(status_code=502, detail="Couldn't read the files from storage. Please try again.")


@router.post("/{customer_id}/pdf")
async def make_agreement(customer_id: str, body: PdfBody, user=Depends(require(P.DOCUMENTS_MANAGE))):
    """Made fresh from the customer's details every time, so it never prints an
    old value. Answers a short-lived R2 link (R2 downloads are free).

    first_page: page 1 to print on the stamp paper; needs only its own details.
    complete:   the stamped page, then the rest with the signature; needs both."""
    customer = await _customer(customer_id)
    first_only = body.part == "first_page"
    missing = [f for f in ag.missing_fields(customer) if not first_only or f["key"] in ag.first_page_fields()]
    if missing:
        raise HTTPException(status_code=422, detail={
            "message": f"Fill in {', '.join(f['label'] for f in missing)} first.", "missing_fields": missing})

    prefix = storage.customer_prefix(customer_id)
    if first_only:
        pdf = await run_pdf(ag.build_first_page, customer)
        out_key, suffix = prefix + dg.AGREEMENT_PRINT_KEY, "_NP_Agreement_Page_1.pdf"
    else:
        key = ag.signature_key(customer)
        stamped, signature = await asyncio.gather(
            _download(prefix + dg.NP_STAMP_UPLOAD_KEY), _download(prefix + key) if key else _nothing())
        if not stamped or not signature:
            need = " and ".join(what for what, have in (("the stamped page 1", stamped),
                                                        ("the customer's signature", signature)) if not have)
            raise HTTPException(status_code=400, detail=f"Add {need} first.")
        try:
            pdf = await run_pdf(ag.build_agreement, customer, signature, stamped)
        except ag.AgreementNotMade as e:
            print(f"Agreement for {customer_id} not made: {e}")
            raise HTTPException(status_code=500, detail="The signature could not be put on the agreement. Add it again.")
        out_key, suffix = prefix + dg.AGREEMENT_SIGNED_KEY, "_NP_Agreement_Signed.pdf"

    await asyncio.to_thread(storage.upload_bytes, pdf, out_key, "application/pdf")
    if first_only:
        page = {"at": datetime.now(timezone.utc).isoformat(), "values": ag.first_page_values(customer)}
        await get_db().customers.update_one({"_id": customer["_id"]}, {"$set": {"agreement_page": page}})
        customer["agreement_page"] = page
    await activity.record("agreement_made", user, customer=customer, detail={"part": body.part})
    return {"success": True, "message": "Agreement ready", "data": {
        "name": dg.sanitize(customer["CONSUMER_NAME"]) + suffix,
        "url": storage.presigned_url(out_key, dg.DOWNLOAD_LINK_SECONDS),
        "state": _state(customer)}}


async def _nothing() -> None:
    return None
