"""Request payments page (admin only — `payments:manage`).

Lists every customer to ask for money now, in three stages (see
models/installation.payment_due): structure done → pay their own share so panels
can be ordered; panels installed → own share still due; subsidy received →
the whole balance. The page groups them by dealer and builds one WhatsApp
message per dealer, so the answer carries each dealer's mobile number from the
dealer list. Only what the page shows is returned — no customer documents."""
from fastapi import APIRouter, Depends, HTTPException, Query

from ..core.database import get_db
from ..core.permissions import P, require
from ..models.customer import NEW_NOT_ON_HOLD, search_query
from ..models.installation import (
    PANELS_STEP,
    PAYMENT_STAGES,
    SUBSIDY_STEP,
    STRUCTURE_STEP,
    WIRING_STEP,
    merge_steps,
    payment_due,
)

router = APIRouter(prefix="/payments", tags=["payments"])


def _search_fields(c: dict) -> dict:
    """The numbers the Request payments search box looks in (besides name / phone)."""
    return {
        "consumer_no": c.get("CONSUMER_NO") or None,
        "subsidy_app_no": c.get("SUBSIDY_APP_NO") or None,
        "app_no": c.get("CONSUMER_APP_NO") or None,
    }


@router.get("/due")
async def payments_due(_=Depends(require(P.PAYMENTS_MANAGE))):
    db = get_db()
    # Only customers with at least the structure done can owe anything yet.
    # Only "new" customers that are not on hold (same rule as Sales): every
    # "old" one is left out. Those without a system cost can't be worked out:
    # they are listed apart (no_cost) so the office can set the cost.
    query = {
        **NEW_NOT_ON_HOLD,
        "installation_steps": {"$elemMatch": {
            "key": {"$in": [STRUCTURE_STEP, WIRING_STEP, PANELS_STEP, SUBSIDY_STEP]}, "status": "done",
        }},
    }
    fields = {
        "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "DEALER_NAME": 1, "SOLAR_CAPACITY": 1,
        "SYSTEM_COST": 1, "received_payments.amount": 1, "installation_steps": 1,
        "portal.subsidy_amount": 1, "REGISTERED_DATE": 1,
        # Only for the page's search box (filters in the browser).
        "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "CONSUMER_APP_NO": 1,
    }
    customers, no_cost = [], []
    async for c in db.customers.find(query, fields):
        steps = merge_steps(c.get("installation_steps"))
        if not (c.get("SYSTEM_COST") or 0) > 0:
            done = {s["key"] for s in steps if s.get("status") == "done"}
            no_cost.append({
                "id": str(c["_id"]),
                "name": c.get("CONSUMER_NAME") or "",
                "phone": c.get("CONSUMER_PHONE") or None,
                **_search_fields(c),
                "dealer": c.get("DEALER_NAME") or None,
                "kw": c.get("SOLAR_CAPACITY"),
                "registered": c.get("REGISTERED_DATE"),
                # How far the work is: the stage they'd be asked for money in.
                "work": "subsidy" if SUBSIDY_STEP in done else "panels" if PANELS_STEP in done else "structure",
                "received": sum(e.get("amount") or 0 for e in c.get("received_payments") or []),
            })
            continue
        due = payment_due(c, steps)
        if not due:
            continue
        customers.append({
            "id": str(c["_id"]),
            "name": c.get("CONSUMER_NAME") or "",
            "phone": c.get("CONSUMER_PHONE") or None,
            **_search_fields(c),
            "dealer": c.get("DEALER_NAME") or None,
            "kw": c.get("SOLAR_CAPACITY"),
            # The registered date (portal date): the page filters by month / range on it.
            "registered": c.get("REGISTERED_DATE"),
            **due,
        })
    customers.sort(key=lambda r: (-r["due"], r["name"].lower()))
    no_cost.sort(key=lambda r: ((r["registered"] or ""), r["name"].lower()), reverse=True)

    # Per dealer: amount + count per stage, and the dealer's mobile number.
    phones = {}
    async for d in db.catalog_items.find({"type": "dealer"}, {"value": 1, "phone": 1}):
        phones[d["value"]] = d.get("phone")
    dealers: dict = {}
    for r in customers:
        d = dealers.setdefault(r["dealer"], {
            "dealer": r["dealer"], "phone": phones.get(r["dealer"]) if r["dealer"] else None,
            "total": 0, "count": 0,
            "stages": {s: {"due": 0, "count": 0} for s in PAYMENT_STAGES},
        })
        d["total"] += r["due"]
        d["count"] += 1
        d["stages"][r["stage"]]["due"] += r["due"]
        d["stages"][r["stage"]]["count"] += 1
    dealer_rows = sorted(
        dealers.values(),
        key=lambda d: (d["dealer"] is None, -d["total"], (d["dealer"] or "").lower()),
    )

    stages = {s: {"due": 0, "count": 0} for s in PAYMENT_STAGES}
    for r in customers:
        stages[r["stage"]]["due"] += r["due"]
        stages[r["stage"]]["count"] += 1

    return {"success": True, "data": {
        "customers": customers,
        "no_cost": no_cost,
        "dealers": dealer_rows,
        "stages": stages,
        "total_due": sum(r["due"] for r in customers),
    }}


# ── Payment Receipt window (Dashboard) ────────────────────────────────────────
RECEIPT_FILTERS = ("all", "due", "unsent", "paid")
RECEIPT_LIST_LIMIT = 100


def _last_payment(entries: list):
    """The latest payment (by date, then entry order); undated ones count as oldest."""
    best, best_key = None, None
    for i, e in enumerate(entries):
        if not (e.get("amount") or 0) > 0:
            continue
        key = (e.get("date") or "", i)
        if best_key is None or key > best_key:
            best, best_key = e, key
    return best


def receipt_row(c: dict) -> dict:
    """One customer in the Payment Receipt window's list."""
    entries = [e for e in (c.get("received_payments") or []) if (e.get("amount") or 0) > 0]
    total = c.get("SYSTEM_COST") or 0
    received = sum(e.get("amount") or 0 for e in entries)
    last = _last_payment(entries)
    if c.get("on_hold"):
        group = "on_hold"
    elif c.get("customer_category") == "old":
        group = "old"
    else:
        group = "new"
    return {
        "id": str(c["_id"]),
        "name": c.get("CONSUMER_NAME") or "",
        "phone": c.get("CONSUMER_PHONE") or None,
        "consumer_no": c.get("CONSUMER_NO") or None,
        "dealer": c.get("DEALER_NAME") or None,
        "kw": c.get("SOLAR_CAPACITY"),
        "group": group,
        "total": total or None,
        "received": received,
        "balance": max(total - received, 0) if total > 0 else None,
        "last_payment": {
            "amount": last.get("amount"), "date": last.get("date"),
            "receipt_no": last.get("receipt_no"),
            "sent_at": last.get("receipt_sent_at"), "printed_at": last.get("receipt_printed_at"),
        } if last else None,
        # Payments whose receipt was neither sent nor printed.
        "unsent": sum(1 for e in entries if not e.get("receipt_sent_at") and not e.get("receipt_printed_at")),
    }


def _matches(row: dict, flt: str) -> bool:
    if flt == "due":
        return (row["balance"] or 0) > 0
    if flt == "unsent":
        return row["unsent"] > 0
    if flt == "paid":
        return row["total"] is not None and row["balance"] == 0
    return True


@router.get("/receipts")
async def receipt_customers(
    search: str = Query(default=""),
    filter: str = Query(default="all"),   # all | due | unsent | paid
    _=Depends(require(P.PAYMENTS_MANAGE)),
):
    """Customers for the Payment Receipt window: new customers not on hold
    (same rule as this page); a search looks at everyone, like Installations,
    so a late payment from an old or on-hold customer can still be recorded.
    Latest payment first, customers without a payment last. Each filter's
    count is returned for the chips; at most RECEIPT_LIST_LIMIT rows."""
    if filter not in RECEIPT_FILTERS:
        raise HTTPException(status_code=400, detail=f"Unknown filter: {filter}")
    query = search_query(search) if search.strip() else dict(NEW_NOT_ON_HOLD)
    fields = {
        "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "CONSUMER_NO": 1, "DEALER_NAME": 1,
        "SOLAR_CAPACITY": 1, "SYSTEM_COST": 1, "customer_category": 1, "on_hold": 1,
        "received_payments.amount": 1, "received_payments.date": 1, "received_payments.receipt_no": 1,
        "received_payments.receipt_sent_at": 1, "received_payments.receipt_printed_at": 1,
    }
    rows = [receipt_row(c) async for c in get_db().customers.find(query, fields)]
    counts = {f: sum(1 for r in rows if _matches(r, f)) for f in RECEIPT_FILTERS}
    rows = [r for r in rows if _matches(r, filter)]
    rows.sort(key=lambda r: r["name"].lower())
    rows.sort(key=lambda r: (r["last_payment"] or {}).get("date") or "", reverse=True)
    rows.sort(key=lambda r: r["last_payment"] is None)
    return {"success": True, "data": {
        "customers": rows[:RECEIPT_LIST_LIMIT],
        "total": len(rows),
        "counts": counts,
    }}
