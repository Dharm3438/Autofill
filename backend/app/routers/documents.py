import io
import asyncio
from fastapi import APIRouter, HTTPException, Depends, BackgroundTasks
from fastapi.responses import StreamingResponse
from ..core.database import get_db
from ..core.permissions import P, require, parse_object_id
from ..services import activity, storage
from bson import ObjectId
from ..services.doc_status import claim_generation, effective_doc_status, generation_running

from ..services.doc_generation import (
    DOWNLOAD_LINK_SECONDS,
    bundle_links,
    build_customer_bundle,
    zip_bundle,
    list_customer_documents,
    validate_customer_for_generation,
    NP_FIRST_PAGE_SUFFIX as _NP_FIRST_PAGE_SUFFIX,
)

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

    # Safety gate: never generate documents while required template fields are
    # blank, or the output would contain leftover ${...}$ markers / empty values.
    # 422 carries a structured report so the UI can list exactly what's missing.
    missing = validate_customer_for_generation(customer)
    if missing:
        raise HTTPException(
            status_code=422,
            detail={
                "message": "Some required fields are missing. Fill them in before generating documents.",
                **missing,
            },
        )

    # Checked and set in one step: a second click (or a second person) at the
    # same moment gets "already in progress" instead of a second generation.
    if not await claim_generation(db, parse_object_id(customer_id)):
        raise HTTPException(status_code=400, detail="Document generation already in progress")

    background_tasks.add_task(_generate_task, customer_id, customer)
    await activity.record("documents_generated", user, customer=customer)

    return {"success": True, "message": "Document generation started"}


async def _generate_task(customer_id: str, customer: dict):
    from ..services.doc_generation import DOCS_VERSION, generate_for_customer, manifest_refresh
    from ..core.database import get_db
    db = get_db()
    try:
        prefix = await generate_for_customer(customer)
        await db.customers.update_one(
            {"_id": parse_object_id(customer_id)},
            {"$set": {"doc_status": "complete", "r2_prefix": prefix, "docs_version": DOCS_VERSION,
                      **await manifest_refresh(prefix, customer)}}
        )
        print(f"Docs complete for {customer_id}")
    except Exception as e:
        print(f"Doc generation failed for {customer_id}: {e}")
        await db.customers.update_one(
            {"_id": parse_object_id(customer_id)},
            {"$set": {"doc_status": "failed"}}
        )


@router.get("/status/{customer_id}")
async def get_doc_status(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    db = get_db()
    customer = await db.customers.find_one(
        {"_id": parse_object_id(customer_id)},
        {"doc_status": 1, "doc_started_at": 1, "r2_prefix": 1}
    )
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    return {"success": True, "data": {
        "doc_status": effective_doc_status(customer),
        "r2_prefix": customer.get("r2_prefix"),
    }}


@router.get("/list/{customer_id}")
async def list_documents(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)}, {"r2_prefix": 1})
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")

    objects = await asyncio.to_thread(storage.list_objects, customer["r2_prefix"])
    files = list_customer_documents(customer["r2_prefix"], objects)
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


@router.get("/download/{customer_id}/links")
async def download_links(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    """
    The customer's document bundle as short-lived direct R2 links. The browser
    downloads them (free from R2), puts the stamped first page in front of the
    NP Agreement where `stamp_url` is given, and zips them itself — the same
    files `/zip` builds here, without the bytes passing through this server.
    """
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)}, {"r2_prefix": 1})
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")

    files = await bundle_links(customer["r2_prefix"])
    if not files:
        raise HTTPException(status_code=404, detail="No documents found")
    return {"success": True, "data": {"files": files}}


# Server-built zip. The app now downloads through /links; this stays as the
# fallback (and for pages opened before the switch).
@router.get("/download/{customer_id}/zip")
async def download_zip(customer_id: str, _=Depends(require(P.DOCUMENTS_MANAGE))):
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)})
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")

    bundle = await build_customer_bundle(customer["r2_prefix"])
    if not bundle:
        raise HTTPException(status_code=404, detail="No documents found")

    # PDFs are already compressed, so zip with ZIP_STORED (no wasted DEFLATE CPU)
    # and build it off the event loop so the sync zip work never blocks others.
    buf = await asyncio.to_thread(zip_bundle, bundle)

    safe_name = customer.get("CONSUMER_NAME", "documents").replace(" ", "_")
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f"attachment; filename={safe_name}_docs.zip"}
    )
