"""Option lists for the customer form ("catalog").

Dealers, districts, cities, banks and equipment (inverter makes/capacities,
panel companies/watts) live in the `catalog_items` collection, one document per
option:

    { type, value, key, warranty?, parent?, active, created_by, created_at, updated_at }

  • `value` is what gets copied onto a customer (DEALER_NAME, INVERTER_MAKE …)
    and printed on documents. Customers store the text itself, not a reference,
    so a rename also renames every customer carrying the text, and an option
    is deleted only while nothing uses it (services/catalog_usage.py). Hiding
    (`active=False`) stops offering it while old customers keep their value.
  • `key` is the lower-cased value; a unique (type, key) index blocks
    "Polycab" / "polycab" duplicates.
  • `warranty` exists only on makes (inverter / panel) and auto-fills the
    customer's guarantee field when that make is picked.
  • `phone` exists only on dealers and workers: a 10-digit mobile number, used
    by the Request payments page to WhatsApp the dealer and by the Today page
    to WhatsApp a worker their assigned customers.
  • `tasks` exists only on workers: the office tasks they do (WORKER_TASKS keys).
    None / empty = a site worker (every site job and the net meter); a worker
    with tasks is offered only for those office steps.
  • `parent` exists only on cities: the district (its text) the city is in, so
    the form can offer just that district's cities.
  • Only an admin adds options (the Dropdown Lists screen). The customer form
    can only pick an active option (services/catalog_rules.py) — nobody else
    can grow a list by typing a new value.

Values are normalised to one format ("7 kW", "550") because the inventory panel
groups stock by the exact text — "7kw" and "7 kW" would otherwise split into
two stock lines.
"""
import re
from typing import Literal, Optional, List

from pydantic import BaseModel

CatalogType = Literal[
    "dealer",
    "district",
    "city",
    "bank",
    "inverter_make",
    "inverter_capacity",
    "panel_company",
    "panel_watt",
    "worker",
]

# Order here is the tab order in the admin screen.
#   parent: items carry a `parent` value taken from this list
CATALOG_TYPES: dict[str, dict] = {
    "dealer":            {"label": "Dealers",             "format": "text", "warranty": False,
                          "phone": True},
    "district":          {"label": "Districts",           "format": "text", "warranty": False},
    "city":              {"label": "Cities",              "format": "text", "warranty": False,
                          "parent": "district"},
    "bank":              {"label": "Banks",               "format": "text", "warranty": False},
    "inverter_make":     {"label": "Inverter Makes",      "format": "text", "warranty": True},
    "inverter_capacity": {"label": "Inverter Capacities", "format": "kw",   "warranty": False},
    "panel_company":     {"label": "Panel Companies",     "format": "text", "warranty": True},
    "panel_watt":        {"label": "Panel Watts",         "format": "watt", "warranty": False},
    # The task workers: every active one without `tasks` is offered as "Done
    # by" / Assign for every site job and the net meter (services/workers); one
    # with `tasks` only for those office steps. The Today page WhatsApps a worker
    # the customers assigned to them. Hide one to take them off the lists.
    "worker":            {"label": "Workers",             "format": "text", "warranty": False,
                          "phone": True, "tasks": True},
}

# Office tasks a worker can be set to do (Dropdown Lists → Workers → Does):
# key → label and the checklist steps it covers. Who does them is data (the
# worker's `tasks`), never code.
WORKER_TASKS: dict[str, dict] = {
    "documents": {"label": "Documents ready", "steps": ["document_upload"]},
    "dcr_rts":   {"label": "DCR & RTS", "steps": ["dcr_ready", "rts_upload"]},
}

# Districts and their cities (talukas), from the company's list of the five
# districts it works in. Chhatrapati Sambhajinagar (formerly Aurangabad) is
# written in full, as the government does; its Urban and Rural talukas are one
# entry. "Baglan (Satana)" is listed as Satana, the name people use.
DISTRICT_CITIES: dict[str, list[str]] = {
    "Jalgaon": [
        "Jalgaon", "Jamner", "Erandol", "Dharangaon", "Parola", "Bhusawal",
        "Bodwad", "Muktainagar", "Yawal", "Raver", "Amalner", "Chopda",
        "Pachora", "Bhadgaon", "Chalisgaon",
    ],
    "Dhule": ["Dhule", "Sakri", "Shirpur", "Shindkheda"],
    "Nashik": [
        "Nashik", "Igatpuri", "Trimbakeshwar", "Dindori", "Peth", "Kalwan",
        "Surgana", "Chandwad", "Deola", "Satana", "Malegaon", "Nandgaon",
        "Yeola", "Niphad", "Sinnar",
    ],
    "Chhatrapati Sambhajinagar": [
        "Chhatrapati Sambhajinagar", "Phulambri", "Sillod", "Soegaon", "Vaijapur",
        "Gangapur", "Paithan", "Kannad", "Khultabad",
    ],
    "Jalna": [
        "Jalna", "Badnapur", "Ambad", "Ghansawangi", "Bhokardan", "Jafrabad",
        "Partur", "Mantha",
    ],
}

# Banks offered for the customer's solar loan. Anyone can type in a bank that
# isn't here; it's added to the list when the customer is saved.
BANKS: list[str] = [
    # Public sector
    "Bank of Baroda", "Bank of India", "Bank of Maharashtra", "Canara Bank",
    "Central Bank of India", "Indian Bank", "Indian Overseas Bank",
    "Punjab & Sind Bank", "Punjab National Bank", "State Bank of India",
    "UCO Bank", "Union Bank of India",
    # Private sector
    "Axis Bank", "Bandhan Bank", "City Union Bank", "CSB Bank", "DCB Bank",
    "Dhanlaxmi Bank", "Federal Bank", "HDFC Bank", "ICICI Bank", "IDBI Bank",
    "IDFC FIRST Bank", "IndusInd Bank", "Jammu & Kashmir Bank", "Karnataka Bank",
    "Karur Vysya Bank", "Kotak Mahindra Bank", "Nainital Bank", "RBL Bank",
    "South Indian Bank", "Tamilnad Mercantile Bank", "Yes Bank",
    # Small finance
    "AU Small Finance Bank", "Capital Small Finance Bank",
    "Equitas Small Finance Bank", "ESAF Small Finance Bank",
    "Jana Small Finance Bank", "Shivalik Small Finance Bank",
    "Suryoday Small Finance Bank", "Ujjivan Small Finance Bank",
    "Unity Small Finance Bank", "Utkarsh Small Finance Bank",
    # Foreign
    "DBS Bank India", "HSBC", "Standard Chartered Bank",
    # Regional rural
    "Maharashtra Grameen Bank",
    # Co-operative (Maharashtra)
    "Maharashtra State Co-operative Bank",
    "Jalgaon District Central Co-operative Bank",
    "Dhule & Nandurbar District Central Co-operative Bank",
    "Nashik District Central Co-operative Bank",
    "Chhatrapati Sambhajinagar District Central Co-operative Bank",
    "Jalna District Central Co-operative Bank",
    "Jalgaon Janata Sahakari Bank", "Jalgaon People's Co-operative Bank",
    "Nashik Merchants' Co-operative Bank", "Deogiri Nagari Sahakari Bank",
    "Janata Sahakari Bank", "Saraswat Co-operative Bank",
    "Cosmos Co-operative Bank", "TJSB Sahakari Bank", "Abhyudaya Co-operative Bank",
    "Apna Sahakari Bank", "Bharat Co-operative Bank", "NKGSB Co-operative Bank",
    "SVC Co-operative Bank", "Kalyan Janata Sahakari Bank",
]

# Spellings that were replaced, per list: old → standard. On startup
# (core/database.rename_catalog_values) list items, the cities filed under a
# renamed district, and customers using an old spelling are all moved to the
# standard one.
RENAMED_VALUES: dict[str, dict[str, str]] = {
    "district": {"CH. Sambhaji Nagar": "Chhatrapati Sambhajinagar"},
    "city": {"CH. Sambhaji Nagar": "Chhatrapati Sambhajinagar"},
    "bank": {
        "CH. Sambhaji Nagar District Central Co-operative Bank":
            "Chhatrapati Sambhajinagar District Central Co-operative Bank",
    },
}

# Seeded the first time a list is empty. An entry is a value, or
# (value, warranty) for makes, or (value, {"parent": district}) for cities.
DEFAULTS: dict[str, list] = {
    "district": list(DISTRICT_CITIES),
    "city": [(c, {"parent": d}) for d, cities in DISTRICT_CITIES.items() for c in cities],
    "bank": BANKS,
    "dealer": [
        "Devicharan Katkar", "Sadguru electronic", "Pravin Ranalkar",
        "Rajesh Khona Pachora", "Somnath Chaudhary", "Santosh Gadia",
        "Nilkanth Salunkhe", "Adiwal Pachora", "Balasaheb Karmad",
        "Satish Khairnar Bhoras", "Sudhir kumbhar", "Sagar Rajput", "Office",
    ],
    "inverter_make": [
        ("UTL", "10 YEAR"), ("WAAREE", "10 YEAR"), ("APS", "10 YEAR"),
        ("KSOLARE", "10 YEAR"), ("GOODWE", "10 YEAR"), ("Xwatt", "10 YEAR"),
        ("Polycab", "8 YEAR"), ("Microtek Inverter", "10 YEAR"),
        ("Pv blink", "10 YEAR"),
    ],
    "inverter_capacity": [
        "1 kW", "2 kW", "3 kW", "3.3 kW", "3.6 kW", "4 kW", "4.6 kW",
        "5 kW", "5.5 kW", "6 kW", "8 kW", "10 kW", "12 kW", "15 kW", "20 kW",
    ],
    "panel_company": [
        ("UTL", "27 YEAR"), ("ADANI", "30 YEAR"), ("WAAREE", "30 YEAR"),
        ("TATA", "30 YEAR"), ("PREMIER", "30 YEAR"), ("APS", "30 YEAR"),
    ],
    "panel_watt": [
        "500", "525", "530", "540", "545", "550", "570", "575", "580",
        "585", "590", "600", "610", "615", "620",
    ],
}

_NUMBER = re.compile(r"^\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]*)\s*$")


def _fmt_number(n: float) -> str:
    """3.30 → '3.3', 7.0 → '7'."""
    return f"{n:.3f}".rstrip("0").rstrip(".")


def normalize_value(type_: str, raw) -> str:
    """Clean an option value into its canonical form. Raises ValueError."""
    text = re.sub(r"\s+", " ", str(raw or "")).strip()
    if not text:
        raise ValueError("Enter a value")
    if len(text) > 80:
        raise ValueError("Keep it under 80 characters")
    fmt = CATALOG_TYPES[type_]["format"]
    if fmt == "text":
        return text
    m = _NUMBER.match(text)
    unit = (m.group(2).lower() if m else "")
    if fmt == "kw":
        if not m or unit not in ("", "kw"):
            raise ValueError("Enter the capacity in kW, e.g. 7 or 3.3")
        n = float(m.group(1))
        if not 0 < n <= 1000:
            raise ValueError("Capacity must be between 0 and 1000 kW")
        return f"{_fmt_number(n)} kW"
    if fmt == "watt":
        if not m or unit not in ("", "w", "wp"):
            raise ValueError("Enter the panel watt as a number, e.g. 550")
        n = float(m.group(1))
        if not 0 < n <= 5000:
            raise ValueError("Panel watt must be between 0 and 5000")
        return _fmt_number(n)
    return text


def normalize_warranty(raw) -> str:
    """'10', '10 years', '10 YEAR' → '10 YEAR' (the format templates print)."""
    m = re.match(r"^\s*(\d{1,3})\s*(?:y|yr|yrs|year|years)?\s*$", str(raw or ""), re.I)
    if not m or int(m.group(1)) == 0:
        raise ValueError("Enter the warranty in years, e.g. 10")
    return f"{int(m.group(1))} YEAR"


def normalize_phone(raw) -> Optional[str]:
    """A dealer's mobile: 10 digits (spaces, dashes and a leading +91 / 0 are
    dropped). Blank → None."""
    digits = re.sub(r"\D", "", str(raw or ""))
    if not digits:
        return None
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]
    if len(digits) != 10:
        raise ValueError("Enter a 10-digit mobile number")
    return digits


def normalize_tasks(raw) -> Optional[List[str]]:
    """A worker's office tasks: known WORKER_TASKS keys, in that order, no
    repeats. Empty → None (a site worker)."""
    if raw is None:
        return None
    if isinstance(raw, str):
        raw = [raw]
    keys = {str(k).strip() for k in raw if str(k or "").strip()}
    bad = keys - set(WORKER_TASKS)
    if bad:
        raise ValueError(f"Unknown task: {', '.join(sorted(bad))}")
    return [k for k in WORKER_TASKS if k in keys] or None


def value_key(value: str) -> str:
    return value.lower()


def sort_key(type_: str, value: str):
    """Numeric lists sort by number; text lists alphabetically."""
    if CATALOG_TYPES[type_]["format"] in ("kw", "watt"):
        m = _NUMBER.match(value)
        return (0, float(m.group(1)) if m else 0.0, value)
    return (0, 0.0, value.lower())


def item_to_out(doc: dict) -> dict:
    out = {
        "id": str(doc["_id"]),
        "type": doc["type"],
        "value": doc["value"],
        "active": doc.get("active", True),
    }
    if CATALOG_TYPES.get(doc["type"], {}).get("warranty"):
        out["warranty"] = doc.get("warranty") or ""
    if CATALOG_TYPES.get(doc["type"], {}).get("parent"):
        out["parent"] = doc.get("parent")
    if CATALOG_TYPES.get(doc["type"], {}).get("phone"):
        out["phone"] = doc.get("phone")
    if CATALOG_TYPES.get(doc["type"], {}).get("tasks"):
        out["tasks"] = doc.get("tasks") or []
    return out


class CatalogItemCreate(BaseModel):
    type: CatalogType
    value: str
    warranty: Optional[str] = None
    parent: Optional[str] = None  # cities: the district
    phone: Optional[str] = None   # dealers: 10-digit mobile
    tasks: Optional[List[str]] = None  # workers: office tasks (WORKER_TASKS keys)


class CatalogItemUpdate(BaseModel):
    value: Optional[str] = None   # rename (text lists only; customers follow)
    warranty: Optional[str] = None
    active: Optional[bool] = None
    parent: Optional[str] = None  # cities: the district ("" clears it)
    phone: Optional[str] = None   # dealers: 10-digit mobile ("" clears it)
    tasks: Optional[List[str]] = None  # workers: office tasks ([] = site worker)
