from fastapi import APIRouter, Depends, Query
from datetime import datetime, timezone

from ..services import activity
from ..core.database import get_db
from ..core.permissions import P, require
from ..models.installation import merge_steps, payment_info
from ..models.catalog import normalize_value as catalog_text
from ..models.inventory import (
    CATEGORIES,
    CATEGORY_STEP,
    CATEGORY_LABEL,
    URGENT_MIN_RECEIVED,
    StockUpdate,
    line_label,
    stock_key,
    _clean,
)

router = APIRouter(prefix="/inventory", tags=["inventory"])


def _spec(type_: str, number) -> str:
    """A customer's stored number as the catalog's text ('3.3 kW', '540') —
    the same text the stock form sends, so demand and stock lines match."""
    if number is None:
        return ""
    try:
        return catalog_text(type_, number)
    except ValueError:
        return ""


def _demand_lines(customer: dict, step_done: dict) -> list:
    """Yield (category, company, spec, qty, done) tuples for one customer.

    Panels and inverters are only counted once their combination is specified
    (otherwise there's nothing to attribute the demand to). `done` reflects that category's install step
    (step_done is keyed by category, not step key).
    """
    lines = []

    # Panels — grouped by company + watt, quantity = number of panels.
    panel_qty = customer.get("NO_OF_PANEL") or 0
    if panel_qty and _clean(customer.get("PANEL_COMPANY")):
        lines.append((
            "panel",
            _clean(customer.get("PANEL_COMPANY")),
            _spec("panel_watt", customer.get("PANEL_WATT")),
            panel_qty,
            step_done["panel"],
        ))

    # Inverter — one per customer, grouped by make + capacity.
    if _clean(customer.get("INVERTER_MAKE")):
        lines.append((
            "inverter",
            _clean(customer.get("INVERTER_MAKE")),
            _spec("inverter_capacity", customer.get("INVERTER_CAPACITY")),
            1,
            step_done["inverter"],
        ))

    return lines


# Customers that can reserve stock (on-hold ones may never go ahead) and the
# fields the inventory needs from them.
DEMAND_QUERY = {"on_hold": None}
DEMAND_FIELDS = {
    "NO_OF_PANEL": 1, "PANEL_COMPANY": 1, "PANEL_WATT": 1,
    "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1,
    "installation_steps": 1, "received_payments.amount": 1,
}


def _customer_demand(c: dict):
    """(lines, received, steps) for one customer: its demand lines, the rupees
    received so far, and its merged installation steps."""
    steps = merge_steps(c.get("installation_steps"))
    status_by_key = {s["key"]: s.get("status") for s in steps}
    step_done = {
        cat: status_by_key.get(step) == "done"
        for cat, step in CATEGORY_STEP.items()
    }
    received = payment_info(c)["received_payment"]
    return _demand_lines(c, step_done), received, steps


async def line_totals(db) -> dict:
    """Per equipment line (category, company, spec): required / urgent /
    consumed demand from customers (on-hold ones left out) plus the base stock
    entered. In stock = base_stock − consumed. Used by the Inventory card and
    the Today page."""
    agg: dict = {}

    def bucket(category, company, spec):
        key = (category, _clean(company), _clean(spec))
        if key not in agg:
            agg[key] = {"required": 0, "urgent": 0, "consumed": 0, "base_stock": 0}
        return agg[key]

    async for c in db.customers.find(DEMAND_QUERY, DEMAND_FIELDS):
        lines, received, _ = _customer_demand(c)
        urgent = received >= URGENT_MIN_RECEIVED
        for category, company, spec, qty, done in lines:
            b = bucket(category, company, spec)
            if done:
                b["consumed"] += qty
            else:
                b["required"] += qty
                if urgent:
                    b["urgent"] += qty

    # Fold in the base stock the user has entered (may include combinations with
    # no current demand — e.g. pre-stocked items).
    async for doc in db.inventory.find({}):
        b = bucket(doc.get("category"), doc.get("company"), doc.get("spec"))
        b["base_stock"] = int(doc.get("stock") or 0)
    return agg


async def stock_on_hand(db) -> dict:
    """{(category, company, spec): units in stock right now}."""
    return {k: v["base_stock"] - v["consumed"] for k, v in (await line_totals(db)).items()}


@router.get("/overview")
async def inventory_overview(_=Depends(require(P.INVENTORY_MANAGE))):
    """Aggregate required vs. available stock for every equipment combination."""
    db = get_db()
    agg = await line_totals(db)

    # Shape into per-category lists.
    grouped = {cat: [] for cat in CATEGORIES}
    for (category, company, spec), v in agg.items():
        if category not in grouped:
            continue
        in_stock = v["base_stock"] - v["consumed"]
        grouped[category].append({
            "category": category,
            "company": company,
            "spec": spec,
            "label": line_label(category, company, spec),
            "required": v["required"],
            "urgent": v["urgent"],
            "consumed": v["consumed"],
            "base_stock": v["base_stock"],
            "in_stock": in_stock,
            # Units to order now: urgent (paid) demand the stock can't cover.
            "shortfall": max(v["urgent"] - in_stock, 0),
        })

    # Sort each category by what to order: biggest shortfall first, then most
    # urgent, then most needed overall, then by name for a stable order.
    for cat in grouped:
        grouped[cat].sort(
            key=lambda r: (-r["shortfall"], -r["urgent"], -r["required"], r["label"].lower())
        )

    categories = [
        {"key": cat, "label": CATEGORY_LABEL[cat], "items": grouped[cat]}
        for cat in CATEGORIES
    ]
    totals = {
        cat: {
            "required": sum(r["required"] for r in grouped[cat]),
            "urgent": sum(r["urgent"] for r in grouped[cat]),
            "in_stock": sum(r["in_stock"] for r in grouped[cat]),
            "shortfall": sum(r["shortfall"] for r in grouped[cat]),
        }
        for cat in CATEGORIES
    }

    return {"success": True, "data": {
        "categories": categories, "totals": totals, "urgent_min_received": URGENT_MIN_RECEIVED,
    }}


@router.put("/stock")
async def set_stock(body: StockUpdate, user=Depends(require(P.INVENTORY_MANAGE))):
    """Upsert the base on-hand stock for one equipment combination."""
    db = get_db()
    key = stock_key(body.category, body.company, body.spec)
    before = await db.inventory.find_one(key, {"stock": 1})
    await db.inventory.update_one(
        key,
        {
            "$set": {
                **key,
                "stock": body.stock,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
        },
        upsert=True,
    )
    old = (before or {}).get("stock")
    if old != body.stock:
        await activity.record("stock_set", user, detail={**key, "from": old, "to": body.stock})
    return {"success": True, "data": {**key, "stock": body.stock}}


@router.get("/line-customers")
async def inventory_line_customers(
    category: str = Query(...),
    company: str = Query(default=""),
    spec: str = Query(default=""),
    _=Depends(require(P.INVENTORY_MANAGE)),
):
    """The customers behind one inventory line's Need: not installed yet for
    that category and not on hold. Urgent ones (paid at least
    URGENT_MIN_RECEIVED) come first, highest paid first; the rest follow, also
    highest paid first. Only what the panel shows is returned — no documents."""
    db = get_db()
    want = (category, _clean(company), _clean(spec))
    fields = {**DEMAND_FIELDS, "CONSUMER_NAME": 1, "DEALER_NAME": 1}
    rows = []
    async for c in db.customers.find(DEMAND_QUERY, fields):
        lines, received, steps = _customer_demand(c)
        qty = sum(
            q for cat, co, sp, q, done in lines
            if not done and (cat, co, sp) == want
        )
        if not qty:
            continue
        rows.append({
            "id": str(c["_id"]),
            "name": c.get("CONSUMER_NAME") or "",
            "dealer": c.get("DEALER_NAME") or None,
            "qty": qty,
            "received": received,
            "urgent": received >= URGENT_MIN_RECEIVED,
            "steps_done": sum(1 for s in steps if s.get("status") == "done"),
            "steps_total": len(steps),
        })
    rows.sort(key=lambda r: (not r["urgent"], -r["received"], r["name"].lower()))
    return {"success": True, "data": {
        "label": line_label(*want),
        "customers": rows,
        "urgent_min_received": URGENT_MIN_RECEIVED,
    }}
