"""Customer-form option lists. Everyone who fills the customer form or works
the installations page can read them; only admins can change them here. (The
open lists — dealer, district, city, bank — also grow when a customer is saved
with a new value: services/catalog_rules.py.)"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pymongo.errors import DuplicateKeyError

from ..services import activity
from ..services.workers import forget_workers
from ..core.database import get_db
from ..core.permissions import P, has_perm, parse_object_id, require
from ..models.catalog import (
    CATALOG_TYPES,
    CatalogItemCreate,
    CatalogItemUpdate,
    item_to_out,
    normalize_phone,
    normalize_value,
    normalize_warranty,
    sort_key,
    value_key,
)

router = APIRouter(prefix="/catalog", tags=["catalog"])

_FULL_READERS = (
    P.CUSTOMERS_CREATE,
    P.CUSTOMERS_UPDATE,
    P.INSTALLATIONS_READ,
    P.CATALOG_MANAGE,
)
_READERS = (*_FULL_READERS, P.QUOTATIONS_MANAGE)

# What the Quotations form needs. Someone who can only make quotations (e.g.
# a dealer) gets just these lists: not the dealers, their phones, or banks.
QUOTATION_TYPES = ("inverter_make", "inverter_capacity", "panel_company", "panel_watt")


def _bad(e: ValueError):
    return HTTPException(status_code=400, detail=str(e))


async def _parent_value(db, type_: str, raw) -> str | None:
    """A city's district, spelled as in the district list (None = no district)."""
    parent_type = CATALOG_TYPES[type_].get("parent")
    if not parent_type or not str(raw or "").strip():
        return None
    value = normalize_value(parent_type, raw)
    existing = await db.catalog_items.find_one({"type": parent_type, "key": value_key(value)})
    return existing["value"] if existing else value


@router.get("")
async def list_catalog(user=Depends(require(*_READERS, any_of=True))):
    """All option lists, including inactive items (flagged `active: false`) so
    the UI can still show a deactivated value that an old customer carries.
    Quotation-only users get just the equipment lists (`QUOTATION_TYPES`)."""
    db = get_db()
    full = any(has_perm(user, p) for p in _FULL_READERS)
    shown = CATALOG_TYPES if full else {k: CATALOG_TYPES[k] for k in QUOTATION_TYPES}
    items: dict[str, list] = {t: [] for t in shown}
    async for doc in db.catalog_items.find({} if full else {"type": {"$in": list(QUOTATION_TYPES)}}):
        if doc.get("type") in items:
            items[doc["type"]].append(item_to_out(doc))
    for t, rows in items.items():
        rows.sort(key=lambda r: sort_key(t, r["value"]))
    types = [
        {
            "key": k, "label": v["label"], "format": v["format"], "has_warranty": v["warranty"],
            "parent": v.get("parent"), "has_phone": bool(v.get("phone")),
        }
        for k, v in shown.items()
    ]
    return {"success": True, "data": {"types": types, "items": items}}


@router.post("")
async def add_catalog_item(body: CatalogItemCreate, user=Depends(require(P.CATALOG_MANAGE))):
    db = get_db()
    try:
        value = normalize_value(body.type, body.value)
        warranty = normalize_warranty(body.warranty) if CATALOG_TYPES[body.type]["warranty"] else None
        parent = await _parent_value(db, body.type, body.parent)
        phone = normalize_phone(body.phone) if CATALOG_TYPES[body.type].get("phone") else None
    except ValueError as e:
        raise _bad(e)

    label = CATALOG_TYPES[body.type]["label"].lower()
    existing = await db.catalog_items.find_one({"type": body.type, "key": value_key(value)})
    if existing:
        if existing.get("active", True):
            raise HTTPException(status_code=409, detail=f"“{existing['value']}” is already in {label}")
        raise HTTPException(
            status_code=409,
            detail=f"“{existing['value']}” is already in {label} but hidden — switch it back on in the list",
        )

    now = datetime.now(timezone.utc).isoformat()
    doc = {
        "type": body.type,
        "value": value,
        "key": value_key(value),
        "active": True,
        "created_by": str(user["_id"]),
        "created_at": now,
        "updated_at": now,
    }
    if warranty:
        doc["warranty"] = warranty
    if parent:
        doc["parent"] = parent
    if phone:
        doc["phone"] = phone
    try:
        res = await db.catalog_items.insert_one(doc)
    except DuplicateKeyError:  # lost a race with an identical add
        raise HTTPException(status_code=409, detail=f"“{value}” is already in {label}")
    doc["_id"] = res.inserted_id
    forget_workers()  # a new worker is offered for "Done by" at once
    await activity.record("catalog_added", user, detail={"type": body.type, "value": value,
                                                         "warranty": warranty, "parent": parent, "phone": phone})
    return {"success": True, "data": item_to_out(doc), "message": f"Added {value}"}


@router.put("/{item_id}")
async def update_catalog_item(
    item_id: str,
    body: CatalogItemUpdate,
    user=Depends(require(P.CATALOG_MANAGE)),
):
    """Change an item's warranty, district or phone, or switch it on/off. Values can't be renamed:
    customers store the text itself, so a rename would orphan their value."""
    db = get_db()
    oid = parse_object_id(item_id)
    doc = await db.catalog_items.find_one({"_id": oid})
    if not doc:
        raise HTTPException(status_code=404, detail="Not found")

    update: dict = {}
    if body.warranty is not None:
        if not CATALOG_TYPES.get(doc["type"], {}).get("warranty"):
            raise HTTPException(status_code=400, detail="This list has no warranty")
        try:
            update["warranty"] = normalize_warranty(body.warranty)
        except ValueError as e:
            raise _bad(e)
    if body.active is not None:
        update["active"] = body.active
    if body.parent is not None:
        if not CATALOG_TYPES.get(doc["type"], {}).get("parent"):
            raise HTTPException(status_code=400, detail="This list has no district")
        try:
            update["parent"] = await _parent_value(db, doc["type"], body.parent)
        except ValueError as e:
            raise _bad(e)

    if body.phone is not None:
        if not CATALOG_TYPES.get(doc["type"], {}).get("phone"):
            raise HTTPException(status_code=400, detail="This list has no phone number")
        try:
            update["phone"] = normalize_phone(body.phone)
        except ValueError as e:
            raise _bad(e)

    if update:
        changes = activity.field_changes(doc, update)
        update["updated_at"] = datetime.now(timezone.utc).isoformat()
        await db.catalog_items.update_one({"_id": oid}, {"$set": update})
        forget_workers()  # a hidden / shown worker leaves / joins "Done by" at once
        if changes:
            await activity.record("catalog_changed", user, detail={"type": doc["type"], "value": doc["value"],
                                                                   "changes": changes})
        doc.update(update)
    return {"success": True, "data": item_to_out(doc)}
