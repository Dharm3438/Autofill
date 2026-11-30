"""Quotations page (admin only — `quotations:manage`).

Keeps the history of quotations. The PDF is built in the browser from the
saved fields, so these answers are small JSON and no file goes through Render.
"""
import re
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query

from ..core.database import get_db
from ..core.permissions import P, parse_object_id, require
from ..models.quotation import QuotationIn, quotation_doc, quotation_out

router = APIRouter(prefix="/quotations", tags=["quotations"])

LIST_LIMIT = 50


@router.get("")
async def list_quotations(
    search: str = Query("", max_length=100),
    _=Depends(require(P.QUOTATIONS_MANAGE)),
):
    """The latest quotations, newest first; `search` matches name or mobile."""
    query: dict = {}
    text = search.strip()
    if text:
        pattern = {"$regex": re.escape(text), "$options": "i"}
        query = {"$or": [{"customer_name": pattern}, {"mobile": pattern}]}
    rows = []
    async for doc in db_quotations().find(query).sort("created_at", -1).limit(LIST_LIMIT):
        rows.append(quotation_out(doc))
    return {"success": True, "data": rows, "message": ""}


@router.post("")
async def create_quotation(body: QuotationIn, user=Depends(require(P.QUOTATIONS_MANAGE))):
    now = datetime.now(timezone.utc)
    doc = {
        **quotation_doc(body),
        "created_by": str(user["_id"]),
        "created_by_name": user.get("name") or user.get("email"),
        "created_at": now,
        "updated_at": now,
    }
    result = await db_quotations().insert_one(doc)
    doc["_id"] = result.inserted_id
    return {"success": True, "data": quotation_out(doc), "message": "Quotation saved"}


@router.put("/{quotation_id}")
async def update_quotation(quotation_id: str, body: QuotationIn, _=Depends(require(P.QUOTATIONS_MANAGE))):
    oid = parse_object_id(quotation_id)
    changes = {**quotation_doc(body), "updated_at": datetime.now(timezone.utc)}
    result = await db_quotations().update_one({"_id": oid}, {"$set": changes})
    if result.matched_count == 0:
        raise HTTPException(status_code=404, detail="Quotation not found")
    doc = await db_quotations().find_one({"_id": oid})
    return {"success": True, "data": quotation_out(doc), "message": "Quotation saved"}


@router.delete("/{quotation_id}")
async def delete_quotation(quotation_id: str, _=Depends(require(P.QUOTATIONS_MANAGE))):
    result = await db_quotations().delete_one({"_id": parse_object_id(quotation_id)})
    if result.deleted_count == 0:
        raise HTTPException(status_code=404, detail="Quotation not found")
    return {"success": True, "data": None, "message": "Quotation deleted"}


def db_quotations():
    return get_db().quotations
