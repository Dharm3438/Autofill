"""Customer-form option lists. Everyone who fills the customer form or works
the installations page can read them; only admins add, change, rename or
delete them here. Customers store an option's text, so a rename also renames
it on every customer, and a delete is refused while anything uses the option
(services/catalog_usage.py)."""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pymongo.errors import DuplicateKeyError

from ..services import activity, catalog_usage
from ..services.workers import forget_workers
from ..core.database import get_db
from ..core.permissions import P, has_perm, is_dealer_scoped, parse_object_id, require
from ..models.catalog import (
    CATALOG_TYPES,
    WORKER_TASKS,
    CatalogItemCreate,
    CatalogItemUpdate,
    item_to_out,
    normalize_phone,
    normalize_tasks,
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


async def _item_or_404(db, item_id: str) -> dict:
    doc = await db.catalog_items.find_one({"_id": parse_object_id(item_id)})
    if not doc:
        raise HTTPException(status_code=404, detail="Not found")
    return doc


@router.get("")
async def list_catalog(user=Depends(require(*_READERS, any_of=True))):
    """All option lists, including inactive items (flagged `active: false`) so
    the UI can still show a deactivated value that an old customer carries.
    Quotation-only users get just the equipment lists (`QUOTATION_TYPES`)."""
    db = get_db()
    full = any(has_perm(user, p) for p in _FULL_READERS)
    shown = CATALOG_TYPES if full else {k: CATALOG_TYPES[k] for k in QUOTATION_TYPES}
    items: dict[str, list] = {t: [] for t in shown}
    # A dealer account (customer form + view-only pages) gets no workers, no
    # other dealers and no phone numbers: only their own dealer's name.
    dealer_only = is_dealer_scoped(user)
    if dealer_only:
        shown = {k: v for k, v in shown.items() if k != "worker"}
        items.pop("worker", None)
    own_dealer = (user.get("dealer_name") or "").strip().lower()
    async for doc in db.catalog_items.find({} if full else {"type": {"$in": list(QUOTATION_TYPES)}}):
        if doc.get("type") not in items:
            continue
        out = item_to_out(doc)
        if dealer_only:
            if doc["type"] == "dealer" and doc.get("value", "").strip().lower() != own_dealer:
                continue
            out.pop("phone", None)
        items[doc["type"]].append(out)
    for t, rows in items.items():
        rows.sort(key=lambda r: sort_key(t, r["value"]))
    types = [
        {
            "key": k, "label": v["label"], "format": v["format"], "has_warranty": v["warranty"],
            "parent": v.get("parent"), "has_phone": bool(v.get("phone")),
            "renamable": k in catalog_usage.RENAME_FIELDS,
            **({"tasks": [{"key": t, "label": d["label"]} for t, d in WORKER_TASKS.items()]}
               if v.get("tasks") else {}),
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
        tasks = normalize_tasks(body.tasks) if CATALOG_TYPES[body.type].get("tasks") else None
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
    if tasks:
        doc["tasks"] = tasks
    try:
        res = await db.catalog_items.insert_one(doc)
    except DuplicateKeyError:  # lost a race with an identical add
        raise HTTPException(status_code=409, detail=f"“{value}” is already in {label}")
    doc["_id"] = res.inserted_id
    forget_workers()  # a new worker is offered for "Done by" at once
    await activity.record("catalog_added", user, detail={"type": body.type, "value": value,
                                                         "warranty": warranty, "parent": parent, "phone": phone,
                                                         **({"tasks": tasks} if tasks else {})})
    return {"success": True, "data": item_to_out(doc), "message": f"Added {value}"}


@router.get("/{item_id}/usage")
async def catalog_item_usage(item_id: str, user=Depends(require(P.CATALOG_MANAGE))):
    """What depends on an option, shown in the rename / delete / warranty popups."""
    db = get_db()
    doc = await _item_or_404(db, item_id)
    return {"success": True, "data": await catalog_usage.usage(db, doc)}


@router.put("/{item_id}")
async def update_catalog_item(
    item_id: str,
    body: CatalogItemUpdate,
    user=Depends(require(P.CATALOG_MANAGE)),
):
    """Rename an item (and every customer using it), change its warranty (and
    every customer's guarantee from it), district or phone, or switch it on/off."""
    db = get_db()
    doc = await _item_or_404(db, item_id)
    oid = doc["_id"]
    now = datetime.now(timezone.utc).isoformat()
    type_ = doc["type"]

    update: dict = {}
    new_value = None
    if body.value is not None:
        if type_ not in catalog_usage.RENAME_FIELDS:
            raise HTTPException(status_code=400, detail=catalog_usage.NO_RENAME.get(type_, "This list can’t be renamed"))
        try:
            new_value = normalize_value(type_, body.value)
        except ValueError as e:
            raise _bad(e)
        if new_value == doc["value"]:
            new_value = None
        else:
            clash = await db.catalog_items.find_one(
                {"type": type_, "key": value_key(new_value), "_id": {"$ne": oid}})
            if clash:
                label = CATALOG_TYPES[type_]["label"].lower()
                raise HTTPException(
                    status_code=409,
                    detail=f"“{clash['value']}” is already in {label} — hide “{doc['value']}” instead",
                )
    if body.warranty is not None:
        if not CATALOG_TYPES.get(type_, {}).get("warranty"):
            raise HTTPException(status_code=400, detail="This list has no warranty")
        try:
            update["warranty"] = normalize_warranty(body.warranty)
        except ValueError as e:
            raise _bad(e)
    if body.active is not None:
        update["active"] = body.active
    if body.parent is not None:
        if not CATALOG_TYPES.get(type_, {}).get("parent"):
            raise HTTPException(status_code=400, detail="This list has no district")
        try:
            update["parent"] = await _parent_value(db, type_, body.parent)
        except ValueError as e:
            raise _bad(e)

    if body.phone is not None:
        if not CATALOG_TYPES.get(type_, {}).get("phone"):
            raise HTTPException(status_code=400, detail="This list has no phone number")
        try:
            update["phone"] = normalize_phone(body.phone)
        except ValueError as e:
            raise _bad(e)

    if body.tasks is not None:
        if not CATALOG_TYPES.get(type_, {}).get("tasks"):
            raise HTTPException(status_code=400, detail="This list has no tasks")
        try:
            update["tasks"] = normalize_tasks(body.tasks)
        except ValueError as e:
            raise _bad(e)

    changes = activity.field_changes(doc, update) if update else {}
    renamed_ids = None
    old_value = doc["value"]
    if new_value is not None:
        # The filter holds the value as read: a rename that raced another one
        # (or a delete) changes nothing instead of overwriting it.
        try:
            res = await db.catalog_items.update_one(
                {"_id": oid, "value": old_value},
                {"$set": {**update, "value": new_value, "key": value_key(new_value), "updated_at": now}},
            )
        except DuplicateKeyError:
            raise HTTPException(status_code=409, detail=f"“{new_value}” is already in the list")
        if not getattr(res, "matched_count", 1):
            raise HTTPException(status_code=409,
                                detail="Someone changed this option just now — reopen the list and try again")
        renamed_ids = await catalog_usage.rename_customers(db, doc, new_value, now)
        doc.update(update, value=new_value, key=value_key(new_value))
    elif update:
        update["updated_at"] = now
        await db.catalog_items.update_one({"_id": oid}, {"$set": update})
        doc.update(update)

    guarantees = 0
    if "warranty" in changes:
        guarantees = await catalog_usage.update_guarantees(
            db, doc, catalog_usage.warranty_years(doc.get("warranty")))

    if renamed_ids is not None:
        await activity.record("catalog_renamed", user, detail={
            "type": type_, "from": old_value, "to": new_value,
            "customers": len(renamed_ids), "customer_ids": [str(i) for i in renamed_ids],
        })
    if changes:
        detail = {"type": type_, "value": doc["value"], "changes": changes}
        if "warranty" in changes:
            detail["customers"] = guarantees
        await activity.record("catalog_changed", user, detail=detail)
    if update or renamed_ids is not None:
        forget_workers()  # a hidden / shown worker leaves / joins "Done by" at once

    def _n(k):
        return f"{k} customer{'s' if k != 1 else ''}"
    parts = []
    if renamed_ids is not None:
        parts.append(f"Renamed to {new_value}" + (f" on {_n(len(renamed_ids))}" if renamed_ids else ""))
    if guarantees:
        parts.append(f"guarantee updated on {_n(guarantees)}")
    out = {"success": True, "data": item_to_out(doc)}
    if parts:
        out["message"] = "; ".join(parts)
    return out


@router.delete("/{item_id}")
async def delete_catalog_item(item_id: str, user=Depends(require(P.CATALOG_MANAGE))):
    """Delete an option for good — only while nothing uses it. In use: 409
    with the reason (hide it instead)."""
    db = get_db()
    doc = await _item_or_404(db, item_id)
    used = await catalog_usage.usage(db, doc)
    if not used["can_delete"]:
        raise HTTPException(status_code=409, detail=f"Can’t delete “{doc['value']}”: {used['delete_reason']}. Hide it instead.")
    res = await db.catalog_items.delete_one({"_id": doc["_id"]})
    if not getattr(res, "deleted_count", 1):
        raise HTTPException(status_code=404, detail="Not found")
    forget_workers()
    record = {k: v for k, v in doc.items() if k != "_id"}
    await activity.record("catalog_deleted", user, detail={"type": doc["type"], "value": doc["value"],
                                                           "record": record})
    return {"success": True, "data": {"id": item_id}, "message": f"Deleted {doc['value']}"}
