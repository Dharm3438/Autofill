import asyncio
import re

from fastapi import APIRouter, HTTPException, Depends, Query, Response, status
from pymongo.errors import DuplicateKeyError
from ..core.database import get_db
from ..core.permissions import P, require, customer_scope, is_dealer_scoped, user_permissions, parse_object_id
from ..services import activity, agreement, storage
from ..services.pdf_work import run_pdf
from ..services.fuzzy_search import search_plan
from ..services.serial_search import serial_matches
from ..models.customer import (
    NEW_FROM, CustomerCreate, CustomerUpdate, category_query, derived_fields, is_imported,
    missing_required_fields,
    EDIT_MAY_STAY_BLANK, DERIVED_INPUTS, field_label, same_value,
    portal_date_query, portal_query, customer_type,
)
from ..core.errors import Conflict, who_when
from ..services.doc_status import effective_doc_status
from ..services.office_docs import docs_changed
from ..services.signed_docs import effective_signing_status, signing_problem
from ..services.customer_sheet import build_customer_details_pdf, details_sheet_filename
from ..services.catalog_rules import Catalog, check_choices
from ..models.installation import default_installation_steps, hold_query
from ..models.portal_stage import customer_stage
from datetime import datetime, timezone

router = APIRouter(prefix="/customers", tags=["customers"])

# Never sent to the browser — the UI doesn't use them and they're sensitive
# (signing_token is a bearer credential for the customer's signing page).
_INTERNAL_FIELDS = ("signing_token", "signing_token_expiry", "signing_manifest", "r2_prefix",
                    # Portal import data (timeline, panel serials, loan, undo history):
                    # kept for the backend, not used by the UI, and large.
                    "portal", "loan", "import_history",
                    # Portal page: last checked by hand, subsidy not there yet (routers/subsidy_check.py).
                    "subsidy_not_yet",
                    # Site work (routers/site.py): the link's token and what workers sent.
                    "site", "site_location",
                    # Inverter photo link and photo (routers/inverter_photos.py).
                    "inverter_photo",
                    # What page 1 of the agreement was printed with (services/agreement.py).
                    "agreement_page", "np_stamp_page",
                    # What the documents were made with (services/office_docs.py).
                    "docs_values", "office_aadhaar", "office_signing", "doc_failed_at", "link_signed_at")
# Read in the list although never sent: the row's badges are worked out from them.
_BADGE_FIELDS = ("agreement_page", "np_stamp_page", "docs_values", "office_aadhaar", "office_signing",
                 "link_signed_at")
# Left out of the customer list query altogether: never sent (_INTERNAL_FIELDS)
# or not shown on the Customers page (steps and payments live on Installations).
# Atlas then sends only what the page uses, and nothing big sits in memory.
# The edit form needs only the customer's own fields, which stay in.
_LIST_EXCLUDED = {f: 0 for f in (*_INTERNAL_FIELDS, "installation_steps", "received_payments", "invoice")
                  if f not in _BADGE_FIELDS}
# Only for users who work on installations / payments.
_INSTALLATION_FIELDS = ("installation_steps",)
# Only for users who may see payments (admin).
_PAYMENT_FIELDS = ("received_payments", "payments_saved", "invoice")
# Only for users who work on documents.
_DOCUMENT_FIELDS = ("doc_status", "signing_status", "signing_problem", "signed_docs_at",
                    "signing_link_sent_at", "signing_link_sent_via",
                    "uploads", "AGREEMENT_SYSTEM_COST", "dcr", "docs_held", "agreement_signature", "signed_by")
# Customer data fields that only document users may write. Silently dropped for
# everyone else so a form sending "" for them can't blank or set the value.
_DOCUMENT_WRITE_FIELDS = ("AGREEMENT_SYSTEM_COST",)


def _strip_document_fields(data: dict, user: dict) -> dict:
    if P.DOCUMENTS_MANAGE not in user_permissions(user):
        for f in _DOCUMENT_WRITE_FIELDS:
            data.pop(f, None)
    return data


def customer_to_out(c: dict, user: dict) -> dict:
    """Shape a customer document for this user: drop whatever their role doesn't need."""
    perms = user_permissions(user)
    out = dict(c)
    out["id"] = str(out.pop("_id"))
    for f in _INTERNAL_FIELDS:
        out.pop(f, None)
    if P.INSTALLATIONS_READ not in perms:
        for f in _INSTALLATION_FIELDS:
            out.pop(f, None)
    if P.PAYMENTS_MANAGE not in perms:
        for f in _PAYMENT_FIELDS:
            out.pop(f, None)
    if P.DOCUMENTS_MANAGE not in perms:
        for f in _DOCUMENT_FIELDS:
            out.pop(f, None)
    else:
        # How many of the agreement's own details are blank (the row's agreement badge).
        out["agreement_missing"] = len(agreement.missing_fields(c))
        # A page 1 detail changed after it was printed: that stamp paper is out of date.
        out["agreement_reprint"] = bool(agreement.changed_since_print(c))
        # Details, signature or Aadhaar changed since the documents were made.
        out["docs_changed"] = docs_changed(c)
        if "doc_status" in out:
            out["doc_status"] = effective_doc_status(c)  # a generation cut off by a restart = failed
        if "signing_status" in out:
            # "signed" only once the documents carry the signature (services/signed_docs.py).
            out["signing_status"] = effective_signing_status(c)
            out["signing_problem"] = signing_problem(c)
    out.pop("doc_started_at", None)
    if P.RELEASE_ORDER_SEND not in perms:
        out.pop("release_order", None)
    # Everyone sees whether a customer is on hold; who / when / why only admins
    # (same as the installations answers).
    hold = out.pop("on_hold", None)
    out["on_hold"] = bool(hold)
    out["portal_found"] = bool(out.get("portal_found"))
    # Where the application stands on the portal (models/portal_stage.py); the
    # retired Inspection tick box is left out.
    out["portal_stage"] = customer_stage(c)
    out.pop("INSPECTION_DONE", None)
    if hold and P.CUSTOMERS_HOLD in perms:
        out["hold"] = {k: hold.get(k) for k in ("since", "by_name", "reason")}
    return out


def scoped(user: dict, query: dict) -> dict:
    """AND the caller's query with the user's visibility scope."""
    scope = customer_scope(user)
    if not scope:
        return query
    if not query:
        return scope
    return {"$and": [query, scope]}


# Customer list sort orders. Each ends in _id so paging is stable. Missing
# values (null) sort last when descending and first when ascending.
LIST_SORTS = {
    # Registered date (portal date, else application date, else the day added;
    # see models/customer.registered_date) — the default, same order as every page.
    "registered_desc": [("REGISTERED_DATE", -1), ("created_at", -1), ("_id", -1)],
    "registered_asc":  [("REGISTERED_DATE", 1), ("created_at", 1), ("_id", 1)],
    "newest":        [("created_at", -1), ("_id", -1)],
    "oldest":        [("created_at", 1), ("_id", 1)],
    "name":          [("CONSUMER_NAME", 1), ("_id", 1)],
    "app_date_desc": [("CONSUMER_APP_DATE", -1), ("_id", -1)],
    "app_date_asc":  [("CONSUMER_APP_DATE", 1), ("_id", 1)],
    "cost_desc":     [("SYSTEM_COST", -1), ("_id", -1)],
    "cost_asc":      [("SYSTEM_COST", 1), ("_id", 1)],
    "capacity_desc": [("SOLAR_CAPACITY", -1), ("_id", -1)],
    # The portal application date (SUBSIDY_APP_DATE, from the government portal list).
    # The pages' default. Customers without a portal date go last either way
    # (the ascending one reads them as a second part, `_sort_parts`).
    "portal_date_desc": [("SUBSIDY_APP_DATE", -1), ("REGISTERED_DATE", -1), ("_id", -1)],
    "portal_date_asc":  [("SUBSIDY_APP_DATE", 1), ("_id", 1)],
}
_HAS_PORTAL_DATE = {"SUBSIDY_APP_DATE": {"$nin": [None, ""]}}
_NO_PORTAL_DATE = {"SUBSIDY_APP_DATE": {"$in": [None, ""]}}


def _sort_parts(query: dict, sort: str) -> list:
    """[(filter, sort spec)] read one after the other. Oldest portal date first
    puts customers without one after the rest (a plain ascending sort would
    put them first)."""
    if sort == "portal_date_asc":
        return [({"$and": [query, _HAS_PORTAL_DATE]}, [("SUBSIDY_APP_DATE", 1), ("_id", 1)]),
                ({"$and": [query, _NO_PORTAL_DATE]}, [("REGISTERED_DATE", 1), ("_id", 1)])]
    return [(query, LIST_SORTS[sort])]


async def _page_parts(coll, parts: list, skip: int, limit: int, collation=None) -> list:
    """One page over several (filter, sort) parts read in turn, so each part
    keeps its own order. Each document comes back with its part's index as
    `_part`."""
    out = []
    for i, (q, spec) in enumerate(parts):
        if len(out) >= limit:
            break
        n = await coll.count_documents(q) if len(parts) > 1 and i < len(parts) - 1 else None
        if n is not None and skip >= n:
            skip -= n
            continue
        cur = coll.find(q, _LIST_EXCLUDED).sort(spec).skip(skip).limit(limit - len(out))
        if collation:
            cur = cur.collation(collation)
        out += [{**c, "_part": i} async for c in cur]
        skip = 0
    return out

# Names sort case-insensitively (English, case-insensitive collation).
_NAME_COLLATION = {"locale": "en", "strength": 2}


def _require_fields(data: dict, partial: bool = False, current: dict | None = None) -> None:
    # Imported customers may keep any required field blank; others only Aadhaar.
    may_stay_blank = None if current is not None and is_imported(current) else EDIT_MAY_STAY_BLANK
    missing = missing_required_fields(data, partial=partial, current=current, may_stay_blank=may_stay_blank)
    if missing:
        raise HTTPException(
            status_code=422,
            detail=f"Please fill the required fields: {', '.join(missing)}",
        )


@router.get("")
async def list_customers(
    search: str = Query(default=""),
    page: int = Query(default=1, ge=1),
    limit: int = Query(default=20, ge=1, le=100),
    sort: str = Query(default="portal_date_desc"),
    category: str = Query(default=""),   # new | old | on_hold (see hold_query)
    date_from: str = Query(default=""),  # portal application date range, YYYY-MM-DD
    date_to: str = Query(default=""),
    portal: str = "",                    # found | missing (PORTAL_QUERIES); a query param
    user=Depends(require(P.CUSTOMERS_READ_ALL, P.CUSTOMERS_READ_OWN, P.CUSTOMERS_READ_DEALER, any_of=True)),
):
    sort_spec = LIST_SORTS.get(sort)
    if sort_spec is None:
        raise HTTPException(status_code=400, detail=f"Unknown sort: {sort}")
    # Same rule as Installations: New / Old leave on-hold customers out, and
    # the On hold list is admin-only.
    if category == "on_hold" and P.CUSTOMERS_HOLD not in user_permissions(user):
        raise HTTPException(status_code=403, detail="You don't have access to this")
    db = get_db()
    try:
        # Different keys (customer_category / on_hold / SUBSIDY_APP_DATE / $and), so they merge.
        query = {
            **(category_query(category) if category != "on_hold" else {}),
            **hold_query(category),
            **portal_date_query(date_from, date_to),
            **portal_query(portal),
        }
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    # Inverter / panel serial numbers too, for users who work on documents.
    plan = await search_plan(db.customers, search, scope=customer_scope(user),
                             serials=P.DOCUMENTS_MANAGE in user_permissions(user))
    if plan.filter:
        query = {"$and": [query, plan.filter]} if query else plan.filter
    query = scoped(user, query)

    total = await db.customers.count_documents(query)
    # A search lists the exact matches first, then those found only by a
    # similar spelling (marked `similar`), each part in the chosen order.
    parts = _sort_parts(query, sort)
    if plan.exact:
        parts = ([({"$and": [q, plan.exact]}, spec) for q, spec in parts]
                 + [({"$and": [q, {"$nor": [plan.exact]}]}, spec) for q, spec in parts])
    docs = await _page_parts(db.customers, parts, (page - 1) * limit, limit,
                             _NAME_COLLATION if sort == "name" else None)
    exact_parts = len(parts) // 2 if plan.exact else len(parts)
    serials = await serial_matches(db.customers, [c["_id"] for c in docs], plan.serial_texts)
    customers = []
    for c in docs:
        similar = c.pop("_part") >= exact_parts
        out = customer_to_out(c, user)
        if similar:
            out["similar"] = True
        if hits := serials.get(c["_id"]):
            out["serial_matches"] = hits   # the serial the search found them by
        customers.append(out)

    return {"success": True, "data": customers, "total": total, "page": page, "limit": limit}


# Fields customers may not share: field -> how it's named in messages. The
# PER_TYPE ones are the person's own numbers: the same person may be a customer
# once as Residential and once as Commercial (blank = Residential), never twice
# in one type. Application numbers are never shared at all.
PER_TYPE_FIELDS = ("CONSUMER_NO", "CONSUMER_PHONE", "CONSUMER_AADHAR")
UNIQUE_FIELDS = {
    "CONSUMER_NO": "consumer number",
    "CONSUMER_PHONE": "phone number",
    "CONSUMER_AADHAR": "Aadhaar number",
    "CONSUMER_APP_NO": "application number",
    "SUBSIDY_APP_NO": "subsidy portal application number",
}
# The short names the form uses with /check-unique.
_UNIQUE_PARAMS = {
    "consumer_no": "CONSUMER_NO", "phone": "CONSUMER_PHONE", "aadhaar": "CONSUMER_AADHAR",
    "app_no": "CONSUMER_APP_NO", "subsidy_app_no": "SUBSIDY_APP_NO",
}


class DuplicateFields(HTTPException):
    """409 for values another customer already has. The body carries the
    sentence as `detail` (like every error) plus `fields`, so the form can mark
    each clashing field (see main.py)."""

    def __init__(self, fields: list[str], kind: str):
        def sentence(group, whose):
            names = [UNIQUE_FIELDS[f] for f in group]
            listed = names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]
            return f"This {listed} already {'belongs' if len(names) == 1 else 'belong'} to another {whose}"
        groups = (([f for f in fields if f in PER_TYPE_FIELDS], f"{kind} customer"),
                  ([f for f in fields if f not in PER_TYPE_FIELDS], "customer"))
        super().__init__(status_code=409, detail=". ".join(sentence(g, whose) for g, whose in groups if g))
        self.fields = fields


async def _duplicate_fields(db, data: dict, kind: str, exclude_id=None) -> list[str]:
    """Unique fields in `data` (non-blank values being saved) that another
    customer already has (PER_TYPE_FIELDS: another customer of type `kind`) —
    all of them, from ONE indexed query. Global on purpose (not scoped): a
    duplicate must be caught across all customers."""
    wanted = {f: data[f] for f in UNIQUE_FIELDS if data.get(f) is not None}
    if not wanted:
        return []
    query = {"$or": [{f: v} for f, v in wanted.items()]}
    if exclude_id is not None:
        query["_id"] = {"$ne": exclude_id}
    clashes = set()
    # At most a Residential and a Commercial customer per value, so only a few come back.
    async for other in db.customers.find(query, {"INSTALLATION_TYPE": 1, **{f: 1 for f in wanted}}):
        same_type = customer_type(other.get("INSTALLATION_TYPE")) == kind
        clashes |= {f for f, v in wanted.items()
                    if other.get(f) == v and (same_type or f not in PER_TYPE_FIELDS)}
    return [f for f in UNIQUE_FIELDS if f in clashes]


async def _check_unique(db, data: dict, current: dict | None = None) -> None:
    """Refuse (409) values another customer has. `current` = the stored record
    when editing: its type counts when the save doesn't change it, and a save
    that does change it has the person's stored numbers checked in the new type."""
    current = current or {}
    kind = customer_type({**current, **data}.get("INSTALLATION_TYPE"))
    if current and kind != customer_type(current.get("INSTALLATION_TYPE")):
        data = {**{f: current.get(f) for f in PER_TYPE_FIELDS}, **data}
    if fields := await _duplicate_fields(db, data, kind, current.get("_id")):
        raise DuplicateFields(fields, kind)


def _duplicate_key_error(err: DuplicateKeyError, kind) -> HTTPException:
    """Two saves at once: the unique index wins. Name the field it was about."""
    pattern = (getattr(err, "details", None) or {}).get("keyPattern") or {}
    field = next((f for f in pattern if f in UNIQUE_FIELDS), None)
    return DuplicateFields([field], customer_type(kind)) if field else HTTPException(status_code=409, detail="This customer already exists")


@router.get("/check-unique")
async def check_unique(
    field: str = Query(...),          # consumer_no | phone | aadhaar | app_no | subsidy_app_no
    value: str = Query(...),
    exclude_id: str = Query(default=None),
    installation_type: str = "",      # the form's Residential / Commercial
    _=Depends(require(P.CUSTOMERS_CREATE, P.CUSTOMERS_UPDATE, any_of=True)),
):
    """Is this value already used by another customer (consumer no, phone and
    Aadhaar: another one of this type)? Only a yes/no is returned, never whose
    record it is."""
    key = _UNIQUE_PARAMS.get(field)
    if key is None:
        raise HTTPException(status_code=400, detail=f"Unknown field: {field}")
    # Stored the way the customer model stores it.
    value = value.strip().upper() if key == "SUBSIDY_APP_NO" else re.sub(r"\s+", "", value)
    existing = await _duplicate_fields(
        get_db(), {key: value}, customer_type(installation_type), parse_object_id(exclude_id) if exclude_id else None)
    return {"success": True, "exists": bool(existing)}


# Offered in the Zone box even before any customer uses them.
DEFAULT_ZONES = ("U", "R1", "R2")


@router.get("/zones")
async def zone_suggestions(_=Depends(require(P.CUSTOMERS_CREATE, P.CUSTOMERS_UPDATE, any_of=True))):
    """Zones to suggest in the customer form: the usual ones plus every zone
    already saved on a customer (a newly typed zone is offered from then on).
    Global (not scoped): it is a list of short codes, not customer data."""
    used = [z for z in await get_db().customers.distinct("ZONE") if isinstance(z, str) and z.strip()]
    rest = sorted(set(used) - set(DEFAULT_ZONES), key=lambda z: (len(z), z))
    return {"success": True, "data": [*DEFAULT_ZONES, *rest]}


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_customer(body: CustomerCreate, user=Depends(require(P.CUSTOMERS_CREATE))):
    data = _strip_document_fields(body.to_store(), user)
    # A dealer's customers are always filed under their own dealer, so each one
    # they add shows on their pages (and never on another dealer's).
    if is_dealer_scoped(user) and user.get("dealer_name"):
        data["DEALER_NAME"] = user["dealer_name"]
    _require_fields(data)
    db = get_db()
    catalog = await Catalog.load(db)
    check_choices(catalog, data)
    await _check_unique(db, data)
    now = datetime.now(timezone.utc).isoformat()
    doc = {
        **data,
        **derived_fields({**data, "created_at": now}, catalog.warranty_years),
        "doc_status": "none",
        "signing_status": "none",
        "uploads": {"installation": False, "np_stamp": False, "dcr": False},
        "installation_steps": default_installation_steps(),
        "received_payments": [],
        "INSTALLATION_DATE": None,
        "customer_category": "new",
        "signing_token": None,
        "r2_prefix": None,
        "created_by": str(user["_id"]),
        "created_by_name": user.get("name"),
        "updated_by": str(user["_id"]),
        "created_at": now,
        "updated_at": now,
    }
    try:
        result = await db.customers.insert_one(doc)
    except DuplicateKeyError as e:
        raise _duplicate_key_error(e, data.get("INSTALLATION_TYPE"))
    doc["_id"] = result.inserted_id
    await activity.record("customer_created", user, customer=doc)
    return {"success": True, "data": customer_to_out(doc, user)}


@router.get("/{customer_id}")
async def get_customer(
    customer_id: str,
    user=Depends(require(P.CUSTOMERS_READ_ALL, P.CUSTOMERS_READ_OWN, P.CUSTOMERS_READ_DEALER, any_of=True)),
):
    db = get_db()
    c = await db.customers.find_one(scoped(user, {"_id": parse_object_id(customer_id)}))
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    return {"success": True, "data": customer_to_out(c, user)}


@router.get("/{customer_id}/details-sheet")
async def customer_details_sheet(
    customer_id: str,
    user=Depends(require(P.CUSTOMERS_READ_ALL, P.CUSTOMERS_READ_OWN, P.CUSTOMERS_READ_DEALER, any_of=True)),
):
    """The filled one-page Customer Details PDF, opened inline for printing.

    Anyone who can see the customer may print it: data entry staff print the
    customers they added (their scope), document staff and admins everyone.
    """
    db = get_db()
    c = await db.customers.find_one(scoped(user, {"_id": parse_object_id(customer_id)}))
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")

    pdf = await run_pdf(build_customer_details_pdf, c)
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'inline; filename="{details_sheet_filename(c)}"'},
    )


# How often a customer save re-reads and re-checks itself when the record
# changed between its read and its write.
SAVE_TRIES = 5


def _edit_conflicts(current: dict, sent: dict, base: dict) -> list[dict]:
    """Fields this save changes that someone else changed since the form
    opened (stored value ≠ `base`), unless they already hold the same new value."""
    out = []
    for field, mine in sent.items():
        if field not in base:
            continue
        theirs = current.get(field)
        if not same_value(theirs, base[field]) and not same_value(theirs, mine):
            out.append({"field": field, "label": field_label(field),
                        "was": base[field], "theirs": theirs, "yours": mine})
    return out


@router.put("/{customer_id}")
async def update_customer(customer_id: str, body: CustomerUpdate, user=Depends(require(P.CUSTOMERS_UPDATE))):
    # Only the fields the request sent; one sent blank (null) clears it.
    sent = _strip_document_fields(body.to_store(only_sent=True), user)
    base = body.base_values() if body.base is not None else None
    db = get_db()
    oid = parse_object_id(customer_id)
    for _ in range(SAVE_TRIES):
        # Scope check first: a customer outside this user's scope is a 404, and the
        # duplicate check below must not run (or leak) for records they can't see.
        current = await db.customers.find_one(scoped(user, {"_id": oid}))
        if not current:
            raise HTTPException(status_code=404, detail="Customer not found")
        if base is not None and not body.force:
            conflicts = _edit_conflicts(current, sent, base)
            if conflicts:
                who = who_when(current.get("customer_saved"))
                names = ", ".join(c["label"] for c in conflicts)
                raise Conflict(
                    f"Someone else changed {names}{' (' + who + ')' if who else ''} while you were editing.",
                    conflict="customer", changes=conflicts, customer=customer_to_out(current, user),
                )
        update_data = dict(sent)
        # An Aadhaar not known yet may stay blank; every other required field must
        # be filled (imported customers: any may stay blank). See missing_required_fields.
        _require_fields(update_data, partial=True, current=current)

        catalog = await Catalog.load(db)
        check_choices(catalog, update_data, current)

        await _check_unique(db, update_data, current)
        # CustomerUpdate only contains the customer data fields, so status/ownership
        # fields (doc_status, created_by, payments, …) can't be written through here.
        # Derived fields are recomputed from the merged record.
        update_data.update(derived_fields({**current, **update_data}, catalog.warranty_years))
        # Registered on or after 1 April 2026 → New (models/customer.NEW_FROM).
        if current.get("customer_category") == "old" and (update_data.get("REGISTERED_DATE") or "") >= NEW_FROM:
            update_data["customer_category"] = "new"
        update_data["updated_at"] = datetime.now(timezone.utc).isoformat()
        update_data["updated_by"] = str(user["_id"])
        # Who saved the customer's details last (named in a conflict message).
        update_data["customer_saved"] = {"at": update_data["updated_at"], "by": str(user["_id"]),
                                         "by_name": activity.user_label(user)}

        # Written only if the fields it sets and the ones its derived values come
        # from are still as read; otherwise read again (and re-check conflicts),
        # so a save landing in between is never overwritten.
        guard = {f: current.get(f) for f in {*sent, *DERIVED_INPUTS, "customer_category", "INSTALLATION_TYPE"}}
        if "INSTALLATION_TYPE" in sent:   # the stored numbers were checked in the new type
            guard.update({f: current.get(f) for f in PER_TYPE_FIELDS})
        try:
            result = await db.customers.update_one(scoped(user, {"_id": oid, **guard}), {"$set": update_data})
        except DuplicateKeyError as e:
            raise _duplicate_key_error(e, {**current, **update_data}.get("INSTALLATION_TYPE"))
        if result.matched_count:
            break
    else:
        raise HTTPException(status_code=409, detail="Others are saving this customer right now. Please try again.")

    c = await db.customers.find_one({"_id": oid})
    changes = activity.field_changes(current, update_data, skip=("updated_at", "updated_by", "customer_saved"))
    if changes:
        await activity.record("customer_updated", user, customer=c,
                              detail={"fields": sorted(changes), "changes": changes})
    return {"success": True, "data": customer_to_out(c, user)}


@router.delete("/{customer_id}", status_code=status.HTTP_200_OK)
async def delete_customer(customer_id: str, user=Depends(require(P.CUSTOMERS_DELETE))):
    db = get_db()
    oid = parse_object_id(customer_id)
    c = await db.customers.find_one({"_id": oid})
    result = await db.customers.delete_one({"_id": oid})
    if result.deleted_count == 0:
        raise HTTPException(status_code=404, detail="Customer not found")
    # The full record goes into the log, so a deleted customer can be looked up.
    await activity.record("customer_deleted", user, customer=c,
                          detail={"record": activity._plain({k: v for k, v in c.items() if k != "_id"})})
    await _delete_customer_files(customer_id, c)
    return {"success": True, "message": "Customer deleted"}


async def _delete_customer_files(customer_id: str, customer: dict) -> None:
    """Remove the customer's R2 folder (documents, uploads, signature, Aadhaar
    photos) so nothing is left behind in storage. Best effort: the customer is
    already deleted, so an R2 failure is logged, not reported — the leftover
    folder then shows up in `scripts/r2_orphans.py list`."""
    prefixes = {storage.customer_prefix(customer_id)}
    if customer.get("r2_prefix"):
        prefixes.add(customer["r2_prefix"])
    for prefix in prefixes:
        try:
            await asyncio.to_thread(storage.delete_prefix, prefix)
        except Exception as e:
            print(f"Customer {customer_id} deleted, but its R2 folder {prefix} was not: {e!r}")
