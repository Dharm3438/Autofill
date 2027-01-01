import asyncio
from typing import Optional
import re
from fastapi import APIRouter, HTTPException, Depends, Query, status
from ..core.database import get_db
from ..core.permissions import P, require, has_perm, parse_object_id, customer_scope
from ..models.installation import (
    INSTALLATION_STEPS,
    STEP_KEYS,
    merge_steps,
    summarize_steps,
    hold_query,
    HoldUpdate,
    payment_info,
    customer_subsidy_info,
    PAYMENT_EXPRESSIONS,
    PAYMENT_STATUSES,
    RTS_STATUS_STEPS,
    compute_serials_update,
    InstallationStepUpdate,
    InstallationGroupUpdate,
    PaymentUpdate,
    ReceiptSent,
    SerialsUpdate,
)
from ..services.formatting import fmt_inr
from ..services.workers import worker_roster
from ..services import work_steps
from ..services.receipts import (
    attach_tally, bad_payment_date, is_tally, missing_dates, negative_payment, number_receipts, payments_changed,
    removed_payments,
)
from ..services.activity import user_label
from ..models.invoice import invoice_summary
from ..core.errors import Conflict, who_when
from pymongo import ReturnDocument
from bson import ObjectId
from datetime import datetime, timezone
from ..core.localtime import local_today
from ..services import activity
from ..services.fuzzy_search import search_plan
from ..services.serial_search import serial_matches
from ..models.customer import (
    EXPECTED_CUSTOMER_FIELDS, category_query, field_label, portal_date_query, portal_query,
)
from ..models.portal_stage import (
    OUR_STAGES, STAGE_KEYS, TO_SUBMIT, TO_SUBMIT_STAGES, customer_stage, stage_query,
)

router = APIRouter(prefix="/installations", tags=["installations"])


def _summarize(steps: list) -> dict:
    return summarize_steps(steps)


# Fields the overview rows need. Projecting down to these before sorting keeps
# the sort small even with thousands of customers.
_OVERVIEW_FIELDS = (
    "CONSUMER_NAME", "DEALER_NAME", "CONSUMER_NO", "CONSUMER_PHONE",
    "INSTALLATION_CITY", "DISCOM_REGISTERED_OFFICE", "INVERTER_MAKE", "INVERTER_CAPACITY",
    "PANEL_COMPANY", "PANEL_WATT", "NO_OF_PANEL",
    "installation_steps", "SYSTEM_COST", "received_payments", "SUBSIDY_APP_DATE",
    "CONSUMER_APP_DATE", "REGISTERED_DATE", "on_hold", "customer_category",
    "SOLAR_CAPACITY", "BANK_LOAN", "NAME_CHANGE", "portal_found", "INSTALLATION_TYPE",
    "SUBSIDY_APP_NO", "portal_stage",
    # Who each Today job is assigned to: a pending step whose job has a worker
    # shows amber ("assigned") instead of red on the row and the 45-day plan.
    "today_assign",
    # The portal's own subsidy amount (MIS import): the 45-day plan's Work plan
    # view works out each customer's own share with it (customer_subsidy_info).
    "portal.subsidy_amount",
)

# The "Only" filter (Bank loan / Name change): customers carrying that flag.
FLAG_QUERIES = {
    "bank_loan": {"BANK_LOAN": {"$nin": [None, ""]}},
    "name_change": {"NAME_CHANGE": True},
}

# The bank on a row, case ignored ("" = no bank loan), for the Bank loan filter.
_BANK_KEY_EXPR = {"$toLower": {"$ifNull": ["$BANK_LOAN", ""]}}


def _bank_filter(bank: str) -> dict:
    """`?bank=` any (has a bank loan) | none | one bank's name, case ignored."""
    if bank == "any":
        return {"_bank": {"$ne": ""}}
    if bank == "none":
        return {"_bank": ""}
    return {"_bank": bank.lower()}


def portal_stage_filter(value: str) -> dict:
    """`?portal_stage=` one stage key (models/portal_stage.py), "ours" (every
    stage whose next move is ours on the portal) or "agreement_installation"
    (upload agreement + submit installation). ValueError otherwise."""
    if value == "ours":
        return {"portal_stage": {"$in": list(OUR_STAGES)}}
    if value == TO_SUBMIT:
        return {"portal_stage": {"$in": list(TO_SUBMIT_STAGES)}}
    if value not in STAGE_KEYS:
        raise ValueError(f"Unknown portal stage: {value}")
    return stage_query(value)

_STEP_KEY_LIST = [s["key"] for s in INSTALLATION_STEPS]
_TOTAL_STEPS = len(_STEP_KEY_LIST)

OVERVIEW_PAGE_SIZE_MAX = 100

# The status strip, in page order (compute_overall_status / `_status`).
OVERVIEW_STATUSES = ("not_started", "in_progress", "rts_subsidy", "completed")

# Overview sort orders. Each ends in name then _id so paging is stable.
# Progress and money received break ties latest-first on _date_sort, the
# registered date (models/customer.registered_date: portal date, else
# application date, else the day added).
SORTS = {
    "progress": {"_done_count": -1, "_date_sort": -1, "_name_sort": 1, "_id": 1},
    # Rupees received, most first. Only a saved payment moves a customer;
    # ticking steps never does (the retired "money ahead of work" did).
    "money_received": {"_received": -1, "_date_sort": -1, "_name_sort": 1, "_id": 1},
    # Registered date — the same order as the Customers page's default.
    "registered_desc": {"_date_sort": -1, "_name_sort": 1, "_id": 1},
    "registered_asc": {"_no_date": 1, "_date_sort": 1, "_name_sort": 1, "_id": 1},
    # The portal application date (SUBSIDY_APP_DATE, from the government portal list).
    "portal_date_desc": {"SUBSIDY_APP_DATE": -1, "_name_sort": 1, "_id": 1},
    # Customers without a portal date go last either way (an ascending sort
    # alone would put them first).
    "portal_date_asc": {"_no_portal_date": 1, "SUBSIDY_APP_DATE": 1, "_name_sort": 1, "_id": 1},
}

# Sorts the page no longer offers, answered with a current one so a tab still
# open on the old page (or a remembered choice) keeps working.
RETIRED_SORTS = {"missing_desc": "registered_desc", "money_ahead": "money_received"}

# The fields the "Missing field" filter offers, for the page's dropdown.
EXPECTED_FIELD_OPTIONS = [{"key": k, "label": field_label(k)} for k in EXPECTED_CUSTOMER_FIELDS]

# _missing: the expected fields that are absent, null or "" (in field order).
_MISSING_FIELDS_EXPR = {"$concatArrays": [
    {"$cond": [{"$eq": [{"$ifNull": [f"${k}", ""]}, ""]}, [k], []]}
    for k in EXPECTED_CUSTOMER_FIELDS
]}


def _overview_base_pipeline(query: dict) -> list:
    """Match customers and derive, inside MongoDB, the same progress fields
    `merge_steps` + `_summarize` compute in Python, so the database can filter,
    sort and page on them:

      _done_keys   — distinct current step keys marked done (unknown keys and
                     missing/non-list `installation_steps` are ignored, like merge_steps)
      _done_count  — len(_done_keys)
      _status      — not_started / in_progress / rts_subsidy / completed
                     (compute_overall_status)
      _name_sort   — lower-cased name, for a case-insensitive A→Z tiebreak
      _bank        — lower-cased BANK_LOAN, "" without a loan (the Bank loan filter)
      _missing     — EXPECTED_CUSTOMER_FIELDS that are blank; _missing_count its size
                     (the "Missing details" filter)
      _date_sort   — REGISTERED_DATE ("YYYY-MM-DD", so text order is date
                     order; portal date, else application date for a record
                     not synced yet), for the registered sorts and tiebreaks
      _no_date     — 1 when _date_sort is blank (last in the earliest-first sort)
      _no_portal_date — 1 when SUBSIDY_APP_DATE is blank, so the earliest-first
                     sort puts those customers last
      _received, paid_percent, payment_status — from SYSTEM_COST and
                     received_payments (see PAYMENT_EXPRESSIONS; nothing
                     payment-related is stored); _received drives the money sort
    """
    stored_done_keys = {
        "$map": {
            "input": {
                "$filter": {
                    "input": {"$cond": [{"$isArray": "$installation_steps"}, "$installation_steps", []]},
                    "as": "s",
                    "cond": {"$eq": ["$$s.status", "done"]},
                }
            },
            "as": "s",
            "in": "$$s.key",
        }
    }
    # Walk the canonical step list (not the stored one) so duplicates and
    # removed/unknown keys can't inflate the count.
    done_keys = {
        "$filter": {
            "input": {"$literal": _STEP_KEY_LIST},
            "as": "k",
            "cond": {"$in": ["$$k", stored_done_keys]},
        }
    }
    return [
        {"$match": query},
        {"$project": {
            **{f: 1 for f in _OVERVIEW_FIELDS},
            "_done_keys": done_keys,
            "_missing": _MISSING_FIELDS_EXPR,
        }},
        {"$addFields": {
            "_done_count": {"$size": "$_done_keys"},
            "_missing_count": {"$size": "$_missing"},
            "_name_sort": {"$toLower": {"$ifNull": ["$CONSUMER_NAME", ""]}},
            "_bank": _BANK_KEY_EXPR,
            "_date_sort": {"$ifNull": [
                "$REGISTERED_DATE", {"$ifNull": ["$SUBSIDY_APP_DATE", "$CONSUMER_APP_DATE"]}]},
            "_no_portal_date": {"$cond": [{"$gt": [{"$ifNull": ["$SUBSIDY_APP_DATE", ""]}, ""]}, 0, 1]},
        }},
        {"$addFields": {"_no_date": {"$cond": [{"$gt": [{"$ifNull": ["$_date_sort", ""]}, ""]}, 0, 1]}}},
        *({"$addFields": stage} for stage in PAYMENT_EXPRESSIONS),
        {"$addFields": {
            "_status": {
                "$switch": {
                    "branches": [
                        {"case": {"$eq": ["$_done_count", 0]}, "then": "not_started"},
                        {"case": {"$gte": ["$_done_count", _TOTAL_STEPS]}, "then": "completed"},
                        # RTS upload or net meter done: off "In progress".
                        {"case": {"$or": [{"$in": [k, "$_done_keys"]} for k in RTS_STATUS_STEPS]},
                         "then": "rts_subsidy"},
                    ],
                    "default": "in_progress",
                }
            }
        }},
    ]


def _overview_summary_stage() -> dict:
    """One $group producing the dashboard counts in a single small document."""
    group = {
        "_id": None,
        "total_customers": {"$sum": 1},
        **{
            st: {"$sum": {"$cond": [{"$eq": ["$_status", st]}, 1, 0]}}
            for st in OVERVIEW_STATUSES
        },
    }
    for i, key in enumerate(_STEP_KEY_LIST):
        # Field names can't contain the raw key safely in every case; index them.
        group[f"done_{i}"] = {"$sum": {"$cond": [{"$in": [key, "$_done_keys"]}, 1, 0]}}
    return {"$group": group}


def _summary_from_group(doc: dict | None) -> dict:
    doc = doc or {}
    total = doc.get("total_customers", 0)
    return {
        "total_customers": total,
        **{st: doc.get(st, 0) for st in OVERVIEW_STATUSES},
        "per_step_pending": {
            key: total - doc.get(f"done_{i}", 0) for i, key in enumerate(_STEP_KEY_LIST)
        },
    }


def _payment_fields(c: dict, user: dict, perm: str = P.PAYMENTS_LIST) -> dict:
    """payment_info for users allowed to see payments, nothing for anyone else.

    List rows (₹ circle, payment line) need `payments:list`; the Manage
    window's Payment card needs only `payments:record`."""
    return payment_info(c) if has_perm(user, perm) else {}


def _subsidy_fields(c: dict, user: dict) -> dict:
    """The subsidy the customer gets (portal amount, else ₹0 for Commercial, else
    by kW) and where it came from, for payments users: the 45-day plan's Work
    plan view takes it off the total to get the customer's own share."""
    if not has_perm(user, P.PAYMENTS_LIST):
        return {}
    amount, source = customer_subsidy_info(c)
    return {"subsidy": amount, "subsidy_source": source}


# What a payment receipt prints about the customer (payments users only).
_RECEIPT_FIELDS = ("CONSUMER_NAME", "CONSUMER_PHONE", "CONSUMER_NO", "CONSUMER_ADDRESS", "SOLAR_CAPACITY",
                   "INSTALLATION_TYPE")


# What each endpoint reads from the customer (Atlas sends only these): the
# activity log needs CONSUMER_NAME; payment answers need SYSTEM_COST and the
# payment list. Imported customers also carry large portal / loan data that
# none of these use.
_STEPS_READ = {"CONSUMER_NAME": 1, "installation_steps": 1}
_PAYMENT_READ = {"CONSUMER_NAME": 1, "SYSTEM_COST": 1, "received_payments": 1}
_DETAIL_READ = {
    **{f: 1 for f in _RECEIPT_FIELDS}, **_STEPS_READ, **_PAYMENT_READ,
    "INVERTER_SR_NO": 1, "INSTALLATION_DATE": 1, "on_hold": 1, "DEALER_NAME": 1, "BANK_LOAN": 1,
    **{f"site.{p}.{f}": 1 for p in ("structure", "grouting", "painting", "panels", "wiring", "inverter")
       for f in ("sent_at", "worker")},   # which steps Manage may not un-tick (work_steps.site_locks)
    **{f"invoice.{k}": 1 for k in ("invoice_no", "date", "total", "sent_at", "printed_at")},
}


def _sees_payment_card(user: dict) -> bool:
    """The Manage window's Payment card: staff who record payments, and
    view-only users (payments:view: dealers for their own customers,
    documents staff for everyone)."""
    return has_perm(user, P.PAYMENTS_RECORD) or has_perm(user, P.PAYMENTS_VIEW)


def _receipt_customer(c: dict, user: dict) -> dict:
    if not _sees_payment_card(user):
        return {}
    return {"receipt_customer": {k: c.get(k) for k in _RECEIPT_FIELDS}}


def _hold_fields(c: dict, user: dict) -> dict:
    """Everyone sees whether a customer is on hold; who / when / why only admins."""
    hold = c.get("on_hold")
    out = {"on_hold": bool(hold)}
    if hold and has_perm(user, P.CUSTOMERS_HOLD):
        out["hold"] = {k: hold.get(k) for k in ("since", "by_name", "reason")}
    return out


# A list row's steps carry only what changes per customer. Labels, short codes
# and groups are the same for everyone: the page has them from `steps`
# (INSTALLATION_STEPS), sent once. That is over a third of a row's bytes.
_ROW_STEP_FIELDS = ("key", "status", "completed_date", "performed_by")


def _row_steps(c: dict, steps: list) -> list:
    """The row's steps; a pending step whose Today job (`STEP_JOB`) has a worker
    assigned (`today_assign.<job>`, the same the Today page and Manage set)
    also carries `assigned_to` = that worker: the step box shows amber."""
    from .today import STEP_JOB   # lazy: today imports site / inventory
    assigned = {job: a.get("name") for job, a in (c.get("today_assign") or {}).items()
                if isinstance(a, dict) and a.get("name")}
    out = []
    for st in steps:
        row = {k: st[k] for k in _ROW_STEP_FIELDS}
        who = assigned.get(STEP_JOB.get(st["key"])) if st["status"] != "done" else None
        if who:
            row["assigned_to"] = who
        out.append(row)
    return out


def _overview_row(c: dict, user: dict) -> dict:
    steps = merge_steps(c.get("installation_steps"))
    return {
        "id": str(c["_id"]),
        "CONSUMER_NAME": c.get("CONSUMER_NAME"),
        "DEALER_NAME": c.get("DEALER_NAME"),
        "CONSUMER_NO": c.get("CONSUMER_NO"),
        "CONSUMER_PHONE": c.get("CONSUMER_PHONE"),
        "INSTALLATION_CITY": c.get("INSTALLATION_CITY"),
        # Printed beside the city on the 45-day plan.
        "DISCOM_REGISTERED_OFFICE": c.get("DISCOM_REGISTERED_OFFICE"),
        "INVERTER_MAKE": c.get("INVERTER_MAKE"),
        "INVERTER_CAPACITY": c.get("INVERTER_CAPACITY"),
        "PANEL_COMPANY": c.get("PANEL_COMPANY"),
        "PANEL_WATT": c.get("PANEL_WATT"),
        "NO_OF_PANEL": c.get("NO_OF_PANEL"),
        "SUBSIDY_APP_DATE": c.get("SUBSIDY_APP_DATE"),
        # The subsidy portal application no ("NP-MHSED26-…"): the 45-day plan prints it.
        "SUBSIDY_APP_NO": c.get("SUBSIDY_APP_NO"),
        "SOLAR_CAPACITY": c.get("SOLAR_CAPACITY"),
        # The registered date (portal date, else app date, else day added):
        # the dealer-wise pending printout shows it and counts days from it.
        "REGISTERED_DATE": c.get("REGISTERED_DATE"),
        # Missing counts as new (category_query); on hold is shown from on_hold.
        "customer_category": "old" if c.get("customer_category") == "old" else "new",
        # Badges on the row: the loan's bank, and whether the name has changed.
        "BANK_LOAN": c.get("BANK_LOAN") or None,
        "NAME_CHANGE": bool(c.get("NAME_CHANGE")),
        # Found only by a similar spelling of the search (listed after the exact matches).
        **({"similar": True} if c.get("_similar") else {}),
        **({"serial_matches": c["_serials"]} if c.get("_serials") else {}),
        # Where the application stands on the portal (the Portal page's MIS
        # upload): a badge on the row and on every printout.
        "portal_stage": customer_stage(c),
        # On the portal's application list (the MIS upload / scripts/mark_portal_found.py)?
        "portal_found": bool(c.get("portal_found")),
        # Residential / Commercial (the 45-day plan printout shows R / C).
        "INSTALLATION_TYPE": c.get("INSTALLATION_TYPE"),
        **_summarize(steps),
        "steps": _row_steps(c, steps),
        **_payment_fields(c, user),
        **_subsidy_fields(c, user),
        **_hold_fields(c, user),
    }


@router.get("/overview")
async def installations_overview(
    search: str = Query(default=""),
    status: str = Query(default=""),          # OVERVIEW_STATUSES
    pending_step: str = Query(default=""),    # a step key still pending
    done_step: str = Query(default=""),       # a step key already done
    payment: str = Query(default=""),         # paid | due | no_cost
    dealer: str = Query(default=""),          # exact dealer name to filter by
    category: str = Query(default=""),        # new | old | on_hold (see hold_query)
    date_from: str = Query(default=""),       # portal application date range, YYYY-MM-DD
    date_to: str = Query(default=""),
    missing: str = Query(default=""),         # "any" or a field key (EXPECTED_CUSTOMER_FIELDS) still blank
    flag: str = Query(default=""),            # bank_loan | name_change (FLAG_QUERIES)
    portal_stage: str = "",                   # a stage key or a combined choice (portal_stage_filter); a query param
    bank: str = "",                           # any | none | a bank's name (_bank_filter); a query param
    banks: bool = False,                      # also answer the customers per bank; a query param
    portal: str = "",                         # found | missing (PORTAL_QUERIES); a query param
    sort: str = Query(default="portal_date_desc"),    # see SORTS
    page: int = Query(default=1, ge=1),
    limit: int = Query(default=20, ge=1, le=OVERVIEW_PAGE_SIZE_MAX),
    # Print needs every filtered row; it asks for them explicitly, on demand.
    # Printing is admin-only, so only they may ask for every row.
    fetch_all: bool = Query(default=False, alias="all"),
    # The page already has these and asks again only when they can change:
    # summary = the counts (search / dealer / category / dates or a saved
    # change), meta = the step list and missing-field options (first load).
    # rows=false: the counts only (the Dashboard).
    summary: bool = Query(default=True),
    meta: bool = Query(default=True),
    rows: bool = Query(default=True),
    user=Depends(require(P.INSTALLATIONS_READ)),
):
    """
    One page of installation progress. Filtering, sorting and paging happen in
    MongoDB, so only the requested page leaves the database.

    `sort`:
      progress    — most steps done first, then name (the default)
      registered_desc / registered_asc — by the registered date
      portal_date_desc / portal_date_asc — by the portal application date
      money_received — rupees received, most first (payments users only);
                    ties go to the latest registered date, then name. The
                    retired money_ahead is answered with it.

    `summary` counts the customers matching every filter EXCEPT `status`, so the
    page's cards follow the filters (dealer, steps, payment, missing, dates...)
    while still splitting that list into Not started / In progress /
    RTS & subsidy / Completed.
    `banks` (when asked for) counts the customers per bank under every filter
    EXCEPT `bank`, status included, so a bank's count is the number of rows
    picking it shows.
    `total` is the number of rows after every filter (status too), for the pager.
    """
    if fetch_all and not has_perm(user, P.INSTALLATIONS_PRINT):
        raise HTTPException(status_code=403, detail="You don't have access to this")
    # Payment filters / the money sort reveal payment data: only for users who see amounts on the list.
    if (payment or RETIRED_SORTS.get(sort, sort) == "money_received") and not has_perm(user, P.PAYMENTS_LIST):
        raise HTTPException(status_code=403, detail="You don't have access to this")
    # The On Hold list is admin-only (everyone else just doesn't see them in New / Old).
    if category == "on_hold" and not has_perm(user, P.CUSTOMERS_HOLD):
        raise HTTPException(status_code=403, detail="You don't have access to this")
    db = get_db()
    try:
        query = {
            **(category_query(category) if category != "on_hold" else {}),
            **hold_query(category),
            **portal_date_query(date_from, date_to),
            **portal_query(portal),
        }
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    # Dealers see only their own customers (staff: no limit); the search's
    # spelling matches are looked up within the same scope.
    scope = customer_scope(user)
    # Inverter / panel serial numbers too, for users who work on documents.
    plan = await search_plan(db.customers, search, scope=scope or None,
                             serials=has_perm(user, P.DOCUMENTS_MANAGE))
    if plan.filter:
        query = {"$and": [query, plan.filter]} if query else plan.filter
    if scope:
        query = {"$and": [query, scope]} if query else scope
    if dealer:
        query["DEALER_NAME"] = dealer
    if flag:
        if flag not in FLAG_QUERIES:
            raise HTTPException(status_code=400, detail=f"Unknown filter: {flag}")
        query = {"$and": [query, FLAG_QUERIES[flag]]} if query else dict(FLAG_QUERIES[flag])
    if portal_stage:
        try:
            stage_cond = portal_stage_filter(portal_stage)
        except ValueError as e:
            raise HTTPException(status_code=400, detail=str(e))
        # ANDed on: not_on_portal is a $nin that must not replace another portal_stage condition.
        query = {"$and": [query, stage_cond]} if query else stage_cond

    base = _overview_base_pipeline(query)

    row_filter = {}
    match_nothing = False
    # Both step filters constrain _done_keys, so combine them with $and.
    step_conds = []
    if pending_step:
        if pending_step in STEP_KEYS:
            step_conds.append({"_done_keys": {"$ne": pending_step}})
        else:
            # An unknown step can never be pending — match nothing, as before.
            match_nothing = True
    if done_step:
        if done_step in STEP_KEYS:
            step_conds.append({"_done_keys": done_step})
        else:
            match_nothing = True
    if step_conds:
        row_filter["$and"] = step_conds
    if payment:
        if payment in PAYMENT_STATUSES:
            row_filter["payment_status"] = payment
        else:
            match_nothing = True
    if missing == "any":
        row_filter["_missing_count"] = {"$gt": 0}
    elif missing:
        if missing not in EXPECTED_CUSTOMER_FIELDS:
            raise HTTPException(status_code=400, detail=f"Unknown field: {missing}")
        row_filter["_missing"] = missing
    if match_nothing:
        row_filter = {"_id": {"$exists": False}}
    # Customers per bank: every filter but the bank itself.
    bank_match = {**row_filter, "_status": status} if status else dict(row_filter)
    if bank:
        row_filter = {**row_filter, **_bank_filter(bank)}
    # The cards count everything but the status filter; the rows add it.
    summary_match = [{"$match": row_filter}] if row_filter else []
    if status:
        row_filter = {**row_filter, "_status": status}
    row_match = [{"$match": row_filter}] if row_filter else []

    sort_spec = SORTS.get(RETIRED_SORTS.get(sort, sort))
    if sort_spec is None:
        # (`status` here is the query param, not the fastapi module.)
        raise HTTPException(status_code=400, detail=f"Unknown sort: {sort}")
    if plan.exact:
        # A search lists the exact matches first, then those found only by a
        # similar spelling (rows marked `similar`).
        similar_ids = [d["_id"] async for d in db.customers.find(
            {"$and": [query, {"$nor": [plan.exact]}]}, {"_id": 1})]
        page_rows = row_match + [{"$addFields": {"_similar": {"$in": ["$_id", similar_ids]}}},
                                 {"$sort": {"_similar": 1, **sort_spec}}]
    else:
        page_rows = row_match + [{"$sort": sort_spec}]
    if not fetch_all:
        page_rows += [{"$skip": (page - 1) * limit}, {"$limit": limit}]

    # One pass over the matching customers answers everything at once: the
    # summary counts, the filtered total and the page of rows ($facet), in
    # place of three separate aggregations each re-reading every customer.
    facets = {"count": row_match + [{"$count": "n"}]}
    if summary:
        facets["summary"] = summary_match + [_overview_summary_stage()]
    if banks:
        facets["banks"] = ([{"$match": bank_match}] if bank_match else []) + [
            {"$group": {"_id": "$_bank", "name": {"$first": "$BANK_LOAN"}, "count": {"$sum": 1}}}]
    if rows and not fetch_all:
        facets["rows"] = page_rows
    out = (await db.customers.aggregate(base + [{"$facet": facets}]).to_list(length=1) or [{}])[0]
    if fetch_all:
        # Print takes every row: a $facet answer must fit in one 16 MB
        # document, so the full list streams from its own aggregation.
        raw_rows = await db.customers.aggregate(base + page_rows).to_list(length=None)
    else:
        raw_rows = out.get("rows") or []
        # The serial number the search found them by, on the page's rows.
        serials = await serial_matches(db.customers, [c["_id"] for c in raw_rows], plan.serial_texts)
        for c in raw_rows:
            c["_serials"] = serials.get(c["_id"])
    count_docs = out.get("count") or []

    result = {
        "success": True,
        "data": [_overview_row(c, user) for c in raw_rows],
        "total": count_docs[0]["n"] if count_docs else 0,
        "page": 1 if fetch_all else page,
        "limit": None if fetch_all else limit,
    }
    if summary:
        result["summary"] = _summary_from_group((out.get("summary") or [None])[0])
    if banks:
        groups = out.get("banks") or []
        result["banks"] = {
            "none": sum(g["count"] for g in groups if not g["_id"]),
            # Most customers first, then A-Z.
            "list": [{"name": g["name"], "count": g["count"]}
                     for g in sorted(groups, key=lambda g: (-g["count"], g["_id"])) if g["_id"]],
        }
    if meta:
        result["steps"] = INSTALLATION_STEPS
        result["expected_fields"] = EXPECTED_FIELD_OPTIONS
    return result


@router.get("/{customer_id}")
async def get_installation(customer_id: str, user=Depends(require(P.INSTALLATIONS_READ))):
    db = get_db()
    oid = parse_object_id(customer_id)
    scope = customer_scope(user)
    c = await db.customers.find_one({"$and": [{"_id": oid}, scope]} if scope else {"_id": oid}, _detail_read(user))
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    steps = merge_steps(c.get("installation_steps"), await worker_roster(db))
    work_steps.mark_locks(steps, work_steps.site_locks(c))
    return {
        "success": True,
        "data": {
            "customer_id": customer_id,
            "CONSUMER_NAME": c.get("CONSUMER_NAME"),
            "DEALER_NAME": c.get("DEALER_NAME"),  # shown on the Payment card
            "BANK_LOAN": c.get("BANK_LOAN") or None,  # shown on the Payment card (null = no loan)
            "INVERTER_SR_NO": c.get("INVERTER_SR_NO") or "",
            "INSTALLATION_DATE": c.get("INSTALLATION_DATE") or "",
            **_summarize(steps),
            **(payment_info(c) if _sees_payment_card(user) else {}),
            **_receipt_customer(c, user),
            **_hold_fields(c, user),
            **({"invoice": invoice_summary(c)} if has_perm(user, P.INVOICES_MANAGE) else {}),
            **(await _assign_fields(db, c, user)),
        },
    }


def can_assign(user: dict) -> bool:
    """Assigning workers = the Today page's PUT /today/assign: admins only for now."""
    return has_perm(user, P.TODAY_VIEW) and has_perm(user, P.INSTALLATIONS_WRITE)


def _detail_read(user: dict) -> dict:
    """What Manage reads; admins also what the assign boxes need (the Today
    page's fields, minus sub-paths of fields already read whole)."""
    if not can_assign(user):
        return _DETAIL_READ
    from .today import TODAY_FIELDS   # lazy: today imports site / inventory
    extra = {k: v for k, v in TODAY_FIELDS.items() if k.split(".")[0] not in _DETAIL_READ}
    return {**_DETAIL_READ, **extra}


async def _assign_fields(db, c: dict, user: dict) -> dict:
    """Manage's "Assign to…" boxes (the same `today_assign` as the Today page)."""
    if not can_assign(user):
        return {}
    from .today import assign_info, worker_phones
    return {"assign": assign_info(c, await worker_roster(db), await worker_phones(db))}


@router.put("/{customer_id}/serials")
async def update_installation_serials(
    customer_id: str,
    body: SerialsUpdate,
    user=Depends(require(P.INSTALLATIONS_WRITE)),
):
    """Save the inverter serial number(s) entered after installation
    (comma-separated). It can also be set on the customer form.

    Recorded as equipment data only. The installation date is not derived
    here — it comes from the checklist's Inverter / Solar Panel Installation
    completion dates (see update_installation_step)."""
    db = get_db()
    c = await db.customers.find_one({"_id": parse_object_id(customer_id)}, {"CONSUMER_NAME": 1, "INVERTER_SR_NO": 1})
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")

    fields = compute_serials_update(body)
    await db.customers.update_one(
        {"_id": parse_object_id(customer_id)},
        {
            "$set": {
                **fields,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            },
        },
    )
    changes = activity.field_changes(c, fields)
    if changes:
        await activity.record("serials_saved", user, customer=c, detail={"changes": changes})

    return {
        "success": True,
        "data": {
            "customer_id": customer_id,
            "INVERTER_SR_NO": fields["INVERTER_SR_NO"],
        },
    }


@router.put("/{customer_id}/hold")
async def update_installation_hold(
    customer_id: str,
    body: HoldUpdate,
    user=Depends(require(P.INSTALLATIONS_READ, P.CUSTOMERS_HOLD)),
):
    """Put a customer on hold (with an optional reason) or take them off it.
    On hold = left out of the New / Old installation lists and of inventory
    demand; their steps, payments and documents are untouched.

    Allowed at any stage (the Today page parks customers from every job list);
    taking a customer off hold is always allowed."""
    db = get_db()
    oid = parse_object_id(customer_id)
    c = await db.customers.find_one({"_id": oid}, {"_id": 1, "installation_steps": 1, "on_hold": 1, "CONSUMER_NAME": 1})
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    now = datetime.now(timezone.utc).isoformat()
    if body.on_hold:
        hold = {
            "since": now,
            "by": str(user["_id"]),
            "by_name": user.get("name") or user.get("username"),
            "reason": body.reason,
        }
        update = {"$set": {"on_hold": hold, "updated_at": now}}
    else:
        hold = None
        update = {"$unset": {"on_hold": ""}, "$set": {"updated_at": now}}
    await db.customers.update_one({"_id": oid}, update)
    if bool(body.on_hold) != bool(c.get("on_hold")):
        await activity.record("hold_changed", user, customer=c,
                              detail={"on_hold": bool(body.on_hold), "reason": body.reason if body.on_hold else None})
    return {
        "success": True,
        "data": {"customer_id": customer_id, **_hold_fields({"on_hold": hold}, user)},
        "message": "Customer put on hold" if body.on_hold else "Customer taken off hold",
    }


# How often a payment save re-reads when only receipt marks changed in between.
PAYMENT_SAVE_TRIES = 3


def _payments_conflict(c: dict) -> Conflict:
    """409 with the stored payments, so the card can show them again."""
    who = who_when(c.get("payments_saved"))
    return Conflict(
        f"Someone else saved payments for this customer{' (' + who + ')' if who else ''} "
        "while you had them open. The saved list is shown again; check it and save your changes again.",
        conflict="payments",
        **payment_info(c),
    )


@router.put("/{customer_id}/payment")
async def update_installation_payment(
    customer_id: str,
    body: PaymentUpdate,
    user=Depends(require(P.INSTALLATIONS_WRITE, P.PAYMENTS_RECORD)),
):
    db = get_db()
    form_entries = [p.model_dump() for p in body.received_payments]
    first_read = None
    for _ in range(PAYMENT_SAVE_TRIES):
        c = await db.customers.find_one({"_id": parse_object_id(customer_id)}, _PAYMENT_READ)
        if not c:
            raise HTTPException(status_code=404, detail="Customer not found")
        # Someone else saved payments since this form loaded them (or since our
        # first read, on a retry): don't overwrite. Only a receipt sent / printed
        # mark changing in between just retries.
        expected = body.base_payments if body.base_payments is not None else first_read
        if payments_changed(c.get("received_payments"), expected):
            raise _payments_conflict(c)
        if first_read is None:
            first_read = c.get("received_payments") or []
        # Payments from Tally keep their (server-owned) Tally details.
        submitted = attach_tally(c.get("received_payments"), form_entries)
        negative = negative_payment(submitted)
        if negative:
            raise HTTPException(status_code=422, detail=negative)

        # Every new payment needs the day it was paid (the form starts it blank).
        if missing_dates(c.get("received_payments"), submitted):
            raise HTTPException(status_code=422, detail="Enter the date of every payment.")
        date_problem = bad_payment_date(c.get("received_payments"), submitted)
        if date_problem:
            raise HTTPException(status_code=422, detail=date_problem)
        # Removing saved payments needs the form's confirmation (confirm_removals).
        removed = removed_payments(c.get("received_payments"), submitted)
        # Installation staff (payments:record) may add and edit payments; only an
        # admin (payments:manage) may remove a saved one.
        if removed and not has_perm(user, P.PAYMENTS_MANAGE):
            raise HTTPException(status_code=403, detail="Only an admin can remove a saved payment")
        if removed and not body.confirm_removals:
            n = len(removed)
            amount = sum(int(p.get("amount") or 0) for p in removed)
            raise HTTPException(
                status_code=409,
                detail=f"This would remove {n} saved payment{'s' if n != 1 else ''} (₹{fmt_inr(amount)}). "
                       "Reopen the customer and confirm the removal.",
            )

        # Persist the full list of dated received-payment entries. The total is
        # SYSTEM_COST and is never written here; status / paid % are calculated.
        # Each entry keeps (or gets) its permanent receipt number.
        entries = await number_receipts(db, c.get("received_payments"), submitted)
        merged = {**c, "received_payments": entries}
        now = datetime.now(timezone.utc).isoformat()
        # Saved only if the list is still the one read above, so a save landing in
        # between is never overwritten. (A refused save may skip receipt numbers;
        # numbers are never reused anyway.)
        res = await db.customers.update_one(
            {"_id": parse_object_id(customer_id), "received_payments": c.get("received_payments")},
            {
                "$set": {
                    "received_payments": entries,
                    "payments_saved": {"at": now, "by": str(user["_id"]), "by_name": user_label(user)},
                    "updated_at": now,
                },
            },
        )
        if res.matched_count:
            break
    else:
        raise HTTPException(status_code=409, detail="Others are saving this customer's payments right now. Please try again.")
    diff = activity.payment_changes(c.get("received_payments") or [], entries)
    if diff["added_count"] or diff["removed_count"]:
        await activity.record("payment_saved", user, customer=c, detail=diff)

    return {
        "success": True,
        "data": {"customer_id": customer_id, **payment_info(merged)},
    }


@router.post("/{customer_id}/receipts")
async def number_payment_receipts(
    customer_id: str,
    _=Depends(require(P.INSTALLATIONS_WRITE, P.PAYMENTS_RECORD)),
):
    """Give receipt numbers to payments saved before receipts existed.

    Called when a receipt is opened for an entry with no number; entries that
    already have one keep it, so calling it again changes nothing."""
    db = get_db()
    oid = parse_object_id(customer_id)
    c = await db.customers.find_one({"_id": oid}, _PAYMENT_READ)
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    stored = c.get("received_payments") or []
    if any(not e.get("receipt_no") and not is_tally(e) for e in stored):
        entries = await number_receipts(db, stored, stored)
        # Only if the list hasn't been saved from somewhere else meanwhile.
        res = await db.customers.update_one(
            {"_id": oid, "received_payments": stored}, {"$set": {"received_payments": entries}})
        if res.matched_count:
            c = {**c, "received_payments": entries}
        else:
            c = await db.customers.find_one({"_id": oid}, _PAYMENT_READ)
    return {"success": True, "data": {"customer_id": customer_id, **payment_info(c)}}


async def _mark_receipt(db, oid, receipt_no: str, field: str) -> list:
    """Set one payment's sent / printed time in place (no read-modify-write of
    the whole list, so a payment saved at the same moment isn't lost). Returns
    the stored list after the change."""
    now = datetime.now(timezone.utc).isoformat()
    doc = await db.customers.find_one_and_update(
        {"_id": oid, "received_payments.receipt_no": receipt_no},
        {"$set": {f"received_payments.$.{field}": now}},
        projection={"received_payments": 1},
        return_document=ReturnDocument.AFTER,
    )
    if not doc:
        raise HTTPException(status_code=404, detail="No payment has that receipt number")
    return doc.get("received_payments") or []


@router.put("/{customer_id}/receipts/sent")
async def mark_receipt_sent(
    customer_id: str,
    body: ReceiptSent,
    user=Depends(require(P.INSTALLATIONS_WRITE, P.PAYMENTS_RECORD)),
):
    """Record that a payment's receipt was sent to the customer (WhatsApp)."""
    db = get_db()
    oid = parse_object_id(customer_id)
    c = await db.customers.find_one({"_id": oid}, _PAYMENT_READ)
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    entries = await _mark_receipt(db, oid, body.receipt_no, "receipt_sent_at")
    c = {**c, "received_payments": entries}
    await activity.record("receipt_sent", user, customer=c, detail={"receipt_no": body.receipt_no})
    return {"success": True, "data": {"customer_id": customer_id, **payment_info({**c, "received_payments": entries})}}


@router.put("/{customer_id}/receipts/printed")
async def mark_receipt_printed(
    customer_id: str,
    body: ReceiptSent,
    user=Depends(require(P.INSTALLATIONS_WRITE, P.PAYMENTS_RECORD)),
):
    """Record that a payment's receipt was printed (customer + office copy).

    The time is that of the latest print; a receipt printed before shows
    "DUPLICATE" on later prints (decided in the browser from this mark)."""
    db = get_db()
    oid = parse_object_id(customer_id)
    c = await db.customers.find_one({"_id": oid}, _PAYMENT_READ)
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    entries = await _mark_receipt(db, oid, body.receipt_no, "receipt_printed_at")
    c = {**c, "received_payments": entries}
    await activity.record("receipt_printed", user, customer=c, detail={"receipt_no": body.receipt_no})
    return {"success": True, "data": {"customer_id": customer_id, **payment_info({**c, "received_payments": entries})}}


# ── The checklist ────────────────────────────────────────────────────────────
# Every change goes through services/work_steps.py (see docs/INSTALLATION_STEPS.md).

@router.put("/{customer_id}/steps/{step_key}")
async def update_installation_step(
    customer_id: str,
    step_key: str,
    body: InstallationStepUpdate,
    user=Depends(require(P.INSTALLATIONS_WRITE)),
):
    """Installations → Manage: save one step (tick, untick, date, "Done by").
    `base` = the step as the window showed it; a step changed by someone else
    since is refused (409) and sent back as it is now."""
    db = get_db()
    out = await work_steps.set_step(
        db, customer_id, step_key,
        status=body.status, completed_date=body.completed_date,
        # Sent blank (the "Done by (select)" option) clears it; not sent keeps it.
        performed_by=body.performed_by if "performed_by" in body.model_fields_set else work_steps.UNSET,
        base=body.base.model_dump() if body.base else None, user=user,
    )
    return {"success": True, "data": await work_steps.answer(db, customer_id, out["steps"], out["locks"])}


@router.put("/{customer_id}/groups/{group_key}")
async def update_installation_group(
    customer_id: str,
    group_key: str,
    body: InstallationGroupUpdate,
    user=Depends(require(P.INSTALLATIONS_WRITE)),
):
    """Installations → Manage: save a step group (e.g. wiring) in one go:
    per-member done/pending, with a single completed date and "done by"
    shared by all done members."""
    db = get_db()
    out = await work_steps.set_group(
        db, customer_id, group_key, done_keys=body.done_keys, completed_date=body.completed_date,
        performed_by=body.performed_by,
        base={k: v.model_dump() for k, v in body.base.items()} if body.base is not None else None,
        user=user,
    )
    return {"success": True, "data": await work_steps.answer(db, customer_id, out["steps"], out["locks"])}
