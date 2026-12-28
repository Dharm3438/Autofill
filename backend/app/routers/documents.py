import io
import asyncio
import fitz  # PyMuPDF
from fastapi import APIRouter, HTTPException, Depends, BackgroundTasks
from fastapi.responses import StreamingResponse
from ..core.database import get_db
from ..core.permissions import P, require, parse_object_id
from ..services import activity, datasheets, storage
from bson import ObjectId
from ..models.quotation import CUSTOMER_QUOTATION_FIELDS, customer_quotation
from ..services.doc_status import claim_generation, effective_doc_status, generation_running

from ..services.doc_generation import (
    DOWNLOAD_LINK_SECONDS,
    bundle_links,
    build_customer_bundle,
    zip_bundle,
    list_customer_documents,
    validate_customer_for_generation,
    documents_on_hold,
    generation_blocked,
    held_summary,
    held_message,
    optional_fields_report,
    required_fields_by_document,
    NP_FIRST_PAGE_SUFFIX as _NP_FIRST_PAGE_SUFFIX,
    NP_AGREEMENT_SUFFIX as _NP_AGREEMENT_SUFFIX,
    UPLOAD_PREFIX as _UPLOAD_PREFIX,
    merge_pdf_front,
)
from ..services.pdf_work import run_pdf
from ..services.office_docs import docs_changed
from ..services.signed_docs import effective_signing_status, needs_signed_generation, signing_problem

router = APIRouter(prefix="/documents", tags=["documents"])


@router.post("/generate/{customer_id}")
async def generate_documents(
    customer_id: str,
    background_tasks: BackgroundTasks,
    user=Depends(require(P.DOCUMENTS_MANAGE)),
):
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")

    if generation_running(customer):
        raise HTTPException(status_code=400, detail="Document generation already in progress")

    # Each document waits only for its own details: the ones that can be made
    # are, the rest are listed in the answer. 422 (with a structured report for
    # the popup) only when none can. A signed customer gets the whole set or
    # nothing, so for them any missing detail stops the run.
    if needs_signed_generation(customer):
        missing = validate_customer_for_generation(customer, allow_later=True)
    else:
        missing = generation_blocked(customer)
    if missing:
        raise HTTPException(
            status_code=422,
            detail={
                "message": "Some required fields are missing. Fill them in before generating documents.",
                **missing,
                # Inverter serial / installation date: shown as optional, never required.
                "optional_fields": optional_fields_report(customer),
            },
        )

    # Checked and set in one step: a second click (or a second person) at the
    # same moment gets "already in progress" instead of a second generation.
    if not await claim_generation(db, parse_object_id(customer_id)):
        raise HTTPException(status_code=400, detail="Document generation already in progress")

    background_tasks.add_task(_generate_task, customer_id, customer)
    await activity.record("documents_generated", user, customer=customer)

    held = documents_on_hold(customer)
    return {"success": True, "message": "Document generation started",
            "data": {"held": held_summary(held), "held_message": held_message(held) if held else None}}


async def _generate_task(customer_id: str, customer: dict):
    # A customer who signed gets documents with their signature and Aadhaar, or
    # the run fails / says why (services/signed_docs.py).
    from ..services.signed_docs import make_documents
    from ..core.database import get_db
    await make_documents(get_db(), customer)


# docs_changed compares every detail the documents print, so those are read too.
_STATUS_FIELDS = {f: 1 for f in ("doc_status", "doc_started_at", "r2_prefix", "signing_status", "signing_problem",
                                 "docs_held", "docs_values", "INSTALLATION_TYPE", "uploads", "signed_by", "office_signing", "office_aadhaar",
                                 "agreement_signature", *sorted(set().union(*required_fields_by_document().values())))}


@router.get("/status/{customer_id}")
async def get_doc_status(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)}, _STATUS_FIELDS)
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    return {"success": True, "data": {
        "doc_status": effective_doc_status(customer),
        "r2_prefix": customer.get("r2_prefix"),
        "signing_status": effective_signing_status(customer),
        "signing_problem": signing_problem(customer),
        "docs_held": customer.get("docs_held") or [],
        "docs_changed": docs_changed(customer),
        "signed_by": customer.get("signed_by"),
    }}


@router.get("/list/{customer_id}")
async def list_documents(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)}, {"r2_prefix": 1, "CONSUMER_NAME": 1})
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")

    objects = await asyncio.to_thread(storage.list_objects, customer["r2_prefix"])
    files = list_customer_documents(customer["r2_prefix"], objects, customer.get("CONSUMER_NAME"))
    return {"success": True, "data": files}


@router.get("/download/{customer_id}/np-first-page")
async def download_np_first_page(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)})
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")

    objects = await asyncio.to_thread(storage.list_objects, customer["r2_prefix"])
    target = next((o for o in objects if o["name"].endswith(_NP_FIRST_PAGE_SUFFIX)), None)
    if not target:
        raise HTTPException(status_code=404, detail="NP Agreement first page not found")

    data = await asyncio.to_thread(storage.download_bytes, target["key"])
    return StreamingResponse(
        io.BytesIO(data),
        media_type="application/pdf",
        headers={"Content-Disposition": f'inline; filename="{target["name"]}"'}
    )


@router.get("/download/{customer_id}/np-first-page/link")
async def np_first_page_link(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    """A short-lived direct R2 link to the NP first page (opened in a new tab
    for printing), so the PDF doesn't pass through this server."""
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)}, {"r2_prefix": 1})
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")

    objects = await asyncio.to_thread(storage.list_objects, customer["r2_prefix"])
    target = next((o for o in objects if o["name"].endswith(_NP_FIRST_PAGE_SUFFIX)), None)
    if not target:
        raise HTTPException(status_code=404, detail="NP Agreement first page not found")

    url = storage.presigned_url(target["key"], DOWNLOAD_LINK_SECONDS,
                                filename=target["name"], content_type="application/pdf")
    return {"success": True, "data": {"url": url}}


def require_signed(customer: dict) -> None:
    """Only signed documents leave the app: 409 until the stored files carry the
    customer's signature and Aadhaar photos (services/signed_docs.py). Once
    unzipped, an unsigned copy looks just like the signed one."""
    if generation_running(customer):
        raise HTTPException(status_code=409, detail="The documents are being made. Try again in a minute.")
    if effective_signing_status(customer) != "signed":
        why = signing_problem(customer)
        raise HTTPException(status_code=409, detail=(
            f"Not signed yet: {why}" if why else
            "Not signed yet. Send the signing link, or add the signature and Aadhaar photos in Documents."))


_SIGNED_FIELDS = {f: 1 for f in ("r2_prefix", "signing_status", "signing_problem", "doc_status", "doc_started_at")}


async def _np_agreement_parts(customer_id: str) -> tuple[dict, dict | None]:
    """The generated NP Agreement (pages 2+) and its generated first page
    (None for documents made before the first page existed). Never the
    stamped upload: this is the copy printed onto stamp paper."""
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)}, _SIGNED_FIELDS)
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")
    require_signed(customer)
    prefix = customer["r2_prefix"]
    objects = [o for o in await asyncio.to_thread(storage.list_objects, prefix)
               if not o["key"].startswith(prefix + _UPLOAD_PREFIX)]
    agreement = next((o for o in objects if o["name"].endswith(_NP_AGREEMENT_SUFFIX)), None)
    if not agreement:
        raise HTTPException(status_code=404, detail="NP Agreement not found")
    first = next((o for o in objects if o["name"].endswith(_NP_FIRST_PAGE_SUFFIX)), None)
    return agreement, first


@router.get("/download/{customer_id}/np-agreement/links")
async def np_agreement_links(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    """The whole NP Agreement (signed customers only) for printing, as direct R2
    links: the browser puts the first page in front of the rest and opens it,
    so the PDF doesn't pass through this server."""
    agreement, first = await _np_agreement_parts(customer_id)
    return {"success": True, "data": {
        "name": agreement["name"],
        "url": storage.presigned_url(agreement["key"], DOWNLOAD_LINK_SECONDS),
        "first_page_url": storage.presigned_url(first["key"], DOWNLOAD_LINK_SECONDS) if first else None,
    }}


# Server-joined copy: the fallback if the direct R2 route fails.
@router.get("/download/{customer_id}/np-agreement")
async def download_np_agreement(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    agreement, first = await _np_agreement_parts(customer_id)
    data = await asyncio.to_thread(storage.download_bytes, agreement["key"])
    if first:
        front = await asyncio.to_thread(storage.download_bytes, first["key"])
        data = await run_pdf(merge_pdf_front, front, data)
    return StreamingResponse(
        io.BytesIO(data),
        media_type="application/pdf",
        headers={"Content-Disposition": f'inline; filename="{agreement["name"]}"'}
    )


@router.get("/download/{customer_id}/links")
async def download_links(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    """
    The customer's document bundle as short-lived direct R2 links. The browser
    downloads them (free from R2), puts the stamped first page in front of the
    NP Agreement where `stamp_url` is given, and zips them itself — the same
    files `/zip` builds here, without the bytes passing through this server.
    """
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)}, _LINKS_FIELDS)
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")

    require_signed(customer)
    files = await bundle_links(customer["r2_prefix"], customer.get("CONSUMER_NAME"))
    if not files:
        raise HTTPException(status_code=404, detail="No documents found")
    # The quotation (bank loans) is drawn in the browser from these values and
    # added to the zip; {missing} when the customer lacks what it needs.
    return {"success": True, "data": {"files": files,
                                      "signed": True,
                                      "datasheet": datasheet_links(customer),
                                      "quotation": customer_quotation(customer)}}


_LINKS_FIELDS = {**_SIGNED_FIELDS, **{f: 1 for f in CUSTOMER_QUOTATION_FIELDS}}


@router.get("/quotation/{customer_id}")
async def get_quotation(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    """The customer's quotation on its own (bank loans): needs no signature, so
    it can be downloaded before signing. Drawn in the browser from these values."""
    customer = await get_db().customers.find_one({"_id": parse_object_id(customer_id)}, _LINKS_FIELDS)
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    return {"success": True, "data": customer_quotation(customer)}


def datasheet_links(customer: dict) -> dict:
    """The inverter + panel datasheet for the browser to join (inverter first):
    {name, urls} from R2, or {missing} saying why there is none
    (services/datasheets.py: both sheets or nothing)."""
    picked = datasheets.pick(customer)
    if "missing" in picked:
        return {"missing": picked["missing"]}
    return {"name": picked["name"],
            "urls": [storage.presigned_url(k, DOWNLOAD_LINK_SECONDS) for k in picked["keys"]]}


def _join_pdfs(parts: list[bytes]) -> bytes:
    out = fitz.open()
    try:
        for data in parts:
            with fitz.open(stream=data, filetype="pdf") as src:
                out.insert_pdf(src)
        return out.tobytes(garbage=4, deflate=True)
    finally:
        out.close()


async def datasheet_file(customer: dict) -> tuple[str, bytes] | None:
    """The joined datasheet for the server-built zip; None when there is none
    or R2 can't give it (the rest of the bundle still goes out)."""
    picked = datasheets.pick(customer)
    if "missing" in picked:
        return None
    try:
        parts = await asyncio.gather(*(asyncio.to_thread(storage.download_bytes, k) for k in picked["keys"]))
        return picked["name"], await run_pdf(_join_pdfs, list(parts))
    except Exception as e:
        print(f"datasheet left out of the zip: {e}")
        return None


# Server-built zip. The app now downloads through /links; this stays as the
# fallback (and for pages opened before the switch).
@router.get("/download/{customer_id}/zip")
async def download_zip(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)})
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")

    require_signed(customer)
    bundle = await build_customer_bundle(customer["r2_prefix"], customer.get("CONSUMER_NAME"))
    if not bundle:
        raise HTTPException(status_code=404, detail="No documents found")
    sheet = await datasheet_file(customer)
    if sheet:
        bundle.append(sheet)
    bundle.sort(key=lambda item: item[0])   # the number in front leads (ZIP_ORDER)

    # PDFs are already compressed, so zip with ZIP_STORED (no wasted DEFLATE CPU)
    # and build it off the event loop so the sync zip work never blocks others.
    buf = await asyncio.to_thread(zip_bundle, bundle)

    safe_name = customer.get("CONSUMER_NAME", "documents").replace(" ", "_")
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f"attachment; filename={safe_name}_documents.zip"}
    )
