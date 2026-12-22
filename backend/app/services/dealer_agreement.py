"""The dealers' "agreement pending" WhatsApp list: every customer whose portal application is at
Upload Agreement, per dealer. The new portal rule removes applications whose agreement is not
uploaded in time, so the dealer collects an Aadhaar card copy + a clean signature on white paper
from each customer, sends them to the office, and follows up with us until it is uploaded.

Pure logic (no database, no PDF): `build_agreement_updates(customers, dealers, today)`.

Who is on it: every customer at Upload Agreement (the caller reads NEW_NOT_ON_HOLD +
portal_stage "agreement"), one list — what the dealer already sent us is not tracked in the app,
so the dealer checks with the office; a customer leaves the list once the portal stage moves on.
Oldest first: days since the portal date (else the registered date). Red past `LATE_DAYS`,
amber from `WARN_DAYS`. Customers without a dealer are counted as `no_dealer`.
"""
from datetime import date

from .dealer_update import dealer_key, days_since, system_text

LATE_DAYS = 30
WARN_DAYS = 15

FIELDS = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "INSTALLATION_CITY": 1, "DEALER_NAME": 1,
    "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "SOLAR_CAPACITY": 1, "PANEL_COMPANY": 1, "PANEL_WATT": 1,
    "NO_OF_PANEL": 1, "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1, "SUBSIDY_APP_DATE": 1,
    "REGISTERED_DATE": 1, "BANK_LOAN": 1, "NAME_CHANGE": 1, "portal_stage": 1,
}


def agreement_row(c: dict, today: date):
    """The customer's row, or None when they are not at Upload Agreement."""
    if c.get("portal_stage") != "agreement":
        return None
    since = c.get("SUBSIDY_APP_DATE") or c.get("REGISTERED_DATE")
    return {
        "id": str(c.get("_id", "")),
        "name": (c.get("CONSUMER_NAME") or "").strip() or "(no name)",
        "city": c.get("INSTALLATION_CITY") or "",
        "phone": c.get("CONSUMER_PHONE") or "",
        "consumer_no": c.get("CONSUMER_NO") or "",
        "app_no": c.get("SUBSIDY_APP_NO") or "",
        "system": system_text(c),
        "portal_date": since,
        "days": days_since(since, today),
        "bank_loan": c.get("BANK_LOAN"),
        "name_change": bool(c.get("NAME_CHANGE")),
    }


def _sort(rows):
    return sorted(rows, key=lambda r: (r["days"] is None, -(r["days"] or 0), r["name"].lower()))


def build_agreement_updates(customers, dealers: list, today: date) -> dict:
    """{"dealers": [{dealer, phone, rows, count, late, oldest}], "no_dealer": n}; dealers with the
    most customers pending first."""
    known = {dealer_key(d.get("value")): d for d in dealers}
    by_dealer: dict = {}
    no_dealer = 0
    for c in customers:
        row = agreement_row(c, today)
        if not row:
            continue
        key = dealer_key(c.get("DEALER_NAME"))
        if not key:
            no_dealer += 1
            continue
        by_dealer.setdefault(key, {"name": c["DEALER_NAME"].strip(), "rows": []})["rows"].append(row)

    out = []
    for key, entry in by_dealer.items():
        item = known.get(key) or {}
        rows = _sort(entry["rows"])
        out.append({
            "dealer": item.get("value") or entry["name"],
            "phone": item.get("phone"),
            "rows": rows,
            "count": len(rows),
            "late": sum(1 for r in rows if (r["days"] or 0) > LATE_DAYS),
            "oldest": max((r["days"] or 0 for r in rows), default=0),
        })
    out.sort(key=lambda d: (-d["count"], -d["late"], d["dealer"].lower()))
    return {"dealers": out, "no_dealer": no_dealer}


def agreement_values(update: dict, today: date) -> list:
    """The template's {{1}}…{{4}}: dealer, date, customers pending, of them past 30 days."""
    return [update["dealer"], today.strftime("%d-%m-%Y"), str(update["count"]), str(update["late"])]


def agreement_figures(update: dict) -> dict:
    return {"count": update["count"], "late": update["late"], "oldest": update["oldest"]}
