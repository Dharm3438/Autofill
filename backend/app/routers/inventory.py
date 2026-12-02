from fastapi import APIRouter, Depends
from datetime import date, datetime, timezone
from typing import Optional

from ..services import activity
from ..core.database import get_db
from ..core.localtime import local_today
from ..core.permissions import P, require
from ..models.installation import merge_steps
from ..models.catalog import normalize_value as catalog_text
from ..models.inventory import (
    CATEGORIES,
    CATEGORY_STEP,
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
    "installation_steps": 1,
}
ORDER_FIELDS = {**DEMAND_FIELDS, "CONSUMER_NAME": 1, "DEALER_NAME": 1, "INSTALLATION_CITY": 1}


def _customer_demand(c: dict):
    """(lines, steps) for one customer: its demand lines and merged steps."""
    steps = merge_steps(c.get("installation_steps"))
    status_by_key = {s["key"]: s.get("status") for s in steps}
    step_done = {
        cat: status_by_key.get(step) == "done"
        for cat, step in CATEGORY_STEP.items()
    }
    return _demand_lines(c, step_done), steps


async def _base_stock(db) -> dict:
    """{(category, company, spec): units entered as stock}."""
    return {
        (doc.get("category"), _clean(doc.get("company")), _clean(doc.get("spec"))): int(doc.get("stock") or 0)
        async for doc in db.inventory.find({})
    }


async def stock_on_hand(db) -> dict:
    """{(category, company, spec): units in stock right now} = entered stock −
    units of customers (not on hold) whose step is done. Used by the Today page."""
    left = dict(await _base_stock(db))
    async for c in db.customers.find(DEMAND_QUERY, DEMAND_FIELDS):
        lines, _ = _customer_demand(c)
        for category, company, spec, qty, done in lines:
            if done:
                key = (category, company, spec)
                left[key] = left.get(key, 0) - qty
    return left


def _days(since: Optional[str], today: date) -> Optional[int]:
    try:
        return (today - date.fromisoformat(since)).days if since else None
    except ValueError:
        return None


def build_orders(customers: list, base_stock: dict, today: date) -> dict:
    """The Inventory & Orders tab, from customer documents (on-hold ones already
    left out) and the entered stock. Pure, so tests call it directly.

    Need = units for customers whose structure is done and whose panels /
    inverter aren't installed; payments play no part. Stock is handed out to
    the longest-waiting of them first, which gives each customer's status."""
    lines: dict = {}

    def line(key):
        if key not in lines:
            lines[key] = {"base_stock": 0, "consumed": 0, "need": 0, "later": 0, "customers": 0}
        return lines[key]

    for key, units in base_stock.items():
        line(key)["base_stock"] = units

    waiting = []
    for c in customers:
        demand, steps = _customer_demand(c)
        structure = next((s for s in steps if s["key"] == "structure"), {})
        structure_up = structure.get("status") == "done"
        open_lines = []
        for category, company, spec, qty, done in demand:
            b = line((category, company, spec))
            if done:
                b["consumed"] += qty
            elif structure_up:
                b["need"] += qty
                b["customers"] += 1
                open_lines.append((category, company, spec, qty))
            else:
                b["later"] += qty
        if not structure_up:
            continue
        done_steps = {s["key"] for s in steps if s.get("status") == "done"}
        missing = [cat for cat, step in CATEGORY_STEP.items()
                   if step not in done_steps and not any(l[0] == cat for l in open_lines)]
        if not open_lines and not missing:
            continue
        since = structure.get("completed_date") or None
        waiting.append({
            "id": str(c["_id"]), "name": c.get("CONSUMER_NAME") or "",
            "town": c.get("INSTALLATION_CITY") or None, "dealer": c.get("DEALER_NAME") or None,
            "structure_on": since, "wait": _days(since, today),
            "_open": open_lines, "missing": missing,
        })

    for b in lines.values():
        b["in_stock"] = b["base_stock"] - b["consumed"]
        b["order"] = max(b["need"] - max(b["in_stock"], 0), 0)

    # Longest waiting first (no date last), then by name.
    waiting.sort(key=lambda w: (w["wait"] is None, -(w["wait"] or 0), w["name"].lower()))
    left = {k: max(b["in_stock"], 0) for k, b in lines.items()}
    for w in waiting:
        w["panel"] = w["inverter"] = None
        for category, company, spec, qty in w.pop("_open"):
            key = (category, company, spec)
            covered = left.get(key, 0) >= qty
            if covered:
                left[key] -= qty
            w[category] = {"label": line_label(*key), "qty": qty, "in_stock": covered}
        short = [cat for cat in CATEGORIES if w[cat] and not w[cat]["in_stock"]]
        w["status"] = ("order_both" if len(short) == 2 else f"order_{short[0]}" if short
                       else "details_missing" if w["missing"] else "in_stock")

    out_lines = [{
        "category": k[0], "company": k[1], "spec": k[2], "label": line_label(*k),
        "base_stock": b["base_stock"], "consumed": b["consumed"], "in_stock": b["in_stock"],
        "need": b["need"], "later": b["later"], "order": b["order"], "customers": b["customers"],
    } for k, b in lines.items() if k[0] in CATEGORIES]
    out_lines.sort(key=lambda r: (CATEGORIES.index(r["category"]), -r["order"], -r["need"], r["label"].lower()))
    totals = {cat: {
        "order": sum(r["order"] for r in out_lines if r["category"] == cat),
        "short_lines": sum(1 for r in out_lines if r["category"] == cat and r["order"]),
    } for cat in CATEGORIES}
    return {
        "today": today.isoformat(),
        "lines": out_lines,
        "customers": waiting,
        "totals": totals,
        "waiting": len(waiting),
        "covered": sum(1 for w in waiting if w["status"] == "in_stock"),
    }


@router.get("/orders")
async def inventory_orders(_=Depends(require(P.INVENTORY_MANAGE))):
    """The Today page's Inventory & Orders tab (admin): what to order for
    customers whose structure is done, who needs what, and the stock."""
    db = get_db()
    customers = [c async for c in db.customers.find(DEMAND_QUERY, ORDER_FIELDS)]
    return {"success": True, "data": build_orders(customers, await _base_stock(db), local_today())}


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
