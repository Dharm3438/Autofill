"""
Subsidy check (admin, `subsidy:check`): which subsidies came in that the app
hasn't ticked yet.

The portal shows "3 subsidies disbursed today" but not whose. Its MIS export
(Vendor_My_Applications_List_*.csv, the same file scripts/import_portal.py
reads) has a "Subsidy Disbursed Date" per application, so the Subsidy check
page uploads it and `compare` sorts every line against the customers:

  new       disbursed on the portal, Subsidy Received not ticked here → to tick
  already   disbursed and ticked here (counted; a different date → `look`)
  coming    "Subsidy Disbursal" or verified on the portal, no money yet
  look      needs a person: disbursed but no customer matches, ticked here but
            the portal shows no disbursal, or the two dates differ

Matching is the portal import's: consumer-number digits first (stored numbers
may carry "-U2"), then the portal application number (SUBSIDY_APP_NO).
Pure functions only; routers/subsidy_check.py reads the file and writes.
"""
import csv
import io
import re

from ..models.installation import SUBSIDY_STEP
from . import portal_mis

# "Done by" on a Subsidy Received tick made from this page.
PORTAL_MIS_BY = "Portal MIS"
# Portal status that means the subsidy is on its way (the last stage).
COMING_STATUS = "subsidy disbursal"

CUSTOMER_FIELDS = {
    "CONSUMER_NAME": 1, "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "DEALER_NAME": 1, "SOLAR_CAPACITY": 1,
    "INSTALLATION_CITY": 1, "customer_category": 1, "on_hold": 1, "installation_steps": 1,
}


class NotMisFile(ValueError):
    """The upload isn't the portal's MIS export."""


def consumer_digits(value) -> str:
    """The consumer number's leading digits: "'119762079493-U2" → '119762079493'."""
    m = re.match(r"\s*'?\s*(\d+)", str(value or ""))
    return m.group(1) if m else ""


def app_no_key(value) -> str:
    """'NP/178016/2023' and 'np-178016-2023' compare equal."""
    return re.sub(r"[^0-9A-Z]", "", str(value or "").upper())


def read_mis(data: bytes) -> list[dict]:
    """The CSV's lines as {consumer_no, app_no, name, status, amount,
    disbursed_on, verified_on}. NotMisFile for anything else."""
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("cp1252", errors="replace")
    rows = list(csv.reader(io.StringIO(text)))
    header = [h.strip() for h in rows[0]] if rows else []
    if not portal_mis.is_mis(header):
        raise NotMisFile("This isn't the portal's MIS export. Download “Vendor My Applications List” "
                         "(the .csv) from the portal and upload that file.")
    need = ("app_no", "consumer_no", "name", "status", "subsidy_amount",
            "subsidy_verified_on", "subsidy_disbursed_on")
    missing = [portal_mis.MIS_HEADERS[k] for k in need if portal_mis.MIS_HEADERS[k] not in header]
    if missing:
        raise NotMisFile(f"The file has no column {', '.join(missing)}. Is it the full MIS export?")
    ix = {k: header.index(portal_mis.MIS_HEADERS[k]) for k in need}
    out = []
    for r in rows[1:]:
        if not any(str(v).strip() for v in r):
            continue
        cell = lambda k: r[ix[k]] if ix[k] < len(r) else ""  # noqa: E731
        values = dict(zip(header, r))
        out.append({
            "consumer_no": consumer_digits(cell("consumer_no")) or None,
            "app_no": portal_mis.text(cell("app_no")),
            "name": portal_mis.text(cell("name")),
            "status": portal_mis.text(cell("status")),
            "amount": portal_mis.whole(cell("subsidy_amount")) or None,
            "verified_on": portal_mis.mis_date(cell("subsidy_verified_on")),
            "disbursed_on": portal_mis.mis_date(cell("subsidy_disbursed_on")),
            # Every MIS column under our keys, for the status sync (services/portal_status.py).
            "mis": {k: values.get(col) for k, col in portal_mis.MIS_HEADERS.items()},
        })
    return out


def _subsidy_step(customer: dict) -> dict:
    return next((s for s in customer.get("installation_steps") or []
                 if isinstance(s, dict) and s.get("key") == SUBSIDY_STEP), {})


def _person(c: dict) -> dict:
    hold = c.get("on_hold")
    return {
        "customer_id": str(c["_id"]),
        "name": c.get("CONSUMER_NAME"),
        "consumer_no": c.get("CONSUMER_NO"),
        "subsidy_app_no": c.get("SUBSIDY_APP_NO"),
        "dealer": c.get("DEALER_NAME"),
        "kw": c.get("SOLAR_CAPACITY"),
        "city": c.get("INSTALLATION_CITY"),
        "category": c.get("customer_category") or "new",
        "on_hold": bool(hold),
    }


def match(lines: list[dict], customers: list[dict]) -> list[tuple]:
    """Each MIS line with its customer (None when none matches), in file order.
    Two lines for one customer: the first wins, the second is left out."""
    by_no, by_app = {}, {}
    for c in customers:
        if d := consumer_digits(c.get("CONSUMER_NO")):
            by_no.setdefault(d, c)
        if k := app_no_key(c.get("SUBSIDY_APP_NO")):
            by_app.setdefault(k, c)
    out, seen = [], set()
    for ln in lines:
        c = by_no.get(ln["consumer_no"] or "") or by_app.get(app_no_key(ln["app_no"]))
        if c is not None:
            if c["_id"] in seen:
                continue
            seen.add(c["_id"])
        out.append((ln, c))
    return out


def compare(lines: list[dict], customers: list[dict]) -> dict:
    """Sort the MIS lines against the customers (see the module docstring).
    Returns {counts, new, coming, look}; `new` and `coming` newest date first."""
    new, coming, look = [], [], []
    already = disbursed = 0
    for ln, c in match(lines, customers):
        portal = {"portal_name": ln["name"], "portal_consumer_no": ln["consumer_no"],
                  "portal_app_no": ln["app_no"], "amount": ln["amount"]}
        step = _subsidy_step(c) if c else {}
        ticked = step.get("status") == "done"
        if ln["disbursed_on"]:
            disbursed += 1
            if c is None:
                look.append({"kind": "not_in_app", **portal, "date": ln["disbursed_on"]})
            elif not ticked:
                new.append({**_person(c), **portal, "date": ln["disbursed_on"]})
            else:
                already += 1
                ours = step.get("completed_date")
                if ours and ours != ln["disbursed_on"]:
                    look.append({"kind": "date_differs", **_person(c), **portal,
                                 "date": ln["disbursed_on"], "our_date": ours})
        elif c is not None and ticked:
            look.append({"kind": "not_disbursed", **_person(c), **portal, "date": None,
                         "our_date": step.get("completed_date"), "status": ln["status"]})
        elif (ln["status"] or "").lower().startswith(COMING_STATUS) or ln["verified_on"]:
            coming.append({**(_person(c) if c else {"customer_id": None, "name": ln["name"]}), **portal,
                           "status": ln["status"], "verified_on": ln["verified_on"]})

    new.sort(key=lambda r: (r["date"], r["name"] or ""), reverse=True)
    coming.sort(key=lambda r: r.get("verified_on") or "", reverse=True)
    return {
        "counts": {"lines": len(lines), "disbursed": disbursed, "already": already, "new": len(new),
                   "new_amount": sum(r["amount"] or 0 for r in new), "coming": len(coming),
                   "look": len(look)},
        "new": new, "coming": coming, "look": look,
    }
