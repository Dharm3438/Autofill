"""
Admin document uploads.

Three per-customer documents the admin supplies manually:
  • installation  — a single installation photo, converted to a one-page PDF
  • np_stamp      — the NP-Agreement first page printed on ₹100 stamp paper,
                    signed/stamped and scanned back as a PDF (merged in front
                    of the generated NP agreement at delivery time)
  • dcr           — the official DCR PDF downloaded from the government portal

Stored under the protected sub-prefix customers/{id}/uploads/ so document
regeneration (which wipes generated PDFs) never deletes them.
"""
import io
import asyncio
import logging
from datetime import datetime, timezone
from fastapi import APIRouter, HTTPException, Depends, UploadFile, File
from fastapi.responses import StreamingResponse
from bson import ObjectId

from ..core.database import get_db
from ..core.permissions import P, require, parse_object_id
from ..services import activity, compress, storage
from ..services.dcr_extract import extract_dcr, dcr_warnings
from ..services.compress import DOC_MAX_BYTES, NP_STAMP_MAX_BYTES
from ..services.pdf_work import run_pdf
from ..services.doc_generation import (
    DOWNLOAD_LINK_SECONDS,
    INSTALLATION_UPLOAD_KEY,
    DCR_UPLOAD_KEY,
    NP_STAMP_UPLOAD_KEY,
    uploaded_docs_present,
)

router = APIRouter(prefix="/uploads", tags=["uploads"])
log = logging.getLogger(__name__)

# kind -> (storage key suffix, customer.uploads flag)
UPLOAD_KINDS = {
    "installation": (INSTALLATION_UPLOAD_KEY, "installation"),
    "np_stamp":     (NP_STAMP_UPLOAD_KEY,     "np_stamp"),
    "dcr":          (DCR_UPLOAD_KEY,          "dcr"),
}

MAX_BYTES = 15 * 1024 * 1024  # 15 MB per upload


async def _get_customer(db, customer_id: str) -> dict:
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    return customer


async def _read_limited(file: UploadFile) -> bytes:
    data = await file.read()
    if not data:
        raise HTTPException(status_code=400, detail="Empty file")
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail="File exceeds 15 MB limit")
    return data


# Every upload is stored under 300 KB (services/compress.py): the installation
# photo becomes a one-page A4 PDF within the budget, and an uploaded PDF (DCR,
# stamped NP page) has its scanned images recompressed when it is bigger. The
# browser already shrinks photos before sending (utils/shrinkImage.js).
INSTALLATION_PHOTO_MAX_PX = 1600


def _image_to_pdf(raw: bytes) -> bytes:
    """One installation photo -> a one-page PDF under DOC_MAX_BYTES."""
    try:
        return compress.image_to_pdf(raw, DOC_MAX_BYTES, INSTALLATION_PHOTO_MAX_PX)
    except ValueError:
        raise HTTPException(status_code=400, detail="Could not read image. Upload a valid JPG/PNG.")


async def store_installation_photo(customer_id: str, raw: bytes, from_site: bool = False) -> int:
    """Save a photo as the customer's installation photo PDF (replacing any
    earlier one) and set the upload flag. Returns the stored size in bytes.
    Used by the admin upload, the customer's signing page and the site link
    (`from_site`). Any other photo marks a site photo as no longer the one in
    use, so resetting the site work never deletes it."""
    pdf = await run_pdf(_image_to_pdf, raw)
    key = storage.customer_prefix(customer_id) + INSTALLATION_UPLOAD_KEY
    await asyncio.to_thread(storage.upload_bytes, pdf, key, "application/pdf")
    db = get_db()
    await _set_upload_flag(db, customer_id, "installation", True)
    if not from_site:
        await db.customers.update_one(
            {"_id": parse_object_id(customer_id), "site.panels.photo_applied": True},
            {"$set": {"site.panels.photo_applied": False}})
    return len(pdf)


def _stamp_page_pdf(raw: bytes) -> tuple[bytes, int]:
    """(the stamped first page as a one-page PDF within its budget, pages in the
    upload): a scan, or a photo of it. Only page 1 of a longer PDF is kept: some
    upload the whole agreement, whose other pages the app adds itself."""
    if raw.startswith(b"%PDF"):
        try:
            page, pages = compress.first_page_only(raw)
        except ValueError:
            raise HTTPException(status_code=400, detail="Could not open this PDF. It may be damaged or locked with a password.")
        return compress.fit_pdf_under(page, NP_STAMP_MAX_BYTES), pages
    try:
        return compress.image_to_pdf(raw, NP_STAMP_MAX_BYTES), 1
    except ValueError:
        raise HTTPException(status_code=400, detail="Upload the stamped page as a PDF or a JPG/PNG photo.")


def _kb(n: int) -> str:
    return f"{max(1, round(n / 1024))} KB"


def _ensure_pdf(raw: bytes):
    if not raw.startswith(b"%PDF"):
        raise HTTPException(status_code=400, detail="File must be a PDF")


async def _set_upload_flag(db, customer_id: str, flag: str, value: bool):
    await db.customers.update_one(
        {"_id": parse_object_id(customer_id)},
        {"$set": {f"uploads.{flag}": value}},
    )


@router.get("/{customer_id}")
async def get_upload_status(customer_id: str, _=Depends(require(P.UPLOADS_MANAGE))):
    """Report which uploads actually exist in R2, and re-sync the Mongo flags
    so the customer list / Send-link gating can never drift from reality."""
    db = get_db()
    await _get_customer(db, customer_id)
    prefix = storage.customer_prefix(customer_id)
    status = await asyncio.to_thread(uploaded_docs_present, prefix)
    await db.customers.update_one({"_id": parse_object_id(customer_id)}, {"$set": {"uploads": status}})
    return {"success": True, "data": status}


@router.post("/{customer_id}/installation")
async def upload_installation(customer_id: str, file: UploadFile = File(...), user=Depends(require(P.UPLOADS_MANAGE))):
    db = get_db()
    customer = await _get_customer(db, customer_id)
    raw = await _read_limited(file)
    size = await store_installation_photo(customer_id, raw)
    await activity.record("file_uploaded", user, customer=customer, detail={"kind": "installation"})
    return {"success": True, "message": f"Installation photo uploaded ({_kb(size)})", "data": {"size": size}}


@router.post("/{customer_id}/np-stamp")
async def upload_np_stamp(customer_id: str, file: UploadFile = File(...), user=Depends(require(P.UPLOADS_MANAGE))):
    db = get_db()
    customer = await _get_customer(db, customer_id)
    raw = await _read_limited(file)
    pdf, pages = await run_pdf(_stamp_page_pdf, raw)

    key = storage.customer_prefix(customer_id) + NP_STAMP_UPLOAD_KEY
    await asyncio.to_thread(storage.upload_bytes, pdf, key, "application/pdf")
    # What this paper says: the details page 1 was last printed with (else
    # today's), so a later change shows that it must be printed again.
    from ..services.agreement import first_page_values
    values = (customer.get("agreement_page") or {}).get("values") or first_page_values(customer)
    await db.customers.update_one({"_id": customer["_id"]}, {"$set": {
        "uploads.np_stamp": True,
        "np_stamp_page": {"at": datetime.now(timezone.utc).isoformat(), "values": values}}})
    await activity.record("file_uploaded", user, customer=customer, detail={"kind": "np_stamp"})
    message = f"Stamped NP first page uploaded ({_kb(len(pdf))})"
    if pages > 1:
        message += f". The PDF had {pages} pages: only page 1 was kept"
    return {"success": True, "message": message, "data": {"size": len(pdf), "pages": pages}}


@router.post("/{customer_id}/dcr")
async def upload_dcr(customer_id: str, file: UploadFile = File(...), user=Depends(require(P.UPLOADS_MANAGE))):
    db = get_db()
    customer = await _get_customer(db, customer_id)
    raw = await _read_limited(file)
    _ensure_pdf(raw)
    pdf = await run_pdf(compress.fit_pdf_under, raw, DOC_MAX_BYTES)

    key = storage.customer_prefix(customer_id) + DCR_UPLOAD_KEY
    await asyncio.to_thread(storage.upload_bytes, pdf, key, "application/pdf")
    await _set_upload_flag(db, customer_id, "dcr", True)

    # Read the panel serial numbers (for the bank letter) from the original
    # file — a new DCR replaces any read or typed before.
    dcr, warnings = None, []
    try:
        dcr = await run_pdf(extract_dcr, raw)
        warnings = dcr_warnings(dcr, customer)
        dcr["extracted_at"] = datetime.now(timezone.utc)
        await db.customers.update_one({"_id": customer["_id"]}, {"$set": {"dcr": dcr}})
    except ValueError:
        log.warning("DCR upload %s: could not read the PDF's text", customer_id)
        warnings = ["Could not read the panel serial numbers from this PDF. Type them in by hand."]

    await activity.record("file_uploaded", user, customer=customer,
                          detail={"kind": "dcr", "panel_serials": len((dcr or {}).get("serials") or [])})
    # The DCR is in: tick DCR Ready (Done by = the worker set to do DCR on the
    # Workers list). Never unticked when the file is removed.
    from ..services.work_steps import auto_tick
    dcr_ready = await auto_tick(db, customer_id, "dcr_ready", source="dcr", user=user)
    found = len((dcr or {}).get("serials") or [])
    message = f"DCR document uploaded ({_kb(len(pdf))})"
    if found:
        message += f" — {found} panel serial number{'s' if found != 1 else ''} read"
    if dcr_ready:
        message += " — DCR Ready ticked"
    return {"success": True, "message": message, "data": {
        "size": len(pdf),
        "serials": (dcr or {}).get("serials") or [],
        "warnings": warnings,
        "dcr_ready_ticked": dcr_ready,
    }}


@router.get("/{customer_id}/{kind}")
async def preview_upload(customer_id: str, kind: str, _=Depends(require(P.UPLOADS_MANAGE))):
    if kind not in UPLOAD_KINDS:
        raise HTTPException(status_code=404, detail="Unknown upload type")
    key_suffix, _flag = UPLOAD_KINDS[kind]
    key = storage.customer_prefix(customer_id) + key_suffix
    if not await asyncio.to_thread(storage.object_exists, key):
        raise HTTPException(status_code=404, detail="Not uploaded yet")
    data = await asyncio.to_thread(storage.download_bytes, key)
    return StreamingResponse(
        io.BytesIO(data),
        media_type="application/pdf",
        headers={"Content-Disposition": f'inline; filename="{kind}.pdf"'},
    )


@router.get("/{customer_id}/{kind}/link")
async def preview_upload_link(customer_id: str, kind: str, _=Depends(require(P.UPLOADS_MANAGE))):
    """A short-lived direct R2 link to an uploaded document, opened in a new
    tab, so the file doesn't pass through this server (R2 downloads are free)."""
    if kind not in UPLOAD_KINDS:
        raise HTTPException(status_code=404, detail="Unknown upload type")
    key_suffix, _flag = UPLOAD_KINDS[kind]
    key = storage.customer_prefix(customer_id) + key_suffix
    if not await asyncio.to_thread(storage.object_exists, key):
        raise HTTPException(status_code=404, detail="Not uploaded yet")
    url = storage.presigned_url(key, DOWNLOAD_LINK_SECONDS, filename=f"{kind}.pdf", content_type="application/pdf")
    return {"success": True, "data": {"url": url}}


@router.delete("/{customer_id}/{kind}")
async def delete_upload(customer_id: str, kind: str, user=Depends(require(P.UPLOADS_MANAGE))):
    if kind not in UPLOAD_KINDS:
        raise HTTPException(status_code=404, detail="Unknown upload type")
    db = get_db()
    customer = await _get_customer(db, customer_id)
    key_suffix, flag = UPLOAD_KINDS[kind]
    key = storage.customer_prefix(customer_id) + key_suffix
    await asyncio.to_thread(storage.delete_keys, [key])
    await _set_upload_flag(db, customer_id, flag, False)
    if kind == "np_stamp":
        await db.customers.update_one({"_id": customer["_id"]}, {"$unset": {"np_stamp_page": ""}})
    if kind == "dcr":  # the serials read from it go with it (ones typed by hand stay)
        await db.customers.update_one({"_id": customer["_id"], "dcr.edited_at": {"$exists": False}},
                                      {"$unset": {"dcr": ""}})
    await activity.record("file_deleted", user, customer=customer, detail={"kind": flag})
    return {"success": True, "message": "Upload removed"}
