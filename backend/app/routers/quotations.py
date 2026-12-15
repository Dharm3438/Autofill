"""Quotations page (every role — `quotations:manage`).

Keeps the history of quotations. The PDF is built in the browser from the
saved fields, so these answers are small JSON and no file goes through Render.

Everyone sees, edits and deletes only the quotations they made. An admin
(`quotations:all`) also sees everyone's, with who made each and a filter by
maker, but can't edit or delete someone else's.
"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query

from ..core.database import get_db
from ..core.permissions import P, has_perm, parse_object_id, require
from ..models.quotation import QuotationIn, quotation_doc, quotation_out
from ..services import activity
from ..services.fuzzy_search import page_exact_first, search_plan

router = APIRouter(prefix="/quotations", tags=["quotations"])

# The page shows 10 a page; a caller may ask for up to LIST_LIMIT.
PAGE_SIZE = 10
LIST_LIMIT = 50


def _page_args(page, limit) -> tuple[int, int]:
    """page / limit as given (a direct call passes ints; FastAPI checks the query)."""
    page = page if isinstance(page, int) and page >= 1 else 1
    limit = limit if isinstance(limit, int) and 1 <= limit <= LIST_LIMIT else PAGE_SIZE
    return page, limit


@router.get("")
async def list_quotations(
    search: str = Query("", max_length=100),
    created_by: str = Query("", max_length=40),
    user=Depends(require(P.QUOTATIONS_MANAGE)),
    page: int = Query(1, ge=1),
    limit: int = Query(PAGE_SIZE, ge=1, le=LIST_LIMIT),
):
    """The latest quotations, newest first, one page at a time (`total` = how many
    match); `search` matches name (fuzzy) or mobile. Your own only, unless you may
    see all (`created_by` then narrows to one maker)."""
    page, limit = _page_args(page, limit)
    me = str(user["_id"])
    query: dict = {}
    if not has_perm(user, P.QUOTATIONS_ALL):
        query["created_by"] = me
    elif created_by:
        query["created_by"] = created_by
    plan = await search_plan(
        db_quotations(), search, scope=dict(query),
        fields=("customer_name", "mobile"), name_field="customer_name",
    )
    query.update(plan.filter)
    total = await db_quotations().count_documents(query)
    # Newest first; a search lists exact matches first, then similar spellings (marked).
    rows = []
    for doc in await page_exact_first(db_quotations(), query, plan, [("created_at", -1), ("_id", -1)],
                                      (page - 1) * limit, limit):
        similar = doc.pop("_similar")
        rows.append({**quotation_out(doc, me), **({"similar": True} if similar else {})})
    return {"success": True, "data": rows, "total": total, "page": page, "limit": limit, "message": ""}


@router.get("/makers")
async def list_makers(_=Depends(require(P.QUOTATIONS_ALL))):
    """Everyone who has made a quotation, for the admin's "Made by" filter."""
    pipeline = [
        {"$sort": {"created_at": -1}},
        {"$group": {"_id": "$created_by", "name": {"$first": "$created_by_name"}, "count": {"$sum": 1}}},
        {"$sort": {"name": 1}},
    ]
    rows = [{"id": r["_id"], "name": r.get("name") or "Unknown", "count": r["count"]}
            async for r in db_quotations().aggregate(pipeline) if r.get("_id")]
    return {"success": True, "data": rows, "message": ""}


@router.post("")
async def create_quotation(body: QuotationIn, user=Depends(require(P.QUOTATIONS_MANAGE))):
    now = datetime.now(timezone.utc)
    doc = {
        **quotation_doc(body),
        "created_by": str(user["_id"]),
        "created_by_name": user.get("name") or user.get("username") or user.get("email"),
        "created_at": now,
        "updated_at": now,
    }
    result = await db_quotations().insert_one(doc)
    doc["_id"] = result.inserted_id
    await activity.record("quotation_created", user, detail=_quote_detail(doc))
    return {"success": True, "data": quotation_out(doc, str(user["_id"])), "message": "Quotation saved"}


async def _own(quotation_id: str, user: dict) -> dict:
    """The quotation, if this user made it. Someone else's: 404, or 403 for
    an admin who can see it but not change it."""
    doc = await db_quotations().find_one({"_id": parse_object_id(quotation_id)})
    if doc and doc.get("created_by") == str(user["_id"]):
        return doc
    if doc and has_perm(user, P.QUOTATIONS_ALL):
        raise HTTPException(status_code=403, detail="Only the person who made this quotation can change or delete it")
    raise HTTPException(status_code=404, detail="Quotation not found")


@router.put("/{quotation_id}")
async def update_quotation(quotation_id: str, body: QuotationIn, user=Depends(require(P.QUOTATIONS_MANAGE))):
    doc = await _own(quotation_id, user)
    changes = {**quotation_doc(body), "updated_at": datetime.now(timezone.utc)}
    await db_quotations().update_one({"_id": doc["_id"]}, {"$set": changes})
    await activity.record("quotation_updated", user, detail={
        **_quote_detail({**doc, **changes}),
        "changes": activity.field_changes(doc, changes, skip=("updated_at",)),
    })
    return {"success": True, "data": quotation_out({**doc, **changes}, str(user["_id"])), "message": "Quotation saved"}


@router.delete("/{quotation_id}")
async def delete_quotation(quotation_id: str, user=Depends(require(P.QUOTATIONS_MANAGE))):
    doc = await _own(quotation_id, user)
    await db_quotations().delete_one({"_id": doc["_id"]})
    await activity.record("quotation_deleted", user, detail=_quote_detail(doc))
    return {"success": True, "data": None, "message": "Quotation deleted"}


def _quote_detail(doc: dict) -> dict:
    return {"name": doc.get("customer_name"), "kw": doc.get("system_kw"), "total": doc.get("total_pay")}


def db_quotations():
    return get_db().quotations
