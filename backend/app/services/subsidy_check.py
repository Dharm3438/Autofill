"""
Subsidy check (admin, `subsidy:check`): which subsidies came in that the app
hasn't ticked yet.

The portal shows "3 subsidies disbursed today" but not whose. Its MIS export
(Vendor_My_Applications_List_*.csv, the same file scripts/import_portal.py
reads) has a "Subsidy Disbursed Date" per application, so the Subsidy check
page uploads it and `compare` sorts every line against the customers:

  new       disbursed on the portal, Subsidy Received not ticked here → to tick
  awaited   the application list already says "(Disbursed)" but the MIS, which
            lags some days, has no date yet, not ticked here → to tick
  already   disbursed and ticked here (counted; a different date → `look`)
  coming    "Subsidy Disbursal" or verified on the portal, no money yet: the
            admin checks these on the portal by hand (Came / Not yet)
  dated     ticked here before the portal's date was known (step source
            AWAITED_SOURCE) and this MIS has the date → the router fills it in
  look      needs a person: disbursed but no customer matches, ticked here but
            the portal shows no disbursal, the two dates differ, or the date is
            still missing DATE_OVERDUE_DAYS after the tick

The Portal page takes the MIS export and the portal's application list
(My_Applications_List.xlsx: fewer columns, but its "Status" is up to date and
says Return / Redeemed / Disbursed) in one upload; `read_portal_file` tells
them apart and `combine` joins them per application: the status from the list,
dates, amounts and loans from the MIS.

Matching is the portal import's: consumer-number digits first (stored numbers
may carry "-U2"), then the portal application number (SUBSIDY_APP_NO).
Pure functions only; routers/subsidy_check.py reads the file and writes.
"""
import csv
import io
import re
import zipfile
from datetime import date

from ..core.localtime import local_today
from ..models.customer import customer_type
from ..models.installation import SUBSIDY_STEP, payment_info
from ..models.portal_stage import split_status
from . import portal_mis

# "Done by" on a Subsidy Received tick made from this page.
PORTAL_MIS_BY = "Portal MIS"
# ... and on one made before the portal's date was known: the admin saw it on the
# portal, or only the application list says Disbursed. Its step source is
# AWAITED_SOURCE until a later MIS brings the date (work_steps.portal_date).
PORTAL_BY = "Portal"
AWAITED_SOURCE = "portal_check"
# A date still missing this many days after such a tick needs a look.
DATE_OVERDUE_DAYS = 10
# Portal status that means the subsidy is on its way (the last stage).
COMING_STATUS = "subsidy disbursal"

CUSTOMER_FIELDS = {
    "CONSUMER_NAME": 1, "CONSUMER_NO": 1, "SUBSIDY_APP_NO": 1, "DEALER_NAME": 1, "SOLAR_CAPACITY": 1,
    "INSTALLATION_TYPE": 1, "INSTALLATION_CITY": 1, "customer_category": 1, "on_hold": 1, "installation_steps": 1,
}


class NotMisFile(ValueError):
    """The upload isn't the portal's MIS export (or its application list)."""


# The application list's columns (our key → header).
LIST_HEADERS = {
    "app_no": "Application Number",
    "consumer_no": "Consumer Number",
    "name": "Consumer Name",
    "status": "Status",
    "circle": "Circle Name",
    "division": "Division Name",
    "sub_division": "Sub Division Name",
    "reverification": "Reverification",
    "duplicate": "Duplicate Sr. No.",
}
LIST_SIGNATURE = ("Application Number", "Consumer Number", "Status")
WRONG_FILE = ("This isn't a portal file. Upload the MIS export (“Vendor My Applications List”, .csv) "
              "and/or the application list (“My Applications List”, .xlsx).")


def _table(data: bytes, filename: str = "") -> list[list]:
    """The file's rows: an .xlsx (first sheet) or a CSV."""
    if data[:2] == b"PK" or filename.lower().endswith((".xlsx", ".xlsm")):
        import openpyxl
        import warnings
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore")   # the portal's xlsx has no default style
                wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        except (zipfile.BadZipFile, OSError, KeyError, ValueError):
            raise NotMisFile(WRONG_FILE)
        try:
            return [["" if v is None else str(v) for v in r] for r in wb.worksheets[0].iter_rows(values_only=True)]
        finally:
            wb.close()
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("cp1252", errors="replace")
    return list(csv.reader(io.StringIO(text)))


def _yes(value) -> bool:
    return str(value or "").strip().lower() in ("yes", "y")


def read_list(rows: list[list]) -> list[dict]:
    """The application list's lines (header in one of the first rows)."""
    at = next((i for i, r in enumerate(rows[:10]) if all(h in [str(c).strip() for c in r] for h in LIST_SIGNATURE)),
              None)
    if at is None:
        raise NotMisFile(WRONG_FILE)
    header = [str(h).strip() for h in rows[at]]
    ix = {k: header.index(col) for k, col in LIST_HEADERS.items() if col in header}
    out = []
    for r in rows[at + 1:]:
        cell = lambda k: (r[ix[k]] if k in ix and ix[k] < len(r) else "")  # noqa: E731
        app_no = portal_mis.text(cell("app_no"))
        if not app_no and not portal_mis.text(cell("consumer_no")):
            continue
        status, sub = split_status(cell("status"))
        out.append({
            "consumer_no": consumer_digits(cell("consumer_no")) or None,
            "app_no": app_no,
            "name": portal_mis.text(cell("name")),
            "status": status, "sub_status": sub,
            "circle": portal_mis.text(cell("circle")), "division": portal_mis.text(cell("division")),
            "sub_division": portal_mis.text(cell("sub_division")),
            "reverification": _yes(cell("reverification")), "duplicate": _yes(cell("duplicate")),
        })
    return out


def read_portal_file(data: bytes, filename: str = "") -> tuple[str, list[dict]]:
    """("mis", MIS lines) or ("list", application-list lines); NotMisFile otherwise."""
    rows = _table(data, filename)
    header = [str(h).strip() for h in rows[0]] if rows else []
    if portal_mis.is_mis(header):
        return "mis", read_mis(data)
    return "list", read_list(rows)


def combine(mis: list[dict] | None, listed: list[dict] | None) -> list[dict]:
    """One line per application: the MIS line (dates, amount, every column in
    `mis`) with the list's up-to-date status over it (`list`). A list line the
    MIS doesn't have stands alone (no dates); with no list, the MIS as it is."""
    if not listed:
        return [{**ln, "list": None} for ln in mis or []]
    by_app = {app_no_key(ln["app_no"]): ln for ln in listed if ln["app_no"]}
    by_no = {}
    for ln in listed:
        if ln["consumer_no"]:
            by_no.setdefault(ln["consumer_no"], ln)
    out, used = [], set()
    for ln in mis or []:
        hit = by_app.get(app_no_key(ln["app_no"])) or (by_no.get(ln["consumer_no"]) if ln["consumer_no"] else None)
        if hit is not None and id(hit) in used:
            hit = None
        if hit is not None:
            used.add(id(hit))
            out.append({**ln, "status": hit["status"] or ln["status"], "mis_status": ln["status"], "list": hit})
        else:
            out.append({**ln, "list": None})
    for ln in listed:
        if id(ln) not in used:
            out.append({"consumer_no": ln["consumer_no"], "app_no": ln["app_no"], "name": ln["name"],
                        "status": ln["status"], "amount": None, "verified_on": None, "disbursed_on": None,
                        "mis": None, "list": ln})
    return out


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


# What the day-wise sheet reads of a customer.
SHEET_FIELDS = {"CONSUMER_NAME": 1, "DEALER_NAME": 1, "SOLAR_CAPACITY": 1, "INSTALLATION_CITY": 1, "SYSTEM_COST": 1,
                "received_payments.amount": 1, "installation_steps": 1, "portal.subsidy_amount": 1}


def sheet_row(c: dict) -> dict:
    """One customer on the day-wise sheet of subsidies received: the portal's
    amount (None = it never gave one; never an estimate) and what they still
    owe us (None = no system cost yet)."""
    step = _subsidy_step(c)
    pay = payment_info(c)
    return {
        "customer_id": str(c["_id"]), "name": c.get("CONSUMER_NAME"), "city": c.get("INSTALLATION_CITY"),
        "kw": c.get("SOLAR_CAPACITY"), "dealer": c.get("DEALER_NAME"),
        "date": step.get("completed_date"), "date_awaited": step.get("source") == AWAITED_SOURCE,
        "amount": (c.get("portal") or {}).get("subsidy_amount") or None,
        "balance": None if pay["payment_status"] == "no_cost" else pay["remaining_payment"],
    }


def pick_customer(candidates: list[dict], app_no) -> dict | None:
    """Whose portal line it is when a consumer number is on more than one
    customer (the same person as Residential and as Commercial): the one with
    the line's application number, else the Residential one. So a Commercial
    customer sharing the number is matched only by its own application number."""
    key = app_no_key(app_no)
    if key:
        for c in candidates:
            if app_no_key(c.get("SUBSIDY_APP_NO")) == key:
                return c
    return min(candidates, key=lambda c: customer_type(c.get("INSTALLATION_TYPE")) == "Commercial", default=None)


def match_all(lines: list[dict], customers: list[dict]) -> list[tuple]:
    """Every line as (line, customer, how), in file order; how = "consumer_no" /
    "app_no" (what matched), "second" (another line of a customer matched
    already) or None (no customer here)."""
    by_no, by_app = {}, {}
    for c in customers:
        if d := consumer_digits(c.get("CONSUMER_NO")):
            by_no.setdefault(d, []).append(c)
        if k := app_no_key(c.get("SUBSIDY_APP_NO")):
            by_app.setdefault(k, c)
    out, seen = [], set()
    for ln in lines:
        c, how = pick_customer(by_no.get(ln["consumer_no"] or "", []), ln["app_no"]), "consumer_no"
        if c is None:
            c, how = by_app.get(app_no_key(ln["app_no"])), "app_no"
        if c is None:
            how = None
        elif c["_id"] in seen:
            how = "second"
        else:
            seen.add(c["_id"])
        out.append((ln, c, how))
    return out


def match(lines: list[dict], customers: list[dict]) -> list[tuple]:
    """Each MIS line with its customer (None when none matches), in file order.
    Two lines for one customer: the first wins, the second is left out."""
    return [(ln, c) for ln, c, how in match_all(lines, customers) if how != "second"]


def _list_disbursed(ln: dict) -> bool:
    """The application list says the money was sent: "Subsidy Disbursal (Disbursed)"."""
    lst = ln.get("list") or {}
    return ((lst.get("status") or "").strip().lower() == COMING_STATUS
            and (lst.get("sub_status") or "").strip().lower() == "disbursed")


def _overdue(step: dict, today: date) -> bool:
    try:
        return (today - date.fromisoformat((step.get("ticked_at") or "")[:10])).days > DATE_OVERDUE_DAYS
    except ValueError:
        return False


def compare(lines: list[dict], customers: list[dict], today: date | None = None) -> dict:
    """Sort the MIS lines against the customers (see the module docstring).
    Returns {counts, new, awaited, coming, dated, look}; `new` newest date
    first, `coming` waiting longest first."""
    today = today or local_today()
    new, awaited, coming, dated, look = [], [], [], [], []
    already = disbursed = date_awaited = 0
    for ln, c in match(lines, customers):
        portal = {"portal_name": ln["name"], "portal_consumer_no": ln["consumer_no"],
                  "portal_app_no": ln["app_no"], "amount": ln["amount"]}
        step = _subsidy_step(c) if c else {}
        ticked = step.get("status") == "done"
        waits = ticked and step.get("source") == AWAITED_SOURCE
        if portal["amount"] is None and c is not None:
            portal["amount"] = (c.get("portal") or {}).get("subsidy_amount") or None
        if ln["disbursed_on"]:
            disbursed += 1
            if c is None:
                look.append({"kind": "not_in_app", **portal, "date": ln["disbursed_on"]})
            elif not ticked:
                new.append({**_person(c), **portal, "date": ln["disbursed_on"]})
            elif waits:
                already += 1
                dated.append({**_person(c), **portal, "date": ln["disbursed_on"],
                              "our_date": step.get("completed_date")})
            else:
                already += 1
                ours = step.get("completed_date")
                if ours and ours != ln["disbursed_on"]:
                    look.append({"kind": "date_differs", **_person(c), **portal,
                                 "date": ln["disbursed_on"], "our_date": ours})
        elif waits:
            if _overdue(step, today):
                look.append({"kind": "date_overdue", **_person(c), **portal, "date": None,
                             "our_date": step.get("completed_date"), "status": ln["status"]})
            else:
                date_awaited += 1
        elif _list_disbursed(ln):
            disbursed += 1
            if c is None:
                look.append({"kind": "not_in_app", **portal, "date": None, "status": ln["status"]})
            elif ticked:
                already += 1
            else:
                awaited.append({**_person(c), **portal, "date": None, "verified_on": ln["verified_on"]})
        elif c is not None and ticked:
            look.append({"kind": "not_disbursed", **_person(c), **portal, "date": None,
                         "our_date": step.get("completed_date"), "status": ln["status"]})
        elif (ln["status"] or "").lower().startswith(COMING_STATUS) or ln["verified_on"]:
            coming.append({**(_person(c) if c else {"customer_id": None, "name": ln["name"]}), **portal,
                           "status": ln["status"], "verified_on": ln["verified_on"]})

    new.sort(key=lambda r: (r["date"], r["name"] or ""), reverse=True)
    awaited.sort(key=lambda r: r["name"] or "")
    coming.sort(key=lambda r: (r.get("verified_on") or "9999", r["name"] or ""))
    return {
        "counts": {"lines": len(lines), "disbursed": disbursed, "already": already, "new": len(new),
                   "new_amount": sum(r["amount"] or 0 for r in new), "awaited": len(awaited),
                   "date_awaited": date_awaited, "coming": len(coming), "look": len(look)},
        "new": new, "awaited": awaited, "coming": coming, "dated": dated, "look": look,
    }
