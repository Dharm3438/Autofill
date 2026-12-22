"""The dealers' daily WhatsApp update: who is waiting on money, per dealer.

Pure logic (no database, no PDF): `build_dealer_updates(customers, dealers, today)`.

Each dealer gets two sections, oldest first (days since the portal date):
  • panels      — the structure is up, the panels are not in: the work waits on the customer's
                  own share, so these come first.
  • not_started — no site work yet: review and collect so the work can start.
Customers left out: on hold and "old" ones (the caller reads NEW_NOT_ON_HOLD, like Request
payments), panels already in (the office finishes the rest), subsidy received, no dealer.

"To collect" = own share − received, never below 0. Own share = SYSTEM_COST − subsidy
(`customer_subsidy`: the portal's amount, else by kW, ₹0 for Commercial) — the same amount the
Today page waits for before the panels go. No SYSTEM_COST = "cost not set" (counted, no amount).
"""
from datetime import date

from ..models.installation import PANELS_STEP, STRUCTURE_STEP, SUBSIDY_STEP, customer_subsidy, payment_info
from ..models.work_rules import Work
from .formatting import fmt_number

SECTIONS = ("panels", "not_started")
LATE_DAYS = 30     # past this many days since the portal date: red, counted in the message
WARN_DAYS = 15     # amber from here

# What the builder reads from each customer (the caller's projection).
FIELDS = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "INSTALLATION_CITY": 1, "DEALER_NAME": 1,
    "SOLAR_CAPACITY": 1, "PANEL_COMPANY": 1, "PANEL_WATT": 1, "NO_OF_PANEL": 1,
    "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1, "SYSTEM_COST": 1, "INSTALLATION_TYPE": 1,
    "received_payments.amount": 1, "portal.subsidy_amount": 1, "SUBSIDY_APP_DATE": 1,
    "REGISTERED_DATE": 1, "BANK_LOAN": 1, "portal_found": 1, "installation_steps": 1,
}


def dealer_key(name) -> str:
    return (name or "").strip().lower()


def system_text(c: dict) -> str:
    """'3 kW · Waaree 550 W × 6 · UTL 3 kW' (parts not set are left out)."""
    parts = []
    if c.get("SOLAR_CAPACITY"):
        parts.append(f"{fmt_number(c['SOLAR_CAPACITY'])} kW")
    panel = " ".join(str(x) for x in (c.get("PANEL_COMPANY"),) if x)
    if c.get("PANEL_WATT"):
        panel = f"{panel} {fmt_number(c['PANEL_WATT'])} W".strip()
    if c.get("NO_OF_PANEL"):
        panel = f"{panel} x {c['NO_OF_PANEL']}".strip()
    if panel:
        parts.append(panel)
    inverter = " ".join(x for x in (c.get("INVERTER_MAKE"),
                                     f"{fmt_number(c['INVERTER_CAPACITY'])} kW" if c.get("INVERTER_CAPACITY") else None) if x)
    if inverter:
        parts.append(inverter)
    return " · ".join(parts)


def days_since(iso, today: date):
    try:
        return (today - date.fromisoformat(str(iso)[:10])).days if iso else None
    except ValueError:
        return None


def customer_row(c: dict, today: date):
    """(section, row) for one customer, or None when they don't belong on the sheet."""
    work = Work(c.get("installation_steps") or [])
    if work.is_done(SUBSIDY_STEP) or work.reached(PANELS_STEP):
        return None
    section = "panels" if work.reached(STRUCTURE_STEP) else "not_started"
    total = c.get("SYSTEM_COST") or 0
    received = payment_info(c)["received_payment"]
    subsidy = customer_subsidy(c)  # still to come: nobody on the sheet has Subsidy Received
    own_share = max(total - subsidy, 0) if total > 0 else None
    return section, {
        "id": str(c.get("_id", "")),
        "name": (c.get("CONSUMER_NAME") or "").strip() or "(no name)",
        "city": c.get("INSTALLATION_CITY") or "",
        "phone": c.get("CONSUMER_PHONE") or "",
        "system": system_text(c),
        "portal_date": c.get("SUBSIDY_APP_DATE"),
        "registered": c.get("REGISTERED_DATE"),
        "days": days_since(c.get("SUBSIDY_APP_DATE"), today),
        "on_portal": bool(c.get("portal_found")),
        "received": received,
        "subsidy": subsidy,
        "own_share": own_share,
        "to_collect": max(own_share - received, 0) if own_share is not None else None,
        "bank_loan": c.get("BANK_LOAN"),
        "inverter_done": work.reached("inverter"),
    }


def sort_rows(rows: list) -> list:
    """Most days first; no portal date last, oldest registered first."""
    return sorted(rows, key=lambda r: (
        r["days"] is None, -(r["days"] or 0), r["registered"] or "9999", r["name"].lower()))


def section_totals(rows: list) -> dict:
    return {
        "count": len(rows),
        "to_collect": sum(r["to_collect"] or 0 for r in rows),
        "received": sum(r["received"] for r in rows),
        "subsidy": sum(r["subsidy"] for r in rows),
        "late": sum(1 for r in rows if (r["days"] or 0) > LATE_DAYS),
        "no_cost": sum(1 for r in rows if r["own_share"] is None),
    }


def build_dealer_updates(customers, dealers: list, today: date) -> dict:
    """`customers`: NEW_NOT_ON_HOLD customers (FIELDS). `dealers`: catalog dealer items
    ({value, phone, active}). Answers {"dealers": [...], "no_dealer": n}, dealers with someone
    on the sheet, most to collect first. Each: {dealer, phone, sections: {panels, not_started},
    totals: {panels, not_started}, late}."""
    known = {dealer_key(d.get("value")): d for d in dealers}
    by_dealer: dict = {}
    no_dealer = 0
    for c in customers:
        placed = customer_row(c, today)
        if not placed:
            continue
        key = dealer_key(c.get("DEALER_NAME"))
        if not key:
            no_dealer += 1
            continue
        section, row = placed
        entry = by_dealer.setdefault(key, {"name": c["DEALER_NAME"].strip(), "rows": {s: [] for s in SECTIONS}})
        entry["rows"][section].append(row)

    out = []
    for key, entry in by_dealer.items():
        item = known.get(key) or {}
        sections = {s: sort_rows(entry["rows"][s]) for s in SECTIONS}
        totals = {s: section_totals(sections[s]) for s in SECTIONS}
        out.append({
            "dealer": item.get("value") or entry["name"],
            "phone": item.get("phone"),
            "sections": sections,
            "totals": totals,
            "late": totals["panels"]["late"] + totals["not_started"]["late"],
            "to_collect": totals["panels"]["to_collect"] + totals["not_started"]["to_collect"],
        })
    out.sort(key=lambda d: (-d["to_collect"], d["dealer"].lower()))
    return {"dealers": out, "no_dealer": no_dealer}


def message_values(update: dict, today: date) -> list:
    """The template's {{1}}…{{7}}: dealer, date, panels count + amount, not started count +
    amount, customers past 30 days. Amounts in Indian grouping, without the ₹ (the template has it)."""
    from .formatting import fmt_inr
    t = update["totals"]
    return [
        update["dealer"],
        today.strftime("%d-%m-%Y"),
        str(t["panels"]["count"]), fmt_inr(t["panels"]["to_collect"]),
        str(t["not_started"]["count"]), fmt_inr(t["not_started"]["to_collect"]),
        str(update["late"]),
    ]
