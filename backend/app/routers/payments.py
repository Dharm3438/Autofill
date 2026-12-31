"""Request payments page (admin only — `payments:manage`).

Lists every new customer not on hold, each in one of five cards (payment_row):
not started (no work ticked) → the three stages to ask for money now (see
models/installation.payment_due: structure done → pay their own share so panels
can be ordered; panels installed → own share still due; subsidy received → the
whole balance) → paid up (work started, nothing owed now). Customers without a
system cost sit in the card of their work and are flagged (`cost_set: false`)
for the page's "System cost not set" card. The page groups them by dealer and
builds one WhatsApp message per dealer (stages 1–3 only), so the answer carries
each dealer's mobile number from the dealer list. Only what the page shows is
returned — no customer documents."""
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query

from ..core.database import get_db
from ..core.permissions import P, require
from ..models.customer import NEW_NOT_ON_HOLD
from ..services.fuzzy_search import search_plan, similar_ids, similar_last
from ..services.receipts import is_tally
from ..models.installation import (
    PANELS_STEP,
    PAYMENT_STAGES,
    SUBSIDY_STEP,
    STRUCTURE_STEP,
    customer_subsidy_info,
    merge_steps,
    payment_due,
    payment_info,
)
from ..models.work_rules import Work

router = APIRouter(prefix="/payments", tags=["payments"])

# The page's cards, in order: every customer is in exactly one.
PAYMENT_CARDS = ("not_started", *PAYMENT_STAGES, "paid_up")
# Without a system cost nothing can be worked out: such customers sit in the
# money stage their work has reached, with nothing due.
_STAGE_FOR_WORK = {"structure": "before_panels", "panels": "installed", "subsidy": "balance"}


def _search_fields(c: dict) -> dict:
    """The numbers the page's search box looks in (searched in the browser)."""
    return {
        "consumer_no": c.get("CONSUMER_NO") or None,
        "subsidy_app_no": c.get("SUBSIDY_APP_NO") or None,
        "app_no": c.get("CONSUMER_APP_NO") or None,
    }


def payment_row(c: dict) -> dict:
    """One customer on the Request payments page: their card (`stage`), what is
    due now (0 outside stages 1–3), and the month-tracking numbers."""
    steps = merge_steps(c.get("installation_steps"))
    progress = Work(steps)   # the shared rules (models/work_rules.py)
    if progress.is_done(SUBSIDY_STEP):
        work, work_step = "subsidy", SUBSIDY_STEP
    elif progress.reached(PANELS_STEP):
        work, work_step = "panels", PANELS_STEP
    elif progress.reached(STRUCTURE_STEP):
        work, work_step = "structure", STRUCTURE_STEP
    else:
        work, work_step = "not_started", None
    total = c.get("SYSTEM_COST") or 0
    cost_set = total > 0
    received = payment_info(c)["received_payment"]
    since: Optional[str] = progress.date(work_step) if work_step else None
    subsidy, subsidy_source = customer_subsidy_info(c)
    row = {
        "id": str(c["_id"]),
        "name": c.get("CONSUMER_NAME") or "",
        "phone": c.get("CONSUMER_PHONE") or None,
        "type": c.get("INSTALLATION_TYPE") or None,
        "dealer": c.get("DEALER_NAME") or None,
        "kw": c.get("SOLAR_CAPACITY"),
        # The registered date (portal date): the page filters by month / range on it.
        "registered": c.get("REGISTERED_DATE"),
        **_search_fields(c),
        "work": work,
        "cost_set": cost_set,
        "total": total if cost_set else None,
        "received": received,
        # What is left of the whole price (subsidy part included); None without a cost.
        "balance": max(total - received, 0) if cost_set else None,
        "subsidy": subsidy,
        # Where the subsidy figure comes from: portal / kw / commercial.
        "subsidy_source": subsidy_source,
        "stage": "not_started",
        "due": 0,
        "target": total if cost_set else None,
        "since": since,
        "subsidy_pending": False,
    }
    if work == "not_started":
        return row
    if not cost_set:
        row["stage"] = _STAGE_FOR_WORK[work]
        return row
    due = payment_due(c, steps)
    if due:
        row.update(due)
    else:
        row["stage"] = "paid_up"
    return row


# What the printout adds to a row (`/due?details=true`): the system and every
# payment, so the dealer sheets can list them by date. Not sent to the page
# itself, which only needs the totals.
DETAIL_FIELDS = {
    "INSTALLATION_CITY": 1, "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1,
    "PANEL_COMPANY": 1, "PANEL_WATT": 1, "NO_OF_PANEL": 1,
    **{f"received_payments.{k}": 1 for k in (
        "date", "mode", "cheque_no", "cheque_bank", "receipt_no", "source", "tally_ref",
        "tally.voucher", "tally.no")},
}


def payment_details(c: dict) -> dict:
    """The printout's extra fields for one customer: system + payments (by date,
    then entry order; undated ones first, as the oldest)."""
    entries = []
    for i, e in enumerate(c.get("received_payments") or []):
        tally = e.get("tally") or {}
        entries.append((e.get("date") or "", i, {
            "date": e.get("date") or None,
            "amount": e.get("amount") or 0,
            "mode": e.get("mode") or None,
            "cheque_no": e.get("cheque_no") or None,
            "cheque_bank": e.get("cheque_bank") or None,
            "receipt_no": e.get("receipt_no") or None,
            # "Journal 264" for a payment brought in from Tally, else None.
            "tally": (" ".join(str(x) for x in (tally.get("voucher"), tally.get("no")) if x) or "Tally")
            if is_tally(e) else None,
        }))
    entries.sort(key=lambda t: (t[0], t[1]))
    return {
        "city": c.get("INSTALLATION_CITY") or None,
        "inverter_make": c.get("INVERTER_MAKE") or None,
        "inverter_kw": c.get("INVERTER_CAPACITY"),
        "panel_company": c.get("PANEL_COMPANY") or None,
        "panel_watt": c.get("PANEL_WATT"),
        "panels": c.get("NO_OF_PANEL"),
        "payments": [t[2] for t in entries],
    }


@router.get("/due")
async def payments_due(
    details: bool = Query(default=False),   # the printout: + system and every payment
    _=Depends(require(P.PAYMENTS_MANAGE)),
):
    db = get_db()
    # Every "new" customer not on hold (same rule as Sales): every "old" one is
    # left out. Each lands in exactly one card (payment_row), so the cards of a
    # month add up to that month's registrations.
    fields = {
        "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "DEALER_NAME": 1, "SOLAR_CAPACITY": 1,
        "SYSTEM_COST": 1, "received_payments.amount": 1, "installation_steps": 1,
        "portal.subsidy_amount": 1, "INSTALLATION_TYPE": 1, "REGISTERED_DATE": 1,
        "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "CONSUMER_APP_NO": 1,
        **(DETAIL_FIELDS if details else {}),
    }
    rows = [
        {**payment_row(c), **(payment_details(c) if details else {})}
        async for c in db.customers.find(dict(NEW_NOT_ON_HOLD), fields)
    ]
    rows.sort(key=lambda r: (-r["due"], r["name"].lower()))
    owing = [r for r in rows if r["due"] > 0]

    # Per dealer: amount + count per stage (customers who owe now), and the
    # dealer's mobile number. Dealers with nobody owing are listed too (zeros),
    # so the page can show their other customers.
    phones = {}
    async for d in db.catalog_items.find({"type": "dealer"}, {"value": 1, "phone": 1}):
        phones[d["value"]] = d.get("phone")
    dealers: dict = {}
    for r in rows:
        dealers.setdefault(r["dealer"], {
            "dealer": r["dealer"], "phone": phones.get(r["dealer"]) if r["dealer"] else None,
            "total": 0, "count": 0,
            "stages": {s: {"due": 0, "count": 0} for s in PAYMENT_STAGES},
        })
    for r in owing:
        d = dealers[r["dealer"]]
        d["total"] += r["due"]
        d["count"] += 1
        d["stages"][r["stage"]]["due"] += r["due"]
        d["stages"][r["stage"]]["count"] += 1
    dealer_rows = sorted(
        dealers.values(),
        key=lambda d: (d["dealer"] is None, -d["total"], (d["dealer"] or "").lower()),
    )

    # Every card: how many customers and how much is due now in it.
    stages = {s: {"due": 0, "count": 0} for s in PAYMENT_CARDS}
    for r in rows:
        stages[r["stage"]]["due"] += r["due"]
        stages[r["stage"]]["count"] += 1

    return {"success": True, "data": {
        "customers": rows,
        "dealers": dealer_rows,
        "stages": stages,
        "no_cost": sum(1 for r in rows if not r["cost_set"]),
        "total_due": sum(r["due"] for r in owing),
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
    every = c.get("received_payments") or []
    # Received counts refunds / cheque bounces from Tally (negative) too.
    received = sum(e.get("amount") or 0 for e in every)
    entries = [e for e in every if (e.get("amount") or 0) > 0]
    total = c.get("SYSTEM_COST") or 0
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
        "type": c.get("INSTALLATION_TYPE") or None,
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
        # Payments whose receipt was neither sent nor printed (Tally payments have
        # no receipt here: Tally already has the voucher).
        "unsent": sum(1 for e in entries if not is_tally(e)
                      and not e.get("receipt_sent_at") and not e.get("receipt_printed_at")),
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
    db = get_db()
    plan = await search_plan(db.customers, search)
    query = plan.filter if search.strip() else dict(NEW_NOT_ON_HOLD)
    fields = {
        "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "CONSUMER_NO": 1, "DEALER_NAME": 1,
        "SOLAR_CAPACITY": 1, "SYSTEM_COST": 1, "customer_category": 1, "on_hold": 1, "INSTALLATION_TYPE": 1,
        "received_payments.amount": 1, "received_payments.date": 1, "received_payments.receipt_no": 1,
        "received_payments.receipt_sent_at": 1, "received_payments.receipt_printed_at": 1,
        "received_payments.source": 1, "received_payments.tally_ref": 1,
    }
    rows = [receipt_row(c) async for c in db.customers.find(query, fields)]
    counts = {f: sum(1 for r in rows if _matches(r, f)) for f in RECEIPT_FILTERS}
    rows = [r for r in rows if _matches(r, filter)]
    rows.sort(key=lambda r: r["name"].lower())
    rows.sort(key=lambda r: (r["last_payment"] or {}).get("date") or "", reverse=True)
    rows.sort(key=lambda r: r["last_payment"] is None)
    # A search lists the exact matches first, then similar spellings (marked).
    rows = similar_last(rows, await similar_ids(db.customers, query, plan))
    return {"success": True, "data": {
        "customers": rows[:RECEIPT_LIST_LIMIT],
        "total": len(rows),
        "counts": counts,
    }}
