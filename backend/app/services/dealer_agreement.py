"""The dealers' "agreement pending" WhatsApp list: every customer whose portal application is at
Upload Agreement, per dealer. The new portal rule removes applications whose agreement is not
uploaded in time, so the dealer collects an Aadhaar card copy + a clean signature on white paper
from each customer, sends them to the office, and follows up with us until it is uploaded.

Pure logic (no database, no PDF): `build_agreement_updates(customers, dealers, today)`.

Who is on it (the caller reads NEW_NOT_ON_HOLD + portal_stage "agreement"), in two sections:
  • send     — we still need the Aadhaar + signature from the dealer.
  • received — already signed through our link (`signing_status` "signed"): nothing to send,
               the office uploads it; listed so the dealer can see it is being done.
Each oldest first: days since the portal date (else the registered date). Red past
`LATE_DAYS`, amber from `WARN_DAYS`. Customers without a dealer are counted as `no_dealer`.
"""
from datetime import date

from .dealer_update import dealer_key, days_since, system_text

SECTIONS = ("send", "received")
LATE_DAYS = 30
WARN_DAYS = 15

FIELDS = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "INSTALLATION_CITY": 1, "DEALER_NAME": 1,
    "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "SOLAR_CAPACITY": 1, "PANEL_COMPANY": 1, "PANEL_WATT": 1,
    "NO_OF_PANEL": 1, "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1, "SUBSIDY_APP_DATE": 1,
    "REGISTERED_DATE": 1, "BANK_LOAN": 1, "NAME_CHANGE": 1, "signing_status": 1, "portal_stage": 1,
}


def agreement_row(c: dict, today: date):
    """(section, row) for one customer, or None when they are not at Upload Agreement."""
    if c.get("portal_stage") != "agreement":
        return None
    since = c.get("SUBSIDY_APP_DATE") or c.get("REGISTERED_DATE")
    section = "received" if c.get("signing_status") == "signed" else "send"
    return section, {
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
    """{"dealers": [{dealer, phone, sections: {send, received}, count, received, late, oldest}],
    "no_dealer": n}. `count` = still to send. Dealers with the most still to send first."""
    known = {dealer_key(d.get("value")): d for d in dealers}
    by_dealer: dict = {}
    no_dealer = 0
    for c in customers:
        placed = agreement_row(c, today)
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
        sections = {s: _sort(entry["rows"][s]) for s in SECTIONS}
        send = sections["send"]
        out.append({
            "dealer": item.get("value") or entry["name"],
            "phone": item.get("phone"),
            "sections": sections,
            "count": len(send),
            "received": len(sections["received"]),
            "late": sum(1 for r in send if (r["days"] or 0) > LATE_DAYS),
            "oldest": max((r["days"] or 0 for r in send), default=0),
        })
    out.sort(key=lambda d: (-d["count"], -d["late"], d["dealer"].lower()))
    return {"dealers": out, "no_dealer": no_dealer}


def agreement_values(update: dict, today: date) -> list:
    """The template's {{1}}…{{4}}: dealer, date, customers still to send, of them past 30 days."""
    return [update["dealer"], today.strftime("%d-%m-%Y"), str(update["count"]), str(update["late"])]


def agreement_figures(update: dict) -> dict:
    return {"count": update["count"], "received": update["received"], "late": update["late"],
            "oldest": update["oldest"]}
