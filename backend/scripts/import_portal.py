"""
Add the government portal's application list (My_Applications_List.xlsx) to the app.

Every portal row becomes a customer unless it is already in the app. Run from
backend/ with the venv active (needs `pip install openpyxl`):

    # 1. Dry run: writes a report, changes nothing. Read the report.
    python scripts/import_portal.py run --xlsx C:\\path\\My_Applications_List.xlsx --as <admin username> --dry-run

    # 2. The real run: takes a fresh database backup first, then asks you to type IMPORT.
    python scripts/import_portal.py run --xlsx C:\\path\\My_Applications_List.xlsx --as <admin username>

    # Undo one run (removes the customers it added and clears what it filled in):
    python scripts/import_portal.py undo --batch portal-20261129-170000

Old / new (customer_category):
  new — portal status "Upload Agreement (Pending)" or "Installation (Pending)":
        everything is tracked; all 15 installation steps start pending.
  old — every other status (installed before the app): the first 14 steps are
        marked done (no date, done by "Portal import"); "Subsidy Received" is
        done only when the status is "Subsidy Disbursal (Disbursed)".

Is it already in the app? A row matches a customer when the consumer number's
digits match (the app often stores a suffix: "119762079493-U2" matches
119762079493) or the mobile number matches.
  • Matched rows are never overwritten: only empty fields are filled (app no,
    app date, capacity, district, city), and the portal details are refreshed.
    Every customer already in the app is tagged "new" (the portal status only
    decides old/new for the customers this script adds).
  • Matched, but the name, mobile or consumer number differs → still matched,
    and listed on the report's "Needs review" sheet to fix by hand.
  • Number and mobile point at two different customers, or the mobile is shared
    by several customers → nothing is done; listed on "Needs review".

Imported customers carry `import_batch`, so the edit form doesn't demand the
required fields the portal list doesn't have (address, Aadhaar, equipment, cost…).
Fill those in when you have them; nothing is invented.

The report (an .xlsx under backups/, which is gitignored: it holds customer
data) has sheets: Summary, To add, Already in app, Needs review, Region not mapped.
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
from app.models.customer import CustomerCreate, derived_fields  # noqa: E402
from app.models.installation import INSTALLATION_STEPS, compute_installation_date  # noqa: E402
from app.services.catalog_rules import Catalog  # noqa: E402

NEW_STATUSES = {"Upload Agreement (Pending)", "Installation (Pending)"}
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
FILL_IF_EMPTY = ("CONSUMER_APP_NO", "CONSUMER_APP_DATE", "SOLAR_CAPACITY",
                 "INSTALLATION_DISTRICT", "INSTALLATION_CITY")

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


def portal_date(value) -> str | None:
    """'28-11-26' (DD-MM-YY) → '2026-11-28'."""
    if isinstance(value, datetime):
        return value.date().isoformat()
    m = re.fullmatch(r"\s*(\d{1,2})-(\d{1,2})-(\d{2}|\d{4})\s*", str(value or ""))
    if not m:
        return None
    d, mo, y = (int(x) for x in m.groups())
    y = y + 2000 if y < 100 else y
    try:
        return datetime(y, mo, d).date().isoformat()
    except ValueError:
        return None


def read_rows(xlsx: Path) -> list[dict]:
    import warnings
    import openpyxl
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # "Workbook contains no default style"
        ws = openpyxl.load_workbook(xlsx, read_only=True, data_only=True).worksheets[0]
    rows = list(ws.iter_rows(values_only=True))
    header = [str(h or "").strip() for h in rows[0]]
    missing = [h for h in HEADERS.values() if h not in header]
    if missing:
        raise SystemExit(f"{xlsx} is missing column(s): {', '.join(missing)}")
    ix = {k: header.index(h) for k, h in HEADERS.items()}
    out = []
    for n, r in enumerate(rows[1:], start=2):
        if not any(r):
            continue
        out.append({"excel_row": n, **{k: (r[i].strip() if isinstance(r[i], str) else r[i]) for k, i in ix.items()}})
    return out


def row_category(row) -> str:
    return "new" if row["status"] in NEW_STATUSES else "old"


def installation_steps(category: str, status: str) -> list[dict]:
    steps = []
    for s in INSTALLATION_STEPS:
        done = category == "old" and (s["key"] != SUBSIDY_STEP or status in SUBSIDY_DONE_STATUSES)
        steps.append({"key": s["key"], "status": "done" if done else "pending",
                      "completed_date": None, "performed_by": IMPORTED_BY if done else None})
    return steps


def customer_fields(row, catalog: Catalog) -> tuple[dict, list[str]]:
    """The customer data fields for a row, validated like the customer form.
    Returns (fields, problems): a value that won't validate is left empty and
    named in problems."""
    district, city = SUB_DIVISIONS.get(row["sub_division"], (None, None))
    raw = {
        "CONSUMER_NAME": re.sub(r"\s+", " ", str(row["name"] or "")).strip(),
        "CONSUMER_NO": str(row["consumer_no"] or "").strip(),
        "CONSUMER_PHONE": str(row["phone"] or "").strip(),
        "CONSUMER_APP_NO": str(row["app_no"] or "").strip(),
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
    problems = []
    if row["submitted_on"] and not raw["CONSUMER_APP_DATE"]:
        problems.append(f"Submitted On {row['submitted_on']!r} is not a date")
    while True:
        try:
            return CustomerCreate(**raw).to_store(), problems
        except Exception as e:  # pydantic ValidationError: blank the bad field(s), keep the rest
            bad = {err["loc"][0] for err in getattr(e, "errors", lambda: [])() if err.get("loc")}
            if not bad - {None}:
                raise
            for f in bad:
                problems.append(f"{f} {raw.get(f)!r} is not valid")
                raw[f] = None


def portal_details(row, batch: str, now: str) -> dict:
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
    }


# ── planning (pure: nothing is written) ───────────────────────────────────────

def plan(rows: list[dict], customers: list[dict], catalog: Catalog) -> dict:
    """Decide what happens to every row. `customers` = every customer in the DB."""
    by_no = defaultdict(list)
    by_phone = defaultdict(list)
    for c in customers:
        if d := consumer_digits(c.get("CONSUMER_NO")):
            by_no[d].append(c)
        if p := phone_digits(c.get("CONSUMER_PHONE")):
            by_phone[p].append(c)
    # The same number/mobile twice in the list would make two rows claim one customer.
    no_count = Counter(consumer_digits(r["consumer_no"]) for r in rows)
    phone_count = Counter(phone_digits(r["phone"]) for r in rows)

    result = {"insert": [], "update": [], "review": [], "unmapped": []}
    for row in rows:
        fields, problems = customer_fields(row, catalog)
        entry = {"row": row, "fields": fields, "category": row_category(row), "problems": problems}
        if row["sub_division"] not in SUB_DIVISIONS:
            result["unmapped"].append(entry)
        no, phone = consumer_digits(row["consumer_no"]), phone_digits(row["phone"])
        reasons = []
        if no_count[no] > 1:
            reasons.append("Consumer number appears more than once in the portal list")
        if phone_count[phone] > 1:
            reasons.append("Mobile number appears more than once in the portal list")
        no_hits, phone_hits = by_no.get(no, []), by_phone.get(phone, [])
        ids = {c["_id"] for c in no_hits + phone_hits}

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
                            for c in {c['_id']: c for c in no_hits + phone_hits}.values())
            ] if len(ids) > 1 else []) + ["Nothing changed: fix by hand"]
            result["review"].append(entry)
            continue

        match = (no_hits or phone_hits)[0]
        entry["customer"] = match
        entry["matched_by"] = " + ".join(x for x, hit in (("consumer no", no_hits), ("mobile", phone_hits)) if hit)
        flags = []
        if name_key(match.get("CONSUMER_NAME")) != name_key(fields["CONSUMER_NAME"]):
            flags.append("Name differs")
        if not phone_hits:
            flags.append("Mobile differs")
        if not no_hits:
            flags.append("Consumer number differs")
        entry["fill"] = {f: fields[f] for f in FILL_IF_EMPTY if match.get(f) is None and fields.get(f) is not None}
        # Customers already in the app are "new" whatever the portal says: the app tracks them fully.
        entry["set_category"] = None if match.get("customer_category") else "new"
        result["update"].append(entry)
        if flags:
            result["review"].append({**entry, "reasons": flags + ["Matched and updated; check by hand"]})
    return result


# ── writing ───────────────────────────────────────────────────────────────────

def new_customer_doc(entry, catalog: Catalog, user: dict, batch: str, now: str) -> dict:
    fields, row, category = entry["fields"], entry["row"], entry["category"]
    steps = installation_steps(category, row["status"])
    return {
        **fields,
        **derived_fields(fields, catalog.warranty_years),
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
        "portal": portal_details(row, batch, now),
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
    return list(items.values())


def apply(db, the_plan, catalog: Catalog, user: dict, batch: str) -> dict:
    now = datetime.now(timezone.utc).isoformat()
    # Same as the server's startup tagging (core/database.tag_customer_categories),
    # so every customer already in the app is "new" even before a deploy has run it.
    # Kept by undo: it's the permanent state either way.
    unmatched = db.customers.update_many(
        {"customer_category": {"$exists": False},
         "_id": {"$nin": [e["customer"]["_id"] for e in the_plan["update"]]}},
        {"$set": {"customer_category": "new"}},
    ).modified_count
    docs = [new_customer_doc(e, catalog, user, batch, now) for e in the_plan["insert"]]
    if docs:
        db.customers.insert_many(docs, ordered=True)
    for e in the_plan["update"]:
        c = e["customer"]
        set_ = {**e["fill"], "portal": portal_details(e["row"], batch, now), "updated_at": now}
        if e["set_category"]:
            set_["customer_category"] = e["set_category"]
        # What undo needs to put back exactly: earlier values (null included)
        # and which of the changed keys didn't exist before.
        # (The "new" tag isn't undone: every app customer keeps it, like the startup tagging.)
        changed = [k for k in set_ if k not in ("portal", "customer_category")]
        history = {"batch": batch, "at": now,
                   "previous": {k: c[k] for k in changed if k in c},
                   "absent": [k for k in changed if k not in c],
                   "previous_portal": c.get("portal")}
        db.customers.update_one({"_id": c["_id"]}, {"$set": set_, "$push": {"import_history": history}})
    added = 0
    for item in _new_catalog_items(the_plan, catalog):
        if db.catalog_items.find_one({"type": item["type"], "key": value_key(item["value"])}):
            continue
        db.catalog_items.insert_one({
            "type": item["type"], "value": normalize_value(item["type"], item["value"]),
            "key": value_key(item["value"]), "active": True, "import_batch": batch,
            **({"parent": item["parent"]} if item.get("parent") else {}),
            "created_by": str(user["_id"]), "created_at": now, "updated_at": now,
        })
        added += 1
    return {"inserted": len(docs), "updated": len(the_plan["update"]), "catalog_added": added,
            "tagged_new": unmatched}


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

def write_report(the_plan, path: Path, batch: str) -> Path:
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
    subsidy_done = sum(1 for e in ins if e["category"] == "old" and e["row"]["status"] in SUBSIDY_DONE_STATUSES)
    for line in [
        ("Batch", batch),
        ("Portal rows", len(ins) + len(upd) + sum(1 for e in rev if "customer" not in e)),
        ("To add", len(ins)),
        ("  new", cat["new"]),
        ("  old", cat["old"]),
        ("  old with subsidy received", subsidy_done),
        ("Already in app (fill empty fields only)", len(upd)),
        ("Needs review", len(rev)),
        ("  of which not touched at all", sum(1 for e in rev if "customer" not in e)),
        ("Region not mapped (district/city left empty)", len(the_plan["unmapped"])),
        ("Rows with a value that didn't validate", sum(1 for e in ins + upd if e["problems"])),
    ]:
        summary.append(line)
    summary.column_dimensions["A"].width = 48

    base = ["Excel row", "Category", "Portal status", "Application No", "Consumer No", "Name", "Mobile",
            "kW", "District", "City"]

    def basics(e):
        r, f = e["row"], e["fields"]
        return [r["excel_row"], e["category"], r["status"], r["app_no"], r["consumer_no"], f["CONSUMER_NAME"],
                r["phone"], f["SOLAR_CAPACITY"], f["INSTALLATION_DISTRICT"], f["INSTALLATION_CITY"]]

    sheet("To add", base + ["Subsidy step", "Problems"],
          [basics(e) + [("done" if e["row"]["status"] in SUBSIDY_DONE_STATUSES else "pending")
                        if e["category"] == "old" else "pending", "; ".join(e["problems"])] for e in ins])
    sheet("Already in app", base + ["Matched by", "App: name", "App: consumer no", "App: mobile",
                                    "Fills in", "Sets category"],
          [basics(e) + [e["matched_by"], e["customer"].get("CONSUMER_NAME"), e["customer"].get("CONSUMER_NO"),
                        e["customer"].get("CONSUMER_PHONE"), ", ".join(sorted(e["fill"])) or "-",
                        e["set_category"] or "(keeps its own)"] for e in upd])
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
    user = find_user(db, username)
    rows = read_rows(xlsx)
    catalog = Catalog(list(db.catalog_items.find({})))
    the_plan = plan(rows, list(db.customers.find({})), catalog)
    write_report(the_plan, report, batch)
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
          f"added {done['catalog_added']} dropdown items, tagged {done['tagged_new']} other app customers as new.")
    return {"plan": the_plan, **done}


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="import the portal list (use --dry-run first)")
    r.add_argument("--xlsx", type=Path, required=True)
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
        run(db, args.xlsx, args.username, args.dry_run, args.batch, report)
    else:
        undo(db, args.batch)


if __name__ == "__main__":
    main()
