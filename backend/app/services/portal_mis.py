"""
Reading the portal's MIS export (Vendor_My_Applications_List_*.csv) for
scripts/import_portal.py and the Subsidy check page (services/subsidy_check.py).
Pure functions only: nothing here touches the database.

The MIS file has far more than the plain application list (equipment, every
portal date, loan, subsidy amount, panel serials) but masks the mobile number
and email ("******4314"), so those are never read from it.

What it fills, and where:
  • Customer fields (only when empty): address, sanctioned capacity (= proposed
    PV capacity), panel make / watt / count, inverter make / capacity, and the
    bank loan's bank (active loans only).
  • `portal` sub-document (refreshed every import): every portal date, status,
    registration no, installed / existing kW, connection load, subsidy amount,
    the panel lines as the portal lists them and the panel serial numbers.
  • `loan` sub-document (refreshed every import): everything the portal has.
  • Checklist dates (only on a step already done that has no date):
    Inverter + Solar Panel ← installation date, Net Meter ← inspection date,
    Subsidy Received ← subsidy disbursed date.
"""
import re
from collections import Counter
from datetime import datetime

# Our key → MIS column.
MIS_HEADERS = {
    "app_no": "Application Number",
    "registration_no": "Consumer Registration Number",
    "status": "Current Status of Application",
    "name": "Consumer Name",
    "phone": "Mobile No. of Consumer",
    "address": "Consumer Address",
    "district": "District Name",
    "consumer_no": "Consumer Number",
    "submitted_on": "Application Submitted Date",
    "vendor_selected_on": "Vendor Selection Date By Consumer",
    "vendor_consent_on": "Vendor Consent Date",
    "agreement_uploaded": "Vendor Consumer Agreement Uploaded (Yes/No)",
    "agreement_uploaded_on": "Vendor Consumer Agreement Uploading Date",
    "sanction_load": "Sanction Load (kWp)",
    "capacity": "Proposed PV Capacity (kWp)",
    "circle": "Circle Name",
    "division": "Division Name",
    "sub_division": "Sub Division Name",
    "existing_capacity": "Existing Capacity (kWp)",
    "loan_taken": "Loan Taken (Yes/No)",
    "loan_applied_on": "Loan Application Date",
    "loan_bank": "Loan Applied at Bank",
    "loan_branch": "Bank Branch Address",
    "loan_status": "Loan Status : Pending/ Sanctioned/Rejected",
    "loan_sanctioned_on": "Loan Sanctioned date",
    "loan_rejected_on": "Loan rejection Date",
    "loan_t1_on": "Loan Disbursed Date (First Tranche)",
    "loan_t1_amount": "Loan Disbursed Amount (First Tranche)",
    "loan_t1_utr": "Loan First Tranche Disbursal UTR",
    "loan_t2_on": "Loan Disbursed Date (Second Tranche)",
    "loan_t2_amount": "Loan Disbursed Amount (Second Tranche)",
    "loan_t2_utr": "Loan Second Tranche Disbursal UTR",
    "feasibility_kw": "Feasibility Applied (kW)",
    "feasibility_approved_on": "Feasibility Approved Date",
    "feasibility_returned_on": "Feasibility Returned Date",
    "feasibility_return_remarks": "Feasibility Return (Remarks)",
    "installed_on": "Solar Plant Installation Date",
    "installed_kw": "Installed PV Module Capacity (kWp)",
    "panel_make": "PV Module Make",
    "panel_watt": "Module Capacity (WP)",
    "panel_qty": "Module Quantity",
    "panel_serials": "PV Module Serial No",
    "inverter_capacity": "Inverter Capacity (kW)",
    "inverter_make": "Inverter Make",
    "inverter_qty": "Inverter Quantity",
    "inspection_status": "Inspection Status (Approved/Return)",
    "inspected_on": "Inspection Date",
    "inspection_returned_on": "Inspection Return Date",
    "inspection_return_comment": "Inspection Return Comment",
    "subsidy_redeemed_on": "Subsidy Redeem Date",
    "subsidy_amount": "Subsidy Amount (Rs.)",
    "subsidy_returned_on": "Subsidy Return Date",
    "subsidy_returned_to": "Subsidy Return To (Installation / Inspection)",
    "subsidy_return_comment": "Subsidy Return Comment",
    "subsidy_verified_on": "Subsidy Verified Date",
    "subsidy_disbursed_on": "Subsidy Disbursed Date",
    "last_comment": "Last Comment",
    "last_comment_on": "Last Comment Date",
}
# Enough to tell the MIS file from the plain application list.
MIS_SIGNATURE = ("Consumer Registration Number", "Current Status of Application", "PV Module Make")

# Panel make on the portal (company name) → the app's dropdown value.
# The first keyword found in the text wins. A value the dropdown lacks is added.
PANEL_MAKES = (
    ("fujiyama", "UTL"),            # Fujiyama Power Systems makes UTL
    ("waaree", "WAAREE"),
    ("premier", "PREMIER"),
    ("mundra", "ADANI"),            # Mundra Solar is Adani's module company
    ("tata power", "TATA"),
    ("tp solar", "TATA"),           # Tata Power's module company
    ("vikram", "VIKRAM"),
    ("adani", "ADANI"),
    ("ece (india)", "ECE"),
    ("goldi", "GOLDI"),
    ("rayzon", "RAYZON"),
    ("sangam", "SANGAM"),
    ("websol", "WEBSOL"),
    ("surya international", "SURYA"),
    ("rajasthan electronics", "REIL"),
)
# Inverter make text (often repeated brand names: "FUJIYAMA,UTL SOLAR") → dropdown value.
INVERTER_MAKES = (
    ("utl", "UTL"),
    ("fujiyama", "UTL"),
    ("goodwe", "GOODWE"),
    ("polycab", "Polycab"),
    ("ksolare", "KSOLARE"),
    ("k solare", "KSOLARE"),
    ("waaree", "WAAREE"),
    ("microtek", "Microtek Inverter"),
    ("pvblink", "Pv blink"),
    ("pv blink", "Pv blink"),
    ("xwatt", "Xwatt"),
    ("cathode", "CATHODE POWER"),
    ("solax", "SOLAX"),
    ("solis", "SOLIS"),
    ("ecosolex", "ECOSOLEX"),
    ("premier", "PREMIER"),
    ("qbits", "QBITS"),
    ("selec", "SELEC"),
    ("sma", "SMA"),
)
# Warranty given to a make the import adds to the dropdowns (the admin can change it there).
NEW_MAKE_WARRANTY = {"panel_company": "30 YEAR", "inverter_make": "10 YEAR"}

# Loans that are still alive: their bank goes into BANK_LOAN.
ACTIVE_LOAN_STATUSES = {"initiated", "sanctioned", "partial disburse", "disbursed"}

_MONTHS = {m: i for i, m in enumerate(
    ("JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"), start=1)}


def is_mis(header: list[str]) -> bool:
    return all(h in header for h in MIS_SIGNATURE)


def text(value) -> str | None:
    t = re.sub(r"\s+", " ", str(value if value is not None else "")).strip()
    return t or None


def mis_date(value) -> str | None:
    """'16-MAR-2024', '2026-09-02 00:00:00', '2025-05-27 04:02:40.62' → 'YYYY-MM-DD'."""
    if isinstance(value, datetime):
        return value.date().isoformat()
    t = str(value or "").strip()
    try:
        if m := re.fullmatch(r"(\d{1,2})-([A-Za-z]{3})-(\d{4})", t):
            mon = _MONTHS.get(m.group(2).upper())
            return datetime(int(m.group(3)), mon, int(m.group(1))).date().isoformat() if mon else None
        if m := re.match(r"(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$", t):
            return datetime(*(int(x) for x in m.groups())).date().isoformat()
    except ValueError:
        return None
    return None


def number(value) -> float | None:
    try:
        t = str(value).strip()
        return float(t) if t else None
    except (TypeError, ValueError):
        return None


def numbers(value) -> list[float]:
    """'1.00,1.00' → [1.0, 1.0]; unreadable parts are dropped."""
    return [n for n in (number(x) for x in str(value or "").split(",")) if n is not None]


def whole(value) -> int | None:
    n = number(value)
    return int(round(n)) if n is not None else None


def masked(value) -> bool:
    return "*" in str(value or "")


def map_make(raw, table) -> str | None:
    t = (text(raw) or "").lower()
    if not t:
        return None
    for keyword, value in table:
        if re.search(rf"(?<![a-z]){re.escape(keyword)}", t):
            return value
    return None


def panel_lines(mis: dict) -> list[dict]:
    """The portal's panel list, one line per (make, watt) with its count.
    'Make A,Make A' × '525,525' × '1,1' → [{make: UTL, watt: 525, qty: 2}]."""
    makes = [p.strip() for p in str(mis.get("panel_make") or "").split(",") if p.strip()]
    watts = numbers(mis.get("panel_watt"))
    qtys = numbers(mis.get("panel_qty"))
    if not watts or not qtys:
        return []
    n = max(len(watts), len(qtys))
    lines = Counter()
    for i in range(n):
        watt = watts[i] if i < len(watts) else watts[-1]
        qty = qtys[i] if i < len(qtys) else qtys[-1]
        make_text = makes[i] if i < len(makes) else (makes[-1] if makes else "")
        lines[(text(make_text) or "", int(round(watt)))] += qty
    return [{"make_text": m, "make": map_make(m, PANEL_MAKES), "watt": w, "qty": int(round(q))}
            for (m, w), q in lines.items()]


def panel_choice(lines: list[dict]) -> dict:
    """One make / watt / count for the customer form, from the portal's lines:
    the make and the watt with the most panels, and the total count."""
    if not lines:
        return {"make": None, "watt": None, "qty": None, "mixed_make": False, "mixed_watt": False, "unknown": []}
    by_make, by_watt = Counter(), Counter()
    for ln in lines:
        by_make[ln["make"]] += ln["qty"]
        by_watt[ln["watt"]] += ln["qty"]
    # Most panels first; on a tie the first listed (Counter keeps insertion order).
    make = max(by_make, key=lambda k: by_make[k])
    watt = max(by_watt, key=lambda k: by_watt[k])
    return {
        "make": make, "watt": watt, "qty": sum(ln["qty"] for ln in lines),
        "mixed_make": len(by_make) > 1, "mixed_watt": len(by_watt) > 1,
        "unknown": sorted({ln["make_text"] for ln in lines if not ln["make"] and ln["make_text"]}),
    }


def serials(value) -> list[str]:
    return [s.strip() for s in str(value or "").split(",") if s.strip()]


def loan_doc(mis: dict) -> dict | None:
    """Everything the portal has on the solar loan, or None when no loan was taken."""
    if (text(mis.get("loan_taken")) or "").lower() != "yes":
        return None
    t1_utr, t2_utr = text(mis.get("loan_t1_utr")), text(mis.get("loan_t2_utr"))
    return {
        "taken": True,
        "bank": text(mis.get("loan_bank")),
        "branch": text(mis.get("loan_branch")),
        "status": text(mis.get("loan_status")),
        "applied_on": mis_date(mis.get("loan_applied_on")),
        "sanctioned_on": mis_date(mis.get("loan_sanctioned_on")),
        "rejected_on": mis_date(mis.get("loan_rejected_on")),
        "tranche_1": {"date": mis_date(mis.get("loan_t1_on")), "amount": whole(mis.get("loan_t1_amount")),
                      "utr": t1_utr},
        "tranche_2": {"date": mis_date(mis.get("loan_t2_on")), "amount": whole(mis.get("loan_t2_amount")),
                      "utr": t2_utr,
                      # The portal copies the first tranche's UTR into the second.
                      "utr_unreliable": bool(t2_utr and t2_utr == t1_utr)},
    }


def loan_is_active(loan: dict | None) -> bool:
    return bool(loan) and (loan.get("status") or "").lower() in ACTIVE_LOAN_STATUSES


def portal_doc(mis: dict) -> dict:
    """The MIS details kept under the customer's `portal` (merged over what is there)."""
    lines = panel_lines(mis)
    return {
        "registration_no": text(mis.get("registration_no")),
        "district": text(mis.get("district")),
        "submitted_on": mis_date(mis.get("submitted_on")),
        "feasibility_kw": number(mis.get("feasibility_kw")),
        "feasibility_approved_on": mis_date(mis.get("feasibility_approved_on")),
        "feasibility_returned_on": mis_date(mis.get("feasibility_returned_on")),
        "feasibility_return_remarks": text(mis.get("feasibility_return_remarks")),
        "vendor_selected_on": mis_date(mis.get("vendor_selected_on")),
        "vendor_consent_on": mis_date(mis.get("vendor_consent_on")),
        "agreement_uploaded": (text(mis.get("agreement_uploaded")) or "").lower() == "yes",
        "agreement_uploaded_on": mis_date(mis.get("agreement_uploaded_on")),
        "installed_on": mis_date(mis.get("installed_on")),
        "installed_kw": number(mis.get("installed_kw")),
        "existing_kw": number(mis.get("existing_capacity")),
        "sanction_load_kw": number(mis.get("sanction_load")),
        "panel_lines": lines,
        "panel_serials": serials(mis.get("panel_serials")),
        "inverter_make_text": text(mis.get("inverter_make")),
        "inverter_kw": number(mis.get("inverter_capacity")),
        "inverter_qty": whole(mis.get("inverter_qty")),
        "inspection_status": text(mis.get("inspection_status")),
        "inspected_on": mis_date(mis.get("inspected_on")),
        "inspection_returned_on": mis_date(mis.get("inspection_returned_on")),
        "inspection_return_comment": text(mis.get("inspection_return_comment")),
        "subsidy_amount": whole(mis.get("subsidy_amount")) or None,
        "subsidy_redeemed_on": mis_date(mis.get("subsidy_redeemed_on")),
        "subsidy_verified_on": mis_date(mis.get("subsidy_verified_on")),
        "subsidy_disbursed_on": mis_date(mis.get("subsidy_disbursed_on")),
        "subsidy_returned_on": mis_date(mis.get("subsidy_returned_on")),
        "subsidy_returned_to": text(mis.get("subsidy_returned_to")),
        "subsidy_return_comment": text(mis.get("subsidy_return_comment")),
        "last_comment": text(mis.get("last_comment")),
        "last_comment_on": mis_date(mis.get("last_comment_on")),
    }


# Portal values a newer file may leave blank without wiping the one stored:
# a subsidy amount the portal once gave stays until a file gives another.
KEEP_WHEN_BLANK = ("subsidy_amount",)


def merge_portal(stored, new: dict) -> dict:
    """The `portal` sub-document after an import: `new` over `stored`, except
    that a KEEP_WHEN_BLANK key `new` leaves blank keeps its stored value."""
    merged = {**(stored or {}), **new}
    for key in KEEP_WHEN_BLANK:
        if new.get(key) in (None, "", 0) and (stored or {}).get(key) not in (None, "", 0):
            merged[key] = stored[key]
    return merged


# Checklist step → the portal date that completes it (only fills a missing date).
STEP_DATE_SOURCES = {
    "inverter": "installed_on",
    "panels": "installed_on",
    "net_meter": "inspected_on",
    "subsidy_received": "subsidy_disbursed_on",
}


def step_dates(mis: dict) -> dict:
    return {step: d for step, col in STEP_DATE_SOURCES.items() if (d := mis_date(mis.get(col)))}


def read_row(values: dict, n: int) -> dict:
    """One MIS line → the importer's row (same keys as the plain list) + `mis`."""
    mis = {k: values.get(col) for k, col in MIS_HEADERS.items()}
    phone = None if masked(mis["phone"]) else text(mis["phone"])
    return {
        "excel_row": n,
        "source": "mis",
        "app_no": text(mis["app_no"]),
        "circle": text(mis["circle"]),
        "division": text(mis["division"]),
        "sub_division": text(mis["sub_division"]),
        # Excel-style text marker: "'122963100599".
        "consumer_no": (text(mis["consumer_no"]) or "").lstrip("'") or None,
        "name": text(mis["name"]),
        "phone": phone,
        "capacity": number(mis["capacity"]),
        "status": text(mis["status"]),
        "submitted_on": mis_date(mis["submitted_on"]),
        "reverification": None,
        "duplicate": None,
        "mis": mis,
    }


def customer_fill(mis: dict, catalog) -> tuple[dict, list[str], list[dict]]:
    """Customer fields the MIS line can fill, the problems found, and the
    dropdown items they need that don't exist yet ({type, value, warranty?})."""
    fields, problems, new_items = {}, [], []

    def pick(list_type, value, warranty=None):
        """The dropdown's spelling of `value`, adding it to new_items when missing."""
        item = catalog.find(list_type, value)
        if item:
            return item["value"]
        new_items.append({"type": list_type, "value": value, **({"warranty": warranty} if warranty else {})})
        return value

    if address := text(mis.get("address")):
        fields["CONSUMER_ADDRESS"] = address
    if (kw := number(mis.get("capacity"))) and kw > 0:
        fields["SANCTIONED_CAPACITY"] = kw

    choice = panel_choice(panel_lines(mis))
    for unknown in choice["unknown"]:
        problems.append(f"Panel make not in the mapping: {unknown}")
    if choice["mixed_make"]:
        problems.append("Mixed panel makes: " + ", ".join(
            f"{ln['qty']} × {ln['make'] or ln['make_text']}" for ln in panel_lines(mis)))
    if choice["mixed_watt"]:
        problems.append("Mixed panel watts: " + ", ".join(f"{ln['qty']} × {ln['watt']} W" for ln in panel_lines(mis))
                        + f" (stored as {choice['qty']} × {choice['watt']} W)")
    if choice["make"]:
        fields["PANEL_COMPANY"] = pick("panel_company", choice["make"], NEW_MAKE_WARRANTY["panel_company"])
    if choice["watt"]:
        pick("panel_watt", str(choice["watt"]))
        fields["PANEL_WATT"] = choice["watt"]
    if choice["qty"]:
        fields["NO_OF_PANEL"] = choice["qty"]

    inverter_text = text(mis.get("inverter_make"))
    if inverter_text:
        make = map_make(inverter_text, INVERTER_MAKES)
        if make:
            fields["INVERTER_MAKE"] = pick("inverter_make", make, NEW_MAKE_WARRANTY["inverter_make"])
        else:
            problems.append(f"Inverter make not in the mapping: {inverter_text}")
    if (ikw := number(mis.get("inverter_capacity"))) and ikw > 0:
        pick("inverter_capacity", f"{ikw:g}")
        fields["INVERTER_CAPACITY"] = round(ikw, 3)

    loan = loan_doc(mis)
    if loan_is_active(loan) and loan.get("bank"):
        item = catalog.find("bank", loan["bank"])
        if item:
            fields["BANK_LOAN"] = item["value"]
        else:
            problems.append(f"Loan bank not in the bank list: {loan['bank']}")
    return fields, problems, new_items
