from fastapi import APIRouter, Depends
from datetime import date
from typing import Optional

from ..core.database import get_db
from ..core.localtime import local_today
from ..core.permissions import P, has_perm, require
from ..models.work_rules import IMPLIED_BY, Work
from ..models.installation import customer_subsidy, merge_steps
from ..models.catalog import normalize_value as catalog_text
from ..models.inventory import (
    CATEGORIES,
    CATEGORY_STEP,
    line_label,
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


def _done(step: str) -> dict:
    return {"$elemMatch": {"key": step, "status": "done"}}


# Customers whose units are required now (build_orders makes the final call):
# not on hold (they may never go ahead), structure done, and panels or inverter
# still to fit. Filtered in MongoDB so only those few leave the database, not
# every customer.
DEMAND_QUERY = {
    "on_hold": None,
    # Structure reached: ticked, or a later step that proves it (work_rules.IMPLIED_BY).
    "installation_steps": {"$elemMatch": {"key": {"$in": ["structure", *sorted(IMPLIED_BY["structure"])]},
                                          "status": "done"}},
    "$nor": [{"installation_steps": {"$all": [_done(step) for step in CATEGORY_STEP.values()]}}],
}
DEMAND_FIELDS = {
    "NO_OF_PANEL": 1, "PANEL_COMPANY": 1, "PANEL_WATT": 1,
    "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1,
    "installation_steps": 1,
}
ORDER_FIELDS = {**DEMAND_FIELDS, "CONSUMER_NAME": 1, "DEALER_NAME": 1, "INSTALLATION_CITY": 1, "INSTALLATION_TYPE": 1}
# Read only for payments users (the money column).
MONEY_FIELDS = {"SYSTEM_COST": 1, "SOLAR_CAPACITY": 1, "received_payments.amount": 1,
                "portal.subsidy_amount": 1, "INSTALLATION_TYPE": 1}


def money(c: dict) -> dict:
    """A customer's payment figures for the tab (payments users only).

    total = SYSTEM_COST (None when not set), received = every payment (Tally
    negatives included), balance = total − received, own_due = what is still
    owed of their own share (total − subsidy) — the money the Today page wants
    in before the panels go up. balance / own_due are None without a cost."""
    total = c.get("SYSTEM_COST") or None
    received = sum(e.get("amount") or 0 for e in c.get("received_payments") or [])
    if not total:
        return {"total": None, "received": received, "balance": None, "own_due": None, "subsidy": None}
    subsidy = customer_subsidy(c)
    return {
        "total": total, "received": received, "subsidy": subsidy,
        "balance": total - received,
        "own_due": max(total - subsidy - received, 0),
    }


def _customer_demand(c: dict):
    """(lines, steps) for one customer: its demand lines and merged steps."""
    steps = merge_steps(c.get("installation_steps"))
    work = Work(steps)   # the shared rules: a later tick proves the earlier work
    step_done = {cat: work.reached(step) for cat, step in CATEGORY_STEP.items()}
    return _demand_lines(c, step_done), steps


def _days(since: Optional[str], today: date) -> Optional[int]:
    try:
        return (today - date.fromisoformat(since)).days if since else None
    except ValueError:
        return None


def build_orders(customers: list, today: date, show_money: bool = False) -> dict:
    """The Inventory & Orders tab, from customer documents (on-hold ones already
    left out). Pure, so tests call it directly.

    No stock is kept. Required = panels / inverters for customers whose
    structure is done and whose panels / inverter step isn't; payments play no
    part in what is required. Marking the step done takes the customer (and
    their units) off. With show_money each customer also carries `pay` (see
    money()), shown beside them; it never changes who is listed."""
    lines: dict = {}
    waiting = []
    for c in customers:
        demand, steps = _customer_demand(c)
        work = Work(steps)
        if not work.reached("structure"):
            continue
        open_lines = [(cat, co, sp, qty) for cat, co, sp, qty, done in demand if not done]
        missing = [cat for cat, step in CATEGORY_STEP.items()
                   if not work.reached(step) and not any(l[0] == cat for l in open_lines)]
        if not open_lines and not missing:
            continue
        for cat, co, sp, qty in open_lines:
            b = lines.setdefault((cat, co, sp), {"need": 0, "customers": 0})
            b["need"] += qty
            b["customers"] += 1
        since = work.date("structure")
        w = {
            "id": str(c["_id"]), "name": c.get("CONSUMER_NAME") or "",
            "type": c.get("INSTALLATION_TYPE") or None,
            "town": c.get("INSTALLATION_CITY") or None, "dealer": c.get("DEALER_NAME") or None,
            "structure_on": since, "wait": _days(since, today),
            "panel": None, "inverter": None, "missing": missing,
        }
        for cat, co, sp, qty in open_lines:
            w[cat] = {"label": line_label(cat, co, sp), "qty": qty}
        if show_money:
            w["pay"] = money(c)
        waiting.append(w)

    # Longest waiting first (no date last), then by name.
    waiting.sort(key=lambda w: (w["wait"] is None, -(w["wait"] or 0), w["name"].lower()))
    out_lines = [{"category": k[0], "company": k[1], "spec": k[2], "label": line_label(*k), **v}
                 for k, v in lines.items() if k[0] in CATEGORIES]
    out_lines.sort(key=lambda r: (CATEGORIES.index(r["category"]), -r["need"], r["label"].lower()))
    return {
        "today": today.isoformat(),
        "lines": out_lines,
        "customers": waiting,
        "totals": {cat: sum(r["need"] for r in out_lines if r["category"] == cat) for cat in CATEGORIES},
        "waiting": len(waiting),
        "show_money": show_money,
    }


@router.get("/orders")
async def inventory_orders(user=Depends(require(P.INVENTORY_MANAGE))):
    """The Today page's Inventory & Orders tab (admin): panels / inverters
    required by customers whose structure is done, and who needs what (with
    each one's payments for payments:manage users)."""
    db = get_db()
    show_money = has_perm(user, P.PAYMENTS_MANAGE)
    fields = {**ORDER_FIELDS, **MONEY_FIELDS} if show_money else ORDER_FIELDS
    customers = [c async for c in db.customers.find(DEMAND_QUERY, fields)]
    return {"success": True, "data": build_orders(customers, local_today(), show_money=show_money)}
