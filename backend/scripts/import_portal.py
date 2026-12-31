"""
Add the government portal's lists to the app. Two files are understood (told
apart by their columns); each fills what it has, so import them one after the other:

  • My_Applications_List.xlsx — the plain application list. Has real mobile numbers.
  • Vendor_My_Applications_List_*.csv (the "MIS" export) — equipment, every
    portal date, loan, subsidy amount, panel serials; mobile/email are masked.
    What it writes where: see scripts/portal_mis.py.

Every portal row becomes a customer unless it is already in the app. Run from
backend/ with the venv active (needs `pip install openpyxl`):

    # 1. Dry run: writes a report, changes nothing. Read the report.
    python scripts/import_portal.py run --file C:\\path\\Vendor_My_Applications_List.csv --as <admin username> --dry-run

    # 2. The real run: takes a full database backup first (every collection,
    #    users included), then asks you to type IMPORT.
    python scripts/import_portal.py run --file C:\\path\\Vendor_My_Applications_List.csv --as <admin username>

    # Undo one run (removes the customers it added and clears what it filled in):
    python scripts/import_portal.py undo --batch portal-20261129-170000

Steps (the "category" column of the report):
  new — portal status "Upload Agreement (Pending)" or "Installation (Pending)":
        everything is tracked; all 15 installation steps start pending.
  old — every other status (installed before the app): the first 14 steps are
        marked done (no date, done by "Portal import"); "Subsidy Received" is
        done only when the status is "Subsidy Disbursal (Disbursed)".
Customer type (customer_category) is "new" for a pending status or a portal
date on or after NEW_FROM (1 April 2026), else "old" (models/customer.py).

Is it already in the app? A row matches a customer when the consumer number's
digits match (the app often stores a suffix: "119762079493-U2" matches
119762079493), the portal application number matches, or the mobile matches.
  • Matched rows are never overwritten: only empty fields are filled (subsidy
    portal app no/date, app date, capacity, district, city, mobile; from the MIS
    also address, sanctioned capacity, panel/inverter details, loan bank), the
    portal details (and the MIS loan) are refreshed, and checklist steps that are
    done but have no date get the portal's date. Steps are never ticked or un-ticked.
    Customers already in the app are "new" (tagged once on 2026-11-29; one
    still untagged is tagged new here). The portal status only decides old/new
    for the customers this script adds.
  • Matched, but the name, mobile or consumer number differs → still matched,
    and listed on the report's "Needs review" sheet to fix by hand.
  • Number and mobile point at two different customers, or the mobile is shared
    by several customers → nothing is done; listed on "Needs review".

Imported customers carry `import_batch`, so the edit form doesn't demand the
required fields the portal list doesn't have (address, Aadhaar, equipment, cost…).
Fill those in when you have them; nothing is invented.

The report (an .xlsx under backups/, which is gitignored: it holds customer
data) has sheets: Summary, To add, Already in app, Needs review, Data problems,
Region not mapped. Nothing on "Data problems" is changed by the import: fix by hand.
"""
import argparse
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(BACKEND_DIR / "scripts"))

from app.models.catalog import normalize_value, value_key  # noqa: E402
from app.models.customer import NEW_FROM, CustomerCreate, customer_type, derived_fields, registered_date  # noqa: E402
from app.models.installation import INSTALLATION_STEPS, compute_installation_date  # noqa: E402
from app.models.portal_stage import stage_of  # noqa: E402
from app.services.catalog_rules import Catalog  # noqa: E402
from app.services.subsidy_check import pick_customer  # noqa: E402

import portal_mis  # noqa: E402
from portal_mis import KEEP_WHEN_BLANK, merge_portal  # noqa: E402,F401

# Compared without the list's "(Pending)" suffix (the MIS file has none).
NEW_STATUSES = {"Upload Agreement", "Installation"}
SUBSIDY_DONE_STATUSES = {"Subsidy Disbursal (Disbursed)"}
SUBSIDY_STEP = "subsidy_received"
IMPORTED_BY = "Portal import"

HEADERS = {
    "app_no": "Application Number",
    "circle": "Circle Name",
    "division": "Division Name",
    "sub_division": "Sub Division Name",
    "consumer_no": "Consumer Number",
    "name": "Consumer Name",
    "phone": "Mobile No.",
    "capacity": "Proposed Capacity (kWp)",
    "status": "Status",
    "submitted_on": "Submitted On",
    "reverification": "Reverification",
    "duplicate": "Duplicate Sr. No.",
}

# Portal sub division → (district, city). Cities are the talukas used by the
# app's dropdowns (models/catalog.py DISTRICT_CITIES); districts outside that
# list are added to the dropdown, like a value typed on the customer form.
SUB_DIVISIONS = {
    "Chalisgaon U": ("Jalgaon", "Chalisgaon"),
    "Chalisgaon R-I": ("Jalgaon", "Chalisgaon"),
    "Chalisgaon R-II": ("Jalgaon", "Chalisgaon"),
    "Chalisgaon R-III": ("Jalgaon", "Chalisgaon"),
    "Pachora 1": ("Jalgaon", "Pachora"),
    "Pachora 2": ("Jalgaon", "Pachora"),
    "Nagardeola": ("Jalgaon", "Pachora"),
    "Bhadgaon": ("Jalgaon", "Bhadgaon"),
    "Pahur": ("Jalgaon", "Jamner"),
    "Chopda I": ("Jalgaon", "Chopda"),
    "Earandol": ("Jalgaon", "Erandol"),
    "Jalgaon R": ("Jalgaon", "Jalgaon"),
    "Chawani": ("Chhatrapati Sambhajinagar", "Chhatrapati Sambhajinagar"),
    "Chikalthana": ("Chhatrapati Sambhajinagar", "Chhatrapati Sambhajinagar"),
    "Garkheda": ("Chhatrapati Sambhajinagar", "Chhatrapati Sambhajinagar"),
    "Chhatrapati Sambhaji Nagar Rural I": ("Chhatrapati Sambhajinagar", "Chhatrapati Sambhajinagar"),
    "Chhatrapati Sambhaji Nagar Rural II": ("Chhatrapati Sambhajinagar", "Chhatrapati Sambhajinagar"),
    "Pishor Sub Division": ("Chhatrapati Sambhajinagar", "Kannad"),
    "AJANTHA(R) S/SN": ("Chhatrapati Sambhajinagar", "Sillod"),
    "Dhule Rural": ("Dhule", "Dhule"),
    "Deopur": ("Dhule", "Dhule"),
    "Dhule Urban - I": ("Dhule", "Dhule"),
    "BADNAPUR": ("Jalna", "Badnapur"),
    "RSD Jalna": ("Jalna", "Jalna"),
    "USD Jalna": ("Jalna", "Jalna"),
    "Malegaon U II Sdn": ("Nashik", "Malegaon"),
    "Malegaon U IV Sdn": ("Nashik", "Malegaon"),
    "CCOM Subdivision": ("Nashik", "Nashik"),
    "Nandurbar Urban": ("Nandurbar", "Nandurbar"),
    "Shrigonda": ("Ahilyanagar", "Shrigonda"),
    "Kharalwadi Sdn": ("Pune", "Pimpri-Chinchwad"),
    "DS S/D NO.3 ABOHAR": ("Fazilka", "Abohar"),
}

# Fields a matched customer gets from the portal only when they're empty.
FILL_IF_EMPTY = ("SUBSIDY_APP_NO", "SUBSIDY_APP_DATE", "CONSUMER_APP_DATE", "SOLAR_CAPACITY",
                 "INSTALLATION_DISTRICT", "INSTALLATION_CITY", "CONSUMER_PHONE",
                 # From the MIS file only:
                 "CONSUMER_ADDRESS", "SANCTIONED_CAPACITY", "PANEL_COMPANY", "PANEL_WATT", "NO_OF_PANEL",
                 "INVERTER_MAKE", "INVERTER_CAPACITY", "BANK_LOAN")
# Filling any of these changes the calculated fields (panel total, guarantees).
DERIVED_INPUTS = {"PANEL_WATT", "NO_OF_PANEL", "PANEL_COMPANY", "INVERTER_MAKE",
                  "SUBSIDY_APP_DATE", "CONSUMER_APP_DATE"}  # the last two feed REGISTERED_DATE
# Which customer field each dropdown list feeds (for the MIS equipment items).
LIST_FIELD = {"panel_company": "PANEL_COMPANY", "inverter_make": "INVERTER_MAKE",
              "panel_watt": "PANEL_WATT", "inverter_capacity": "INVERTER_CAPACITY"}

_TITLES = {"SHRI", "SHREE", "SHRIMATI", "SMT", "SAU", "SOU", "KUM", "MR", "MRS", "MS", "LATE"}


# ── reading the portal list ───────────────────────────────────────────────────

def name_key(name) -> str:
    """'SMT. Gangubai  Mali' and 'GANGUBAI MALI' compare equal."""
    words = re.sub(r"[^A-Z ]", " ", str(name or "").upper()).split()
    return " ".join(w for w in words if w not in _TITLES)


def consumer_digits(value) -> str:
    """The consumer number's leading digits: '119762079493-U2' → '119762079493'."""
    m = re.match(r"\s*(\d+)", str(value or ""))
    return m.group(1) if m else ""


def phone_digits(value) -> str:
    d = re.sub(r"\D", "", str(value or ""))
    return d[-10:] if len(d) >= 10 else d


def app_no_key(value) -> str:
    """'NP/178016/2023' and 'np-178016-2023' compare equal."""
    return re.sub(r"[^0-9A-Z]", "", str(value or "").upper())


def portal_date(value) -> str | None:
    """'28-11-26' (DD-MM-YY) → '2026-11-28'; also the MIS forms ('16-MAR-2024', '2026-03-16')."""
    if isinstance(value, datetime):
        return value.date().isoformat()
    m = re.fullmatch(r"\s*(\d{1,2})-(\d{1,2})-(\d{2}|\d{4})\s*", str(value or ""))
    if not m:
        return portal_mis.mis_date(value)
    d, mo, y = (int(x) for x in m.groups())
    y = y + 2000 if y < 100 else y
    try:
        return datetime(y, mo, d).date().isoformat()
    except ValueError:
        return None


def _table(path: Path) -> list[list]:
    """The first sheet of an .xlsx, or a .csv, as rows of values."""
    if path.suffix.lower() == ".csv":
        import csv
        with open(path, encoding="utf-8-sig", newline="") as f:
            return [list(r) for r in csv.reader(f)]
    import warnings
    import openpyxl
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # "Workbook contains no default style"
        ws = openpyxl.load_workbook(path, read_only=True, data_only=True).worksheets[0]
    return [list(r) for r in ws.iter_rows(values_only=True)]


def read_rows(path: Path) -> list[dict]:
    """The rows of either portal file (see the module docstring)."""
    rows = _table(path)
    header = [str(h or "").strip() for h in rows[0]]
    if portal_mis.is_mis(header):
        missing = [h for h in portal_mis.MIS_HEADERS.values() if h not in header]
        if missing:
            raise SystemExit(f"{path} is missing MIS column(s): {', '.join(missing)}")
        return [portal_mis.read_row(dict(zip(header, r)), n)
                for n, r in enumerate(rows[1:], start=2) if any(str(v or "").strip() for v in r)]
    missing = [h for h in HEADERS.values() if h not in header]
    if missing:
        raise SystemExit(f"{path} is missing column(s): {', '.join(missing)}")
    ix = {k: header.index(h) for k, h in HEADERS.items()}
    out = []
    for n, r in enumerate(rows[1:], start=2):
        if not any(r):
            continue
        out.append({"excel_row": n, "source": "list", "mis": None,
                    **{k: (r[i].strip() if isinstance(r[i], str) else r[i]) for k, i in ix.items()}})
    return out


def status_base(status) -> str:
    """'Upload Agreement (Pending)' → 'Upload Agreement'."""
    return re.sub(r"\s*\(.*\)\s*$", "", str(status or "")).strip()


def row_category(row) -> str:
    return "new" if status_base(row["status"]) in NEW_STATUSES else "old"


def subsidy_done(row) -> bool:
    """Has the portal paid the subsidy? The list says so in its status, the MIS with a date."""
    if row.get("mis"):
        return bool(portal_mis.mis_date(row["mis"].get("subsidy_disbursed_on")))
    return row["status"] in SUBSIDY_DONE_STATUSES


def date_steps(steps: list[dict], dates: dict) -> list[dict]:
    """Copy of `steps` where a step that is done but has no date gets its portal date."""
    out = []
    for s in steps:
        s = dict(s)
        if s.get("status") == "done" and not s.get("completed_date") and dates.get(s.get("key")):
            s["completed_date"] = dates[s["key"]]
        out.append(s)
    return out


def installation_steps(category: str, status: str, paid: bool | None = None) -> list[dict]:
    paid = status in SUBSIDY_DONE_STATUSES if paid is None else paid
    steps = []
    for s in INSTALLATION_STEPS:
        done = category == "old" and (s["key"] != SUBSIDY_STEP or paid)
        steps.append({"key": s["key"], "status": "done" if done else "pending",
                      "completed_date": None, "performed_by": IMPORTED_BY if done else None})
    return steps


def customer_fields(row, catalog: Catalog) -> tuple[dict, list[str], list[dict]]:
    """The customer data fields for a row, validated like the customer form.
    Returns (fields, problems, dropdown items they need): a value that won't
    validate is left empty and named in problems."""
    district, city = SUB_DIVISIONS.get(row["sub_division"], (None, None))
    raw = {
        "CONSUMER_NAME": re.sub(r"\s+", " ", str(row["name"] or "")).strip(),
        "CONSUMER_NO": str(row["consumer_no"] or "").strip(),
        "CONSUMER_PHONE": str(row["phone"] or "").strip(),
        # The portal's number (NP-…) is the subsidy portal application; the
        # 8-digit Application No is the DISCOM's and isn't in the list.
        "SUBSIDY_APP_NO": str(row["app_no"] or "").strip(),
        "SUBSIDY_APP_DATE": portal_date(row["submitted_on"]),
        "CONSUMER_APP_DATE": portal_date(row["submitted_on"]),
        "SOLAR_CAPACITY": row["capacity"],
        "INSTALLATION_DISTRICT": district,
        "INSTALLATION_CITY": city,
    }
    # Use the dropdown list's spelling when it already has the value.
    for field, list_type in (("INSTALLATION_DISTRICT", "district"), ("INSTALLATION_CITY", "city")):
        item = catalog.find(list_type, raw[field])
        if item:
            raw[field] = item["value"]
    problems, new_items = [], []
    if row.get("mis"):
        extra, problems, new_items = portal_mis.customer_fill(row["mis"], catalog)
        raw.update(extra)
    if row["submitted_on"] and not raw["CONSUMER_APP_DATE"]:
        problems.append(f"Submitted On {row['submitted_on']!r} is not a date")
    while True:
        try:
            return CustomerCreate(**raw).to_store(), problems, new_items
        except Exception as e:  # pydantic ValidationError: blank the bad field(s), keep the rest
            bad = {err["loc"][0] for err in getattr(e, "errors", lambda: [])() if err.get("loc")}
            if not bad - {None}:
                raise
            for f in bad:
                problems.append(f"{f} {raw.get(f)!r} is not valid")
                raw[f] = None


def portal_details(row, batch: str, now: str) -> dict:
    """The `portal` sub-document. On a matched customer it is merged over the
    current one, so the list keeps the MIS details and the MIS keeps the list's
    reverification/duplicate flags."""
    if row.get("mis"):
        return {
            "status": row["status"], "app_no": row["app_no"], "circle": row["circle"],
            "division": row["division"], "sub_division": row["sub_division"],
            **portal_mis.portal_doc(row["mis"]),
            "batch": batch, "synced_at": now, "source": "mis",
        }
    return {
        "status": row["status"],
        "app_no": row["app_no"],
        "circle": row["circle"],
        "division": row["division"],
        "sub_division": row["sub_division"],
        "reverification": str(row["reverification"] or "").lower() == "yes",
        "duplicate": str(row["duplicate"] or "").lower() == "yes",
        "batch": batch,
        "synced_at": now,
        "source": "list",
    }


# merge_portal / KEEP_WHEN_BLANK live in app/services/portal_mis.py (the Portal
# page's upload uses them too).


# ── planning (pure: nothing is written) ───────────────────────────────────────

def plan(rows: list[dict], customers: list[dict], catalog: Catalog) -> dict:
    """Decide what happens to every row. `customers` = every customer in the DB."""
    by_no = defaultdict(list)
    by_phone = defaultdict(list)
    by_app = defaultdict(list)
    for c in customers:
        if d := consumer_digits(c.get("CONSUMER_NO")):
            by_no[d].append(c)
        if p := phone_digits(c.get("CONSUMER_PHONE")):
            by_phone[p].append(c)
        if a := app_no_key(c.get("SUBSIDY_APP_NO")):
            by_app[a].append(c)
    # The same number/mobile twice in the list would make two rows claim one
    # customer. Blank (or masked) values don't count.
    no_count = Counter(d for r in rows if (d := consumer_digits(r["consumer_no"])))
    phone_count = Counter(p for r in rows if (p := phone_digits(r["phone"])))

    result = {"insert": [], "update": [], "review": [], "unmapped": []}
    for row in rows:
        fields, problems, new_items = customer_fields(row, catalog)
        mis = row.get("mis")
        entry = {"row": row, "fields": fields, "category": row_category(row), "problems": problems,
                 "new_items": new_items,
                 "step_dates": portal_mis.step_dates(mis) if mis else {},
                 "loan": portal_mis.loan_doc(mis) if mis else None}
        if row["sub_division"] not in SUB_DIVISIONS:
            result["unmapped"].append(entry)
        no, phone, app = consumer_digits(row["consumer_no"]), phone_digits(row["phone"]), app_no_key(row["app_no"])
        reasons = []
        if no and no_count[no] > 1:
            reasons.append("Consumer number appears more than once in the portal list")
        if phone and phone_count[phone] > 1:
            reasons.append("Mobile number appears more than once in the portal list")
        no_hits = by_no.get(no, []) if no else []
        phone_hits = by_phone.get(phone, []) if phone else []
        app_hits = by_app.get(app, []) if app else []
        ids = {c["_id"] for c in no_hits + phone_hits + app_hits}
        shared = next((hits for hits in (no_hits, phone_hits) if len(hits) == 2), [])
        if len(ids) == 2 and len({customer_type(c.get("INSTALLATION_TYPE")) for c in shared}) == 2:
            # The same person as Residential and as Commercial (they share the
            # number or mobile): the row is about the one with its consumer number,
            # else its application number. Only the shared mobile matching: by hand.
            mine = pick_customer(no_hits or app_hits, row["app_no"])
            if mine:
                no_hits, phone_hits, app_hits = ([c for c in hits if c["_id"] == mine["_id"]]
                                                 for hits in (no_hits, phone_hits, app_hits))
                ids = {mine["_id"]}

        if not ids and fields.get("CONSUMER_NO") is None:
            entry["reasons"] = reasons + ["Consumer number isn't 12 digits: not added, add by hand"]
            result["review"].append(entry)
            continue
        if not ids:
            if reasons:
                entry["reasons"] = reasons + ["Not added: fix the portal list first"]
                result["review"].append(entry)
            else:
                result["insert"].append(entry)
            continue
        if len(ids) > 1 or reasons:
            entry["reasons"] = reasons + ([
                "Matches more than one customer in the app: "
                + "; ".join(f"{c.get('CONSUMER_NAME')} ({c.get('CONSUMER_NO')}, {c.get('CONSUMER_PHONE')})"
                            for c in {c['_id']: c for c in no_hits + phone_hits + app_hits}.values())
            ] if len(ids) > 1 else []) + ["Nothing changed: fix by hand"]
            result["review"].append(entry)
            continue

        match = (no_hits or app_hits or phone_hits)[0]
        entry["customer"] = match
        entry["matched_by"] = " + ".join(x for x, hit in (
            ("consumer no", no_hits), ("application no", app_hits), ("mobile", phone_hits)) if hit)
        flags = []
        if name_key(match.get("CONSUMER_NAME")) != name_key(fields["CONSUMER_NAME"]):
            flags.append("Name differs")
        if phone and not phone_hits:
            flags.append("Mobile differs")
        if not no_hits:
            flags.append("Consumer number differs")
        entry["fill"] = {f: fields[f] for f in FILL_IF_EMPTY if match.get(f) is None and fields.get(f) is not None}
        # Dropdown items only for the values actually filled in.
        entry["new_items"] = [i for i in new_items if i["type"] not in LIST_FIELD
                              or _same_choice(i, entry["fill"].get(LIST_FIELD[i["type"]]))]
        app_kw, portal_kw = match.get("SOLAR_CAPACITY"), row.get("capacity")
        try:
            if app_kw is not None and portal_kw is not None and abs(float(app_kw) - float(portal_kw)) > 0.01:
                problems.append(f"Solar capacity: app {app_kw} kW, portal proposed {portal_kw} kW"
                                + (" (the app value looks wrong)" if float(app_kw) > 100 else ""))
        except (TypeError, ValueError):
            pass
        # Steps already done get the portal's date when they have none.
        steps = match.get("installation_steps") or []
        dated = date_steps(steps, entry["step_dates"])
        entry["dated_steps"] = dated if dated != steps else None
        # Customers already in the app are "new" whatever the portal says: the app tracks them fully.
        entry["set_category"] = None if match.get("customer_category") else "new"
        if match.get("customer_category") == "old" and (registered_date({**match, **entry["fill"]}) or "") >= NEW_FROM:
            entry["set_category"] = "new"
        result["update"].append(entry)
        if flags:
            result["review"].append({**entry, "reasons": flags + ["Matched and updated; check by hand"]})
    return result


def _same_choice(item: dict, value) -> bool:
    """Is dropdown `item` the value a customer field is being filled with?"""
    if value is None:
        return False
    try:
        return value_key(normalize_value(item["type"], item["value"])) == value_key(normalize_value(item["type"], value))
    except ValueError:
        return False


# ── writing ───────────────────────────────────────────────────────────────────

def new_customer_doc(entry, catalog: Catalog, user: dict, batch: str, now: str) -> dict:
    fields, row, category = entry["fields"], entry["row"], entry["category"]
    steps = date_steps(installation_steps(category, row["status"], subsidy_done(row)), entry.get("step_dates") or {})
    derived = derived_fields({**fields, "created_at": now}, catalog.warranty_years)
    if (derived.get("REGISTERED_DATE") or "") >= NEW_FROM:
        category = "new"   # registered from 1 April 2026: a New customer whatever its steps
    portal = portal_details(row, batch, now)
    return {
        **fields,
        **derived,
        "doc_status": "none",
        "signing_status": "none",
        "uploads": {"installation": False, "np_stamp": False, "dcr": False},
        "installation_steps": steps,
        "received_payments": [],
        "INSTALLATION_DATE": compute_installation_date(steps),
        "signing_token": None,
        "r2_prefix": None,
        "customer_category": category,
        "import_batch": batch,
        "portal": portal,
        # Where it stands on the portal (models/portal_stage.py); MIS uploads keep it current.
        "portal_found": True,
        "portal_stage": stage_of(portal),
        **({"loan": entry["loan"]} if entry.get("loan") else {}),
        "created_by": str(user["_id"]),
        "created_by_name": user.get("name"),
        "updated_by": str(user["_id"]),
        "created_at": now,
        "updated_at": now,
    }


def _new_catalog_items(the_plan, catalog: Catalog) -> list[dict]:
    """Districts / cities the imported customers use that the dropdowns lack."""
    items = {}
    values = [e["fields"] for e in the_plan["insert"]]
    # A matched customer only adds what the import fills in (its own text stays its own).
    values += [{**e["customer"], **e["fill"]} for e in the_plan["update"]
               if {"INSTALLATION_DISTRICT", "INSTALLATION_CITY"} & e["fill"].keys()]
    for f in values:
        district, city = f.get("INSTALLATION_DISTRICT"), f.get("INSTALLATION_CITY")
        if district and not catalog.find("district", district):
            items[("district", value_key(district))] = {"type": "district", "value": district}
        if city and not catalog.find("city", city):
            items[("city", value_key(city))] = {"type": "city", "value": city, "parent": district}
    # Equipment from the MIS file (a new make starts with a default warranty).
    for e in the_plan["insert"] + the_plan["update"]:
        for item in e.get("new_items") or []:
            try:
                value = normalize_value(item["type"], item["value"])
            except ValueError:
                continue
            if not catalog.find(item["type"], value):
                items.setdefault((item["type"], value_key(value)), {**item, "value": value})
    return list(items.values())


def _add_catalog_items(db, the_plan, catalog: Catalog, user: dict, batch: str, now: str) -> int:
    added = 0
    for item in _new_catalog_items(the_plan, catalog):
        if db.catalog_items.find_one({"type": item["type"], "key": value_key(item["value"])}):
            continue
        db.catalog_items.insert_one({
            "type": item["type"], "value": normalize_value(item["type"], item["value"]),
            "key": value_key(item["value"]), "active": True, "import_batch": batch,
            **({"parent": item["parent"]} if item.get("parent") else {}),
            **({"warranty": item["warranty"]} if item.get("warranty") else {}),
            "created_by": str(user["_id"]), "created_at": now, "updated_at": now,
        })
        added += 1
    return added


def apply(db, the_plan, catalog: Catalog, user: dict, batch: str) -> dict:
    now = datetime.now(timezone.utc).isoformat()
    # Dropdown items first, so a new make's warranty feeds the guarantees below.
    added = _add_catalog_items(db, the_plan, catalog, user, batch, now)
    catalog = Catalog(list(db.catalog_items.find({})))
    docs = [new_customer_doc(e, catalog, user, batch, now) for e in the_plan["insert"]]
    if docs:
        db.customers.insert_many(docs, ordered=True)
    for e in the_plan["update"]:
        c = e["customer"]
        # Merged, never replaced: each file keeps what the other one stored
        # (the list's flags, the MIS dates / serials / subsidy amount).
        portal = merge_portal(c.get("portal"), portal_details(e["row"], batch, now))
        set_ = {**e["fill"], "portal": portal, "portal_found": True, "portal_stage": stage_of(portal),
                "updated_at": now}
        if DERIVED_INPUTS & e["fill"].keys():
            derived = derived_fields({**c, **e["fill"]}, catalog.warranty_years)
            set_.update({k: v for k, v in derived.items() if c.get(k) != v})
        if e.get("dated_steps"):
            set_["installation_steps"] = e["dated_steps"]
            installed = compute_installation_date(e["dated_steps"])
            if installed != c.get("INSTALLATION_DATE"):
                set_["INSTALLATION_DATE"] = installed
        if e.get("loan") and e["loan"] != c.get("loan"):
            set_["loan"] = e["loan"]
        if e["set_category"]:
            set_["customer_category"] = e["set_category"]
        # What undo needs to put back exactly: earlier values (null included)
        # and which of the changed keys didn't exist before.
        # (A "new" tag isn't undone: every customer already in the app is new.)
        changed = [k for k in set_ if k not in ("portal", "customer_category")]
        history = {"batch": batch, "at": now,
                   "previous": {k: c[k] for k in changed if k in c},
                   "absent": [k for k in changed if k not in c],
                   "previous_portal": c.get("portal")}
        db.customers.update_one({"_id": c["_id"]}, {"$set": set_, "$push": {"import_history": history}})
    return {"inserted": len(docs), "updated": len(the_plan["update"]), "catalog_added": added}


def undo(db, batch: str, confirm: bool = True) -> dict:
    added = db.customers.count_documents({"import_batch": batch})
    touched = list(db.customers.find({"import_history.batch": batch}, {"import_history": 1}))
    items = db.catalog_items.count_documents({"import_batch": batch})
    print(f"Undo {batch}: delete {added} added customers and {items} dropdown items, "
          f"clear what it filled in on {len(touched)} existing customers.")
    if confirm and input("Type UNDO to continue: ").strip() != "UNDO":
        raise SystemExit("Cancelled — nothing changed.")
    db.customers.delete_many({"import_batch": batch})
    db.catalog_items.delete_many({"import_batch": batch})
    for c in touched:
        h = next(x for x in c["import_history"] if x["batch"] == batch)
        set_ = dict(h["previous"])
        unset = {k: "" for k in h["absent"]}
        if h.get("previous_portal"):
            set_["portal"] = h["previous_portal"]
        else:
            unset["portal"] = ""
        update = {"$pull": {"import_history": {"batch": batch}}}
        if set_:
            update["$set"] = set_
        if unset:
            update["$unset"] = unset
        db.customers.update_one({"_id": c["_id"]}, update)
    db.customers.update_many({"import_history": {"$size": 0}}, {"$unset": {"import_history": ""}})
    print("Undone.")
    return {"deleted": added, "reverted": len(touched), "catalog_deleted": items}


# ── report ────────────────────────────────────────────────────────────────────

def write_report(the_plan, path: Path, batch: str, catalog: Catalog | None = None) -> Path:
    import openpyxl
    from openpyxl.styles import Font, PatternFill

    wb = openpyxl.Workbook()
    bold = Font(bold=True)
    yellow = PatternFill("solid", fgColor="FFF2CC")
    red = PatternFill("solid", fgColor="F8CBAD")

    def sheet(title, header, rows, fill=None):
        ws = wb.create_sheet(title)
        ws.append(header)
        for c in ws[1]:
            c.font = bold
        for r in rows:
            ws.append(r)
            if fill:
                for c in ws[ws.max_row]:
                    c.fill = fill(r) if callable(fill) else fill
        ws.freeze_panes = "A2"
        for col in ws.columns:
            ws.column_dimensions[col[0].column_letter].width = min(
                60, max(10, *(len(str(c.value or "")) + 2 for c in col)))

    ins, upd, rev = the_plan["insert"], the_plan["update"], the_plan["review"]
    summary = wb.active
    summary.title = "Summary"
    cat = Counter(e["category"] for e in ins)
    paid = sum(1 for e in ins if e["category"] == "old" and subsidy_done(e["row"]))
    fills = Counter(f for e in upd for f in e["fill"])
    new_items = _new_catalog_items(the_plan, catalog or Catalog([]))
    for line in [
        ("Batch", batch),
        ("Portal rows", len(ins) + len(upd) + sum(1 for e in rev if "customer" not in e)),
        ("To add", len(ins)),
        ("  new", cat["new"]),
        ("  old", cat["old"]),
        ("  old with subsidy received", paid),
        ("Already in app (fill empty fields only)", len(upd)),
        ("Needs review", len(rev)),
        ("  of which not touched at all", sum(1 for e in rev if "customer" not in e)),
        ("Region not mapped (district/city left empty)", len(the_plan["unmapped"])),
        ("Rows with a data problem (see Data problems)", sum(1 for e in ins + upd if e["problems"])),
        ("Step dates filled in (customers)", sum(1 for e in upd if e.get("dated_steps"))),
        ("Loan details saved (customers)", sum(1 for e in ins + upd if e.get("loan"))),
        ("Dropdown items to add", len(new_items)),
        ("", ""),
        ("Empty fields filled on customers already in the app:", ""),
        *((f"  {f}", n) for f, n in sorted(fills.items())),
    ]:
        summary.append(line)
    summary.column_dimensions["A"].width = 52

    base = ["Excel row", "Category", "Portal status", "Application No", "Consumer No", "Name", "Mobile",
            "kW", "District", "City"]

    def basics(e):
        r, f = e["row"], e["fields"]
        return [r["excel_row"], e["category"], r["status"], r["app_no"], r["consumer_no"], f["CONSUMER_NAME"],
                r["phone"], f["SOLAR_CAPACITY"], f["INSTALLATION_DISTRICT"], f["INSTALLATION_CITY"]]

    def step_dates_added(e):
        before = {s.get("key"): s.get("completed_date") for s in e["customer"].get("installation_steps") or []}
        return ", ".join(f"{s['key']} {s['completed_date']}" for s in e.get("dated_steps") or []
                         if s.get("completed_date") and not before.get(s["key"])) or "-"

    sheet("To add", base + ["Subsidy step", "Problems"],
          [basics(e) + [("done" if subsidy_done(e["row"]) else "pending")
                        if e["category"] == "old" else "pending", "; ".join(e["problems"])] for e in ins])
    sheet("Already in app", base + ["Matched by", "App: name", "App: consumer no", "App: mobile",
                                    "Fills in", "Step dates added", "Sets category"],
          [basics(e) + [e["matched_by"], e["customer"].get("CONSUMER_NAME"), e["customer"].get("CONSUMER_NO"),
                        e["customer"].get("CONSUMER_PHONE"),
                        ", ".join(f"{k}={v}" for k, v in sorted(e["fill"].items())) or "-",
                        step_dates_added(e), e["set_category"] or "(keeps its own)"] for e in upd])
    # One place for everything to check by hand. The import changes none of it.
    problems = []
    for e in rev:
        for reason in e["reasons"]:
            if reason in ("Matched and updated; check by hand", "Nothing changed: fix by hand"):
                continue
            problems.append([reason] + basics(e) + [(e.get("customer") or {}).get("CONSUMER_NAME")])
    for e in ins + upd:
        for p in e["problems"]:
            problems.append([p] + basics(e) + [(e.get("customer") or {}).get("CONSUMER_NAME")])
    sheet("Data problems", ["Problem"] + base + ["App: name"], problems, fill=yellow)
    sheet("Dropdown items to add", ["List", "Value", "Warranty", "District (cities)"],
          [[i["type"], i["value"], i.get("warranty"), i.get("parent")] for i in new_items])
    if any(e["row"].get("mis") for e in ins + upd):
        mapping = Counter()
        for e in ins + upd:
            mis = e["row"].get("mis") or {}
            for ln in portal_mis.panel_lines(mis):
                mapping[("Panel make", ln["make_text"], ln["make"] or "(not mapped)")] += 1
            if t := portal_mis.text(mis.get("inverter_make")):
                mapping[("Inverter make", t, portal_mis.map_make(t, portal_mis.INVERTER_MAKES) or "(not mapped)")] += 1
        sheet("Make mapping", ["Kind", "Portal text", "App value", "Rows"],
              [[*k, n] for k, n in sorted(mapping.items(), key=lambda kv: (kv[0][0], -kv[1]))])
    sheet("Needs review", ["Reason"] + base + ["App: name", "App: consumer no", "App: mobile"],
          [["; ".join(e["reasons"])] + basics(e) + (
              [e["customer"].get("CONSUMER_NAME"), e["customer"].get("CONSUMER_NO"), e["customer"].get("CONSUMER_PHONE")]
              if e.get("customer") else ["", "", ""]) for e in rev],
          fill=lambda r: red if "Nothing changed" in r[0] or "Not added" in r[0] else yellow)
    sheet("Region not mapped", ["Circle", "Division", "Sub division"] + base,
          [[e["row"]["circle"], e["row"]["division"], e["row"]["sub_division"]] + basics(e)
           for e in the_plan["unmapped"]])
    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(path)
    return path


# ── command line ──────────────────────────────────────────────────────────────

def _client():
    os.chdir(BACKEND_DIR)  # so pydantic-settings finds backend/.env
    from pymongo import MongoClient
    from app.core.config import settings
    return MongoClient(settings.MONGODB_URI)


def find_user(db, username: str) -> dict:
    user = db.users.find_one({"username": username.lower()})
    if not user or "admin" not in (user.get("roles") or []):
        raise SystemExit(f"No admin user with username {username!r}")
    return user


def run(db, xlsx: Path, username: str, dry_run: bool, batch: str, report: Path,
        confirm: bool = True, backup_dir: Path | None = None) -> dict:
    """`xlsx`: either portal file (.xlsx or .csv)."""
    user = find_user(db, username)
    rows = read_rows(xlsx)
    catalog = Catalog(list(db.catalog_items.find({})))
    the_plan = plan(rows, list(db.customers.find({})), catalog)
    write_report(the_plan, report, batch, catalog)
    print(f"File type: {'MIS export' if rows and rows[0].get('mis') else 'application list'}.")
    cat = Counter(e["category"] for e in the_plan["insert"])
    print(f"{len(rows)} portal rows. To add: {len(the_plan['insert'])} ({cat['new']} new, {cat['old']} old). "
          f"Already in app: {len(the_plan['update'])}. Needs review: {len(the_plan['review'])}. "
          f"Region not mapped: {len(the_plan['unmapped'])}.")
    print(f"Report: {report}")
    if dry_run:
        print("Dry run — nothing was written.")
        return {"plan": the_plan}

    import db_backup
    backup_dir = backup_dir or BACKEND_DIR / "backups" / f"db-{datetime.now():%Y%m%d-%H%M%S}-before-{batch}"
    db_backup.backup(db, backup_dir, quiet=True)
    print(f"Database backed up to {backup_dir} (restore with scripts/db_backup.py restore --backup {backup_dir}).")
    if confirm and input(f"Type IMPORT to add {len(the_plan['insert'])} customers and update "
                         f"{len(the_plan['update'])}: ").strip() != "IMPORT":
        raise SystemExit("Cancelled — nothing was written.")
    done = apply(db, the_plan, catalog, user, batch)
    print(f"Done (batch {batch}): added {done['inserted']} customers, updated {done['updated']}, "
          f"added {done['catalog_added']} dropdown items.")
    return {"plan": the_plan, **done}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="import the portal list (use --dry-run first)")
    r.add_argument("--file", "--xlsx", dest="file", type=Path, required=True,
                   help="My_Applications_List.xlsx or the MIS Vendor_My_Applications_List_*.csv")
    r.add_argument("--as", dest="username", required=True, help="admin username recorded as the creator")
    r.add_argument("--dry-run", action="store_true")
    r.add_argument("--batch", default=f"portal-{datetime.now():%Y%m%d-%H%M%S}")
    r.add_argument("--report", type=Path, help="default: backups/<batch>-report.xlsx")
    u = sub.add_parser("undo", help="undo one import run")
    u.add_argument("--batch", required=True)
    args = ap.parse_args()

    db = _client()["solar_docs"]
    if args.cmd == "run":
        report = args.report or BACKEND_DIR / "backups" / f"{args.batch}{'-dry-run' if args.dry_run else ''}-report.xlsx"
        run(db, args.file, args.username, args.dry_run, args.batch, report)
    else:
        undo(db, args.batch)


if __name__ == "__main__":
    main()
