"""
Sales overview for admins (`sales:view`).

Everything is worked out inside MongoDB: two aggregations (sales made in the
period, and payments received in the period) return only totals, small ranked
lists and a monthly series — never customer documents. The answer is a few KB
before gzip, whatever the number of customers.

When a sale counts: the customer's registered date (models/customer.
registered_date: portal date, else application date, else the India day the
customer was added) — the same date every page sorts by.
Money is SYSTEM_COST (the real price), never AGREEMENT_SYSTEM_COST.
"""
import asyncio
from datetime import date, timedelta
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from ..core.database import get_db
from ..core.localtime import local_today
from ..models.customer import NEW_NOT_ON_HOLD
from ..core.permissions import P, require

router = APIRouter(prefix="/sales", tags=["sales"])

PERIODS = ("month", "quarter", "fy", "last_fy", "all", "custom")

# How many rows each ranked list returns.
TOP_DEALERS = 10
TOP_DISTRICTS = 10
TOP_EQUIPMENT = 6
TOP_BANKS = 6
TOP_OUTSTANDING = 10

# System size bands (kW): label, upper bound (inclusive). Above the last → "10+ kW".
SIZE_BANDS = (("Up to 3 kW", 3), ("3–5 kW", 5), ("5–10 kW", 10))


# ── Period maths (India's financial year: 1 April – 31 March) ────────────────

def _fy_start(d: date) -> date:
    return date(d.year if d.month >= 4 else d.year - 1, 4, 1)


def _quarter_start(d: date) -> date:
    # FY quarters start in April, July, October and January.
    return date(d.year, ((d.month - 1) // 3) * 3 + 1, 1)


def _add_months(d: date, months: int) -> date:
    m = d.month - 1 + months
    return date(d.year + m // 12, m % 12 + 1, 1)


def period_range(period: str, today: date, from_: Optional[str] = None, to: Optional[str] = None):
    """(start, end, prev_start, prev_end) as dates, or None where it doesn't apply.

    For the running periods (month / quarter / fy) the comparison is the same
    stretch of the previous period — 1–29 Nov is compared with 1–29 Oct, not
    with all of October — so a half-finished month isn't shown as a drop.
    """
    if period == "all":
        return None, None, None, None
    if period == "custom":
        try:
            start, end = date.fromisoformat(from_ or ""), date.fromisoformat(to or "")
        except ValueError:
            raise HTTPException(status_code=400, detail="Choose a valid from and to date")
        if start > end:
            raise HTTPException(status_code=400, detail="The from date must be before the to date")
        return start, end, None, None
    if period == "last_fy":
        start = date(_fy_start(today).year - 1, 4, 1)
        end = date(start.year + 1, 3, 31)
        return start, end, date(start.year - 1, 4, 1), date(start.year, 3, 31)

    if period == "month":
        start, months = date(today.year, today.month, 1), 1
    elif period == "quarter":
        start, months = _quarter_start(today), 3
    elif period == "fy":
        start, months = _fy_start(today), 12
    else:
        raise HTTPException(status_code=400, detail=f"Unknown period: {period}")
    prev_start = _add_months(start, -months)
    prev_end = min(prev_start + (today - start), start - timedelta(days=1))
    return start, today, prev_start, prev_end


# ── Aggregation pieces ────────────────────────────────────────────────────────

# The day a sale counts on, as "YYYY-MM-DD" (so ranges compare as plain
# strings): REGISTERED_DATE, worked out the same way for a record not synced yet.
#
# created_at is stored as ISO text in UTC ("2026-11-29T20:15:03.123456+00:00",
# from datetime.isoformat()), so it is parsed first: the first 19 characters
# as UTC (MongoDB's parser rejects 6-digit fractions), then converted to
# India's day. A real Date (none today, but harmless) is converted directly;
# anything unreadable gives null, so one bad record can't fail the whole page.
_IST = "+05:30"
_CREATED_DAY = {"$switch": {
    "branches": [
        {"case": {"$eq": [{"$type": "$created_at"}, "date"]},
         "then": {"$dateToString": {"date": "$created_at", "format": "%Y-%m-%d", "timezone": _IST}}},
        {"case": {"$eq": [{"$type": "$created_at"}, "string"]},
         "then": {"$dateToString": {
             "date": {"$dateFromString": {
                 "dateString": {"$substrCP": ["$created_at", 0, 19]},
                 "format": "%Y-%m-%dT%H:%M:%S",
                 "timezone": "UTC",
                 "onError": None,
                 "onNull": None,
             }},
             "format": "%Y-%m-%d",
             "timezone": _IST,
             "onNull": None,
         }}},
    ],
    "default": None,
}}
SALE_DATE = {"$ifNull": ["$REGISTERED_DATE", {"$ifNull": [
    "$SUBSIDY_APP_DATE", {"$ifNull": ["$CONSUMER_APP_DATE", _CREATED_DAY]}]}]}

_COST = {"$ifNull": ["$SYSTEM_COST", 0]}
_KW = {"$ifNull": ["$SOLAR_CAPACITY", 0]}

# Only these fields enter the pipeline after the first $match.
_FIELDS = (
    "CONSUMER_NAME", "DEALER_NAME", "INSTALLATION_DISTRICT", "SYSTEM_COST", "SOLAR_CAPACITY",
    "NO_OF_PANEL", "INVERTER_MAKE", "PANEL_COMPANY", "BANK_LOAN", "received_payments",
)


def _in_range(field: str, start: Optional[date], end: Optional[date]) -> dict:
    """$expr condition: field between start and end (inclusive); always true without a range."""
    if start is None:
        return {"$literal": True}
    return {"$and": [{"$gte": [field, start.isoformat()]}, {"$lte": [field, end.isoformat()]}]}


def _stage_expr() -> dict:
    """Where a customer is in the job, from the installation checklist (furthest step wins)."""
    done_keys = {"$map": {
        "input": {"$filter": {
            "input": {"$cond": [{"$isArray": "$installation_steps"}, "$installation_steps", []]},
            "as": "s",
            "cond": {"$eq": ["$$s.status", "done"]},
        }},
        "as": "s",
        "in": "$$s.key",
    }}
    return {"$let": {"vars": {"d": done_keys}, "in": {"$switch": {
        "branches": [
            {"case": {"$in": ["subsidy_received", "$$d"]}, "then": "subsidy"},
            {"case": {"$in": ["net_meter", "$$d"]}, "then": "net_meter"},
            {"case": {"$or": [{"$in": ["inverter", "$$d"]}, {"$in": ["panels", "$$d"]}]}, "then": "installed"},
            {"case": {"$gt": [{"$size": "$$d"}, 0]}, "then": "in_progress"},
        ],
        "default": "not_started",
    }}}}


def _size_band_expr() -> dict:
    branches = [{"case": {"$eq": [{"$ifNull": ["$SOLAR_CAPACITY", None]}, None]}, "then": "Not set"}]
    branches += [{"case": {"$lte": ["$SOLAR_CAPACITY", top]}, "then": label} for label, top in SIZE_BANDS]
    return {"$switch": {"branches": branches, "default": f"{SIZE_BANDS[-1][1]}+ kW"}}


def _ranked(group_field: str, limit: int, extra: Optional[dict] = None, skip_blank: bool = False) -> list:
    stages = []
    if skip_blank:
        stages.append({"$match": {group_field: {"$nin": [None, ""]}}})
    stages += [
        {"$group": {
            "_id": f"${group_field}",
            "customers": {"$sum": 1},
            **(extra or {}),
        }},
        {"$sort": {"value" if extra and "value" in extra else "customers": -1, "_id": 1}},
        {"$limit": limit},
    ]
    return stages


_MONEY = {
    "value": {"$sum": _COST},
    "kw": {"$sum": _KW},
}


def sales_pipeline(match: dict, start, end, prev_start, prev_end) -> list:
    """Customers sold in the period (and the comparison period) → one document of facets."""
    keep = {"$or": [{"_cur": True}, {"_prev": True}]} if prev_start else {"_cur": True}
    cur_only = {"$match": {"_cur": True}}
    return [
        {"$match": match},
        {"$project": {
            **{f: 1 for f in _FIELDS},
            "_sale_date": SALE_DATE,
            "_stage": _stage_expr(),
        }},
        {"$addFields": {
            "_cur": _in_range("$_sale_date", start, end),
            "_prev": _in_range("$_sale_date", prev_start, prev_end) if prev_start else False,
            "_received": {"$sum": "$received_payments.amount"},
        }},
        {"$match": keep},
        {"$addFields": {"_due": {"$max": [0, {"$subtract": [_COST, "$_received"]}]}}},
        {"$facet": {
            "totals": [cur_only, {"$group": {
                "_id": None,
                "customers": {"$sum": 1},
                "sales_value": {"$sum": _COST},
                "capacity_kw": {"$sum": _KW},
                "panels": {"$sum": {"$ifNull": ["$NO_OF_PANEL", 0]}},
                "received": {"$sum": "$_received"},
                "outstanding": {"$sum": "$_due"},
                "due_customers": {"$sum": {"$cond": [{"$gt": ["$_due", 0]}, 1, 0]}},
                "no_cost_customers": {"$sum": {"$cond": [{"$gt": [_COST, 0]}, 0, 1]}},
                "loan_customers": {"$sum": {"$cond": [{"$in": [{"$ifNull": ["$BANK_LOAN", None]}, [None, ""]]}, 0, 1]}},
            }}],
            "previous": [{"$match": {"_prev": True}}, {"$group": {
                "_id": None,
                "customers": {"$sum": 1},
                "sales_value": {"$sum": _COST},
                "capacity_kw": {"$sum": _KW},
            }}],
            "months": [cur_only, {"$group": {
                "_id": {"$substr": ["$_sale_date", 0, 7]},
                "customers": {"$sum": 1},
                **_MONEY,
            }}, {"$sort": {"_id": 1}}],
            "dealers": [cur_only, *_ranked("DEALER_NAME", TOP_DEALERS, {**_MONEY, "outstanding": {"$sum": "$_due"}})],
            "districts": [cur_only, *_ranked("INSTALLATION_DISTRICT", TOP_DISTRICTS, dict(_MONEY))],
            "stages": [cur_only, {"$group": {"_id": "$_stage", "customers": {"$sum": 1}}}],
            "sizes": [cur_only, {"$group": {"_id": _size_band_expr(), "customers": {"$sum": 1}, "kw": {"$sum": _KW}}}],
            "inverters": [cur_only, *_ranked("INVERTER_MAKE", TOP_EQUIPMENT, skip_blank=True)],
            "panels": [cur_only, *_ranked(
                "PANEL_COMPANY", TOP_EQUIPMENT,
                {"panels": {"$sum": {"$ifNull": ["$NO_OF_PANEL", 0]}}}, skip_blank=True,
            )],
            "banks": [cur_only, *_ranked("BANK_LOAN", TOP_BANKS, skip_blank=True)],
            "outstanding": [
                cur_only,
                {"$match": {"_due": {"$gt": 0}}},
                {"$sort": {"_due": -1, "_id": 1}},
                {"$limit": TOP_OUTSTANDING},
                {"$project": {
                    "name": "$CONSUMER_NAME", "dealer": "$DEALER_NAME", "kw": "$SOLAR_CAPACITY",
                    "cost": "$SYSTEM_COST", "received": "$_received", "due": "$_due",
                }},
            ],
        }},
    ]


def payments_pipeline(match: dict, start, end) -> list:
    """Money received in the period, by the payment's own date, per month.

    Undated payments have no month: they only count when there is no range
    (all time), under the month key None.
    """
    stages = [
        {"$match": {**match, "received_payments.0": {"$exists": True}}},
        {"$project": {"received_payments": 1}},
        {"$unwind": "$received_payments"},
    ]
    if start is not None:
        stages.append({"$match": {"received_payments.date": {"$gte": start.isoformat(), "$lte": end.isoformat()}}})
    stages += [
        {"$group": {
            "_id": {"$substr": [{"$ifNull": ["$received_payments.date", ""]}, 0, 7]},
            "amount": {"$sum": {"$ifNull": ["$received_payments.amount", 0]}},
        }},
        {"$sort": {"_id": 1}},
    ]
    return stages


# ── Shaping the answer ────────────────────────────────────────────────────────

def _kw(x) -> float:
    return round(float(x or 0), 2)


def _rows(docs: list, *fields) -> list:
    out = []
    for d in docs:
        row = {"name": d["_id"] or None, "customers": d.get("customers", 0)}
        for f in fields:
            row[f] = _kw(d.get(f)) if f == "kw" else d.get(f, 0)
        out.append(row)
    return out


def _month_keys(start: date, end: date) -> list:
    keys, d = [], date(start.year, start.month, 1)
    while d <= end:
        keys.append(d.isoformat()[:7])
        d = _add_months(d, 1)
    return keys


def shape(facets: dict, payments: list, start, end, prev_start, prev_end, period: str) -> dict:
    totals = (facets.get("totals") or [{}])[0]
    totals.pop("_id", None)
    totals = {
        "customers": totals.get("customers", 0),
        "sales_value": totals.get("sales_value", 0),
        "capacity_kw": _kw(totals.get("capacity_kw")),
        "panels": totals.get("panels", 0),
        "received": totals.get("received", 0),
        "outstanding": totals.get("outstanding", 0),
        "due_customers": totals.get("due_customers", 0),
        "no_cost_customers": totals.get("no_cost_customers", 0),
        "loan_customers": totals.get("loan_customers", 0),
    }

    previous = None
    if prev_start:
        p = (facets.get("previous") or [{}])[0]
        previous = {
            "customers": p.get("customers", 0),
            "sales_value": p.get("sales_value", 0),
            "capacity_kw": _kw(p.get("capacity_kw")),
        }

    paid_by_month = {d["_id"]: d["amount"] for d in payments if d["_id"]}
    collected = sum(d["amount"] for d in payments)
    sold_by_month = {d["_id"]: d for d in facets.get("months") or [] if d["_id"]}

    # Every month in the range, so gaps show as zero. All-time: the months that have data.
    if start is not None:
        keys = _month_keys(start, end)
    else:
        keys = sorted(set(sold_by_month) | set(paid_by_month))
    months = [{
        "month": k,
        "customers": sold_by_month.get(k, {}).get("customers", 0),
        "value": sold_by_month.get(k, {}).get("value", 0),
        "kw": _kw(sold_by_month.get(k, {}).get("kw")),
        "collected": paid_by_month.get(k, 0),
    } for k in keys]

    stages = {k: 0 for k in ("not_started", "in_progress", "installed", "net_meter", "subsidy")}
    for d in facets.get("stages") or []:
        stages[d["_id"]] = d["customers"]

    band_order = [label for label, _ in SIZE_BANDS] + [f"{SIZE_BANDS[-1][1]}+ kW", "Not set"]
    sizes_found = {d["_id"]: d for d in facets.get("sizes") or []}
    sizes = [
        {"band": b, "customers": sizes_found[b]["customers"], "kw": _kw(sizes_found[b]["kw"])}
        for b in band_order if b in sizes_found
    ]

    return {
        "period": {
            "key": period,
            "from": start.isoformat() if start else None,
            "to": end.isoformat() if end else None,
            "prev_from": prev_start.isoformat() if prev_start else None,
            "prev_to": prev_end.isoformat() if prev_end else None,
        },
        "totals": totals,
        "previous": previous,
        "collected": collected,
        "months": months,
        "dealers": _rows(facets.get("dealers") or [], "value", "kw", "outstanding"),
        "districts": _rows(facets.get("districts") or [], "value", "kw"),
        "stages": stages,
        "sizes": sizes,
        "inverters": _rows(facets.get("inverters") or []),
        "panels": _rows(facets.get("panels") or [], "panels"),
        "banks": _rows(facets.get("banks") or []),
        "outstanding": [{
            "id": str(d["_id"]),
            "name": d.get("name"),
            "dealer": d.get("dealer"),
            "kw": d.get("kw"),
            "cost": d.get("cost") or 0,
            "received": d.get("received") or 0,
            "due": d.get("due") or 0,
        } for d in facets.get("outstanding") or []],
    }


@router.get("/summary")
async def sales_summary(
    period: str = Query(default="fy"),          # month | quarter | fy | last_fy | all | custom
    from_: Optional[str] = Query(default=None, alias="from"),  # custom only, YYYY-MM-DD
    to: Optional[str] = Query(default=None),
    dealer: str = Query(default=""),            # exact dealer name
    district: str = Query(default=""),          # exact district name
    _=Depends(require(P.SALES_VIEW)),
):
    if period not in PERIODS:
        raise HTTPException(status_code=400, detail=f"Unknown period: {period}")
    start, end, prev_start, prev_end = period_range(period, local_today(), from_, to)

    # Only "new" customers that are not on hold (same rule as Request payments):
    # every "old" one — imported or turned old by finishing the work — is left out.
    match = dict(NEW_NOT_ON_HOLD)
    if dealer:
        match["DEALER_NAME"] = dealer
    if district:
        match["INSTALLATION_DISTRICT"] = district

    db = get_db()
    sales_docs, payment_docs = await asyncio.gather(
        db.customers.aggregate(sales_pipeline(match, start, end, prev_start, prev_end)).to_list(length=1),
        db.customers.aggregate(payments_pipeline(match, start, end)).to_list(length=None),
    )
    facets = sales_docs[0] if sales_docs else {}
    return {"success": True, "data": shape(facets, payment_docs, start, end, prev_start, prev_end, period)}
