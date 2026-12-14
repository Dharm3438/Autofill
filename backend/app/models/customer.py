"""
Customer data model.

Every field is stored with a real type so the database can sort, filter and
calculate on it directly:

  • money      — whole rupees (int):        SYSTEM_COST, AGREEMENT_SYSTEM_COST
  • capacity   — kW (float):                SOLAR_CAPACITY, SANCTIONED_CAPACITY, INVERTER_CAPACITY
  • counts     — int:                       PANEL_WATT (W per panel), NO_OF_PANEL
  • dates      — "YYYY-MM-DD" (validated):  CONSUMER_APP_DATE, SUBSIDY_APP_DATE
  • ids        — digits only, exact length:  phone 10, Aadhaar 12 (typed spaces dropped), pin code 6,
                                            consumer no 12, application no 8. Subsidy portal app no is
                                            stored upper-case. Consumer no, phone, Aadhaar, application no
                                            and subsidy app no are unique (customers router + indexes).
  • yes / no   — bool:                      NAME_CHANGE (false when not sent),
                                            INSPECTION_DONE (false for a new customer; a
                                            record without it reads by category: see
                                            inspection_done)
  • fixed lists — INSTALLATION_TYPE ("Residential" / "Commercial"), PHASE ("Single Phase" /
                 "Three Phase"); typed case is tidied, anything else is refused. Required
                 (customers from before these existed may have null until edited).
  • zone       — ZONE: the DISCOM zone of the consumer no ("U", "R1", "R2", ...): free
                 text, stored upper-case, optional; the form suggests the zones in use.
  • choices    — from the catalog (catalog_items), checked by services/catalog_rules.py:
                 inverter make/capacity, panel company/watt must be active items;
                 dealer, district, city, bank (BANK_LOAN, null = no loan) take any
                 value, and a new one is added to its list
  • serials    — comma-separated text ("A1, A2, A3")
  • blank      — stored as null, never ""

Derived on the server at every save (never accepted from the client):
  TOTAL_PANEL_CAPACITY (W), INVERTER_GUARANTEE / PANEL_GUARANTEE (years, from
  the make's warranty in the catalog), REGISTERED_DATE (see registered_date).

How these values are printed (DD-MM-YYYY, 1,50,000, ...) is decided in one
place: services/formatting.py.
"""
import re
from datetime import date, datetime
from typing import Annotated, List, Optional

from pydantic import AfterValidator, BaseModel, BeforeValidator, EmailStr, Field

from ..core.localtime import BUSINESS_TZ



# Admin-facing label for every customer field. Used in validation messages and
# the "missing fields" report before document generation.
FIELD_LABELS = {
    "CONSUMER_NAME":            "Consumer Name",
    "CONSUMER_ADDRESS":         "Address",
    "PIN_CODE":                 "Pin Code",
    "CONSUMER_PHONE":           "Phone",
    "CONSUMER_EMAIL":           "Email",
    "CONSUMER_AADHAR":          "Aadhaar Number",
    "CONSUMER_NO":              "Consumer No",
    "ZONE":                     "Zone",
    "DEALER_NAME":              "Dealer Name",
    "CONSUMER_APP_NO":          "Application No",
    "CONSUMER_APP_DATE":        "Application Date",
    "SUBSIDY_APP_NO":           "Subsidy Portal Application No",
    "SUBSIDY_APP_DATE":         "Subsidy Portal Application Date",
    "SANCTIONED_CAPACITY":      "Sanctioned Capacity",
    "BANK_LOAN":                "Bank Loan",
    "NAME_CHANGE":              "Name Change",
    "INSPECTION_DONE":          "Inspection Done",
    "SOLAR_CAPACITY":           "Solar Capacity",
    "INSTALLATION_TYPE":        "Residential / Commercial",
    "PHASE":                    "Phase",
    "INVERTER_MAKE":            "Inverter Make",
    "INVERTER_CAPACITY":        "Inverter Capacity",
    "INVERTER_GUARANTEE":       "Inverter Guarantee",
    "INVERTER_SR_NO":           "Inverter Serial No",
    "PANEL_COMPANY":            "Panel Company",
    "PANEL_WATT":               "Panel Watt",
    "NO_OF_PANEL":              "No of Panels",
    "TOTAL_PANEL_CAPACITY":     "Total Panel Capacity",
    "REGISTERED_DATE":          "Registered Date",
    "PANEL_GUARANTEE":          "Panel Guarantee",
    "CELL_MANUFACTURER":        "Cell Manufacturer",
    "INSTALLATION_DATE":        "Installation Date",
    "INSTALLATION_CITY":        "Installation City",
    "INSTALLATION_DISTRICT":    "Installation District",
    "DISCOM_REGISTERED_OFFICE": "DISCOM Registered Office",
    "SYSTEM_COST":              "System Cost",
    "AGREEMENT_SYSTEM_COST":    "Agreement System Cost",
    "NOTES":                    "Notes",
}


def field_label(key: str) -> str:
    return FIELD_LABELS.get(key) or key.replace("_", " ").title()


# Fields the customer form requires. Email and application no/date are
# deliberately optional. Enforced on create, and on
# update so a required field can't be blanked out.
REQUIRED_CUSTOMER_FIELDS = (
    "CONSUMER_NAME", "CONSUMER_ADDRESS", "PIN_CODE", "CONSUMER_PHONE", "CONSUMER_AADHAR",
    "CONSUMER_NO", "DEALER_NAME",
    "SOLAR_CAPACITY", "INSTALLATION_TYPE", "PHASE", "INVERTER_MAKE", "INVERTER_CAPACITY", "PANEL_COMPANY",
    "PANEL_WATT", "NO_OF_PANEL",
    "INSTALLATION_DISTRICT", "INSTALLATION_CITY", "DISCOM_REGISTERED_OFFICE", "SYSTEM_COST",
)


# Every field a customer's record should end up with (the form's order). The
# Installations page filters and sorts on the ones still blank, so the office
# can fill them in. Left out: email and bank loan (optional), name change (a
# tick box), inverter serial no (only known after installation), the agreement
# cost (documents only) and everything the server derives.
EXPECTED_CUSTOMER_FIELDS = (
    "CONSUMER_NAME", "CONSUMER_NO", "CONSUMER_ADDRESS", "PIN_CODE", "SANCTIONED_CAPACITY",
    "CONSUMER_PHONE", "CONSUMER_AADHAR", "DEALER_NAME",
    "CONSUMER_APP_NO", "CONSUMER_APP_DATE", "SUBSIDY_APP_NO", "SUBSIDY_APP_DATE",
    "INVERTER_MAKE", "INVERTER_CAPACITY", "PANEL_COMPANY", "PANEL_WATT", "NO_OF_PANEL",
    "SOLAR_CAPACITY", "INSTALLATION_TYPE", "PHASE",
    "INSTALLATION_DISTRICT", "INSTALLATION_CITY", "DISCOM_REGISTERED_OFFICE", "SYSTEM_COST",
)


# Required fields an edit may leave blank while the customer still lacks them
# (the Aadhaar is often not known yet). Every other required field must be
# filled on edit too. Adding a customer always needs them all.
EDIT_MAY_STAY_BLANK = ("CONSUMER_AADHAR",)


def missing_required_fields(
    data: dict, partial: bool = False, current: Optional[dict] = None,
    may_stay_blank: Optional[tuple] = EDIT_MAY_STAY_BLANK,
) -> List[str]:
    """
    Labels of required fields that are blank (None) in `data`.
    partial=True (updates): `data` holds only the fields that were sent, so an
    omitted field is fine but one sent blank is not.
    current (updates): the stored customer. The edit form sends every field
    back, so a field in `may_stay_blank` the customer never had may stay blank;
    blanking one after it held a value is refused. may_stay_blank=None lets any
    field stay blank (imported customers, see is_imported, arrive without most
    required fields).
    """
    def stays_blank(key):
        return (
            current is not None and current.get(key) is None
            and (may_stay_blank is None or key in may_stay_blank)
        )

    return [
        field_label(key)
        for key in REQUIRED_CUSTOMER_FIELDS
        if (key in data if partial else True) and data.get(key) is None
        and not stays_blank(key)
    ]


# ── Old / new customers ───────────────────────────────────────────────────────
# customer_category: "new" = every customer registered on or after NEW_FROM
# (1 April 2026, by REGISTERED_DATE — the portal date) and every customer created
# in the app; "old" = imported from the portal and registered before NEW_FROM.
# Finishing the work never changes it. Set by the server (never by the form).
# A customer without the field counts as new.
CUSTOMER_CATEGORIES = ("new", "old")
NEW_FROM = "2026-04-01"


def category_query(category: str) -> dict:
    """Mongo filter for a category ("" = no filter). Raises ValueError if unknown."""
    if not category:
        return {}
    if category not in CUSTOMER_CATEGORIES:
        raise ValueError(f"Unknown category: {category}")
    return {"customer_category": "old"} if category == "old" else {"customer_category": {"$ne": "old"}}


# Sales and Request payments look only at these: "new" customers not on hold.
NEW_NOT_ON_HOLD = {**category_query("new"), "on_hold": None}


# Where the site is: a search for a town ("Chalisgaon") lists every customer
# whose city, district or DISCOM office carries it.
PLACE_FIELDS = ("INSTALLATION_CITY", "INSTALLATION_DISTRICT", "DISCOM_REGISTERED_OFFICE")
# What the Customers and Installations search box looks in.
SEARCH_FIELDS = ("CONSUMER_NAME", "CONSUMER_PHONE", "CONSUMER_NO", "SUBSIDY_APP_NO", "CONSUMER_APP_NO",
                 *PLACE_FIELDS)
# The fields a misspelt word is matched against (names and places; never numbers).
FUZZY_FIELDS = ("CONSUMER_NAME", *PLACE_FIELDS)


# Separators people type inside a number ("98765 43210", "1234-5678-9012").
_NUMBER_TOKEN = re.compile(r"^[\d\-/.]*\d[\d\-/.]*$")
# Punctuation trimmed from the ends of a typed word ("Chavan," → "chavan").
_WORD_EDGES = ".,;:()\"'"
SEARCH_MAX_WORDS = 10


def search_words(text: str) -> list[str]:
    """The search box text as words. A number typed with spaces or dashes
    ("98765 43210", "1234-5678") becomes one run of digits, so it still finds
    the stored number, which is digits only."""
    words = []
    prev_number = False
    for raw in (text or "").split():
        # Only punctuation ("(", "."): keep it as typed, so it matches literally.
        word = raw.strip(_WORD_EDGES) or raw
        if _NUMBER_TOKEN.match(word):
            digits = re.sub(r"\D", "", word)
            if prev_number:
                words[-1] += digits      # "98765 43210" → "9876543210"
            else:
                words.append(digits)
            prev_number = True
            continue
        words.append(word)
        prev_number = False
    return words[:SEARCH_MAX_WORDS]


def search_query(text: str) -> dict:
    """Mongo filter for the search box ("" = no filter). The text is split into
    words and a customer matches when EVERY word appears somewhere in its name,
    phone, consumer no, subsidy portal app no, application no, city, district
    or DISCOM office — in any order, ignoring case. So "Ravindra Chavan" finds
    "Ravindra Govind Chavan", "Chavan 9876" finds the Chavan whose phone has
    9876, and "Patil Chalisgaon" finds the Patils of Chalisgaon. Words are literal text
    (regex characters escaped)."""
    words = search_words(text)
    if not words:
        return {}
    return {"$and": [
        {"$or": [{f: {"$regex": re.escape(w), "$options": "i"}} for f in SEARCH_FIELDS]}
        for w in words
    ]}


def portal_date_query(date_from: str = "", date_to: str = "") -> dict:
    """Mongo filter on the portal application date (SUBSIDY_APP_DATE, from the
    government portal list), both ends included. Raises ValueError for a date
    that isn't YYYY-MM-DD."""
    cond = {}
    for op, value in (("$gte", date_from), ("$lte", date_to)):
        if not value:
            continue
        try:
            cond[op] = date.fromisoformat(value).isoformat()
        except ValueError:
            raise ValueError(f"Date must be YYYY-MM-DD: {value}")
    return {"SUBSIDY_APP_DATE": cond} if cond else {}


# The "In portal / Portal missing" badges. `portal_found` is set by
# scripts/mark_portal_found.py from the portal's application list (matched on
# consumer number); a customer without it (added since) counts as missing.
PORTAL_QUERIES = {
    "found": {"portal_found": True},
    "missing": {"portal_found": {"$ne": True}},
}


def portal_query(portal: str = "") -> dict:
    """Mongo filter for `?portal=found|missing` ('' = everyone). ValueError otherwise."""
    if not portal:
        return {}
    if portal not in PORTAL_QUERIES:
        raise ValueError(f"Unknown portal filter: {portal}")
    return dict(PORTAL_QUERIES[portal])


# Inspection done? Stored as INSPECTION_DONE (a tick box on the customer form).
# Customers saved before the field existed have none: an "old" one counts as
# done, everyone else as pending. The same rule in Python (inspection_done)
# and as MongoDB queries (INSPECTION_QUERIES), so rows, prints and the filter agree.
def inspection_done(customer: dict) -> bool:
    v = customer.get("INSPECTION_DONE")
    if isinstance(v, bool):
        return v
    return customer.get("customer_category") == "old"


_NO_INSPECTION_VALUE = {"INSPECTION_DONE": {"$nin": [True, False]}}
INSPECTION_QUERIES = {
    "done": {"$or": [
        {"INSPECTION_DONE": True},
        {**_NO_INSPECTION_VALUE, "customer_category": "old"},
    ]},
    "pending": {"$or": [
        {"INSPECTION_DONE": False},
        {**_NO_INSPECTION_VALUE, "customer_category": {"$ne": "old"}},
    ]},
}


def is_imported(customer: dict) -> bool:
    """Added by scripts/import_portal.py (may lack required fields)."""
    return bool(customer.get("import_batch"))


# ── Field types ───────────────────────────────────────────────────────────────

def _blank_to_none(v):
    """The form sends "" for an empty box: store that as null."""
    if v is None:
        return None
    if isinstance(v, str):
        v = v.strip()
        return v or None
    return v


def _digits(n: int, what: str, allow_spaces: bool = False):
    """Exactly `n` digits and nothing else. Spaces are dropped first only when
    `allow_spaces` (an Aadhaar number is typed as "1234 5678 9012")."""
    def check(v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        if allow_spaces:
            v = re.sub(r"\s+", "", v)
        if not re.fullmatch(rf"\d{{{n}}}", v):
            raise ValueError(f"must be {what}")
        return v
    return check


_phone = _digits(10, "a 10-digit mobile number (numbers only)")
_aadhaar = _digits(12, "12 digits (numbers only)", allow_spaces=True)
_consumer_no = _digits(12, "12 digits (numbers only)")
_app_no = _digits(8, "8 digits (numbers only)")


def _upper(v: Optional[str]) -> Optional[str]:
    return None if v is None else v.upper()


def _pin_code(v: Optional[str]) -> Optional[str]:
    if v is None:
        return None
    if not re.fullmatch(r"[1-9]\d{5}", v):
        raise ValueError("must be a 6-digit pin code (numbers only)")
    return v


ZONE_MAX = 20


def _zone(v: Optional[str]) -> Optional[str]:
    """'  r1 ' -> 'R1': one spelling per zone, so the suggestions don't repeat."""
    if v is None:
        return None
    v = " ".join(v.split()).upper()
    if len(v) > ZONE_MAX:
        raise ValueError(f"must be at most {ZONE_MAX} characters")
    return v or None


def _yes_no(v):
    """Tick box: a blank / missing answer is "no"."""
    return False if v is None or v == "" else v


# Fixed choices (not catalog lists): the same wording as the Quotations page.
INSTALLATION_TYPES = ("Residential", "Commercial")
PHASES = ("Single Phase", "Three Phase")


def _one_of(choices, label):
    def check(v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        key = " ".join(str(v).split()).lower()
        for c in choices:
            if c.lower() == key:
                return c
        raise ValueError(f"{label} must be {' or '.join(choices)}")
    return check


def normalize_serials(v: Optional[str]) -> Optional[str]:
    """'A1,A2 ,  A3\\nA4' -> 'A1, A2, A3, A4' (commas or new lines separate)."""
    if v is None:
        return None
    parts = [p.strip() for p in re.split(r"[,\n]", v)]
    return ", ".join(p for p in parts if p) or None


def _round_kw(v: Optional[float]) -> Optional[float]:
    return None if v is None else round(v, 3)


Blank = BeforeValidator(_blank_to_none)
Text = Annotated[Optional[str], Blank]
Rupees = Annotated[Optional[Annotated[int, Field(ge=0)]], Blank]
Kw = Annotated[Optional[Annotated[float, Field(gt=0, le=10000)]], Blank, AfterValidator(_round_kw)]
Count = Annotated[Optional[Annotated[int, Field(ge=1)]], Blank]
Day = Annotated[Optional[date], Blank]
# A validated date that stays a "YYYY-MM-DD" string after validation (for
# models whose values are stored as-is rather than through to_store()).
IsoDay = Annotated[Day, AfterValidator(lambda d: d.isoformat() if d else None)]
Serials = Annotated[Optional[str], Blank, AfterValidator(normalize_serials)]


class CustomerCreate(BaseModel):
    CONSUMER_NAME: Text = None
    CONSUMER_ADDRESS: Text = None
    PIN_CODE: Annotated[Text, AfterValidator(_pin_code)] = None
    CONSUMER_PHONE: Annotated[Text, AfterValidator(_phone)] = None
    CONSUMER_EMAIL: Annotated[Optional[EmailStr], Blank] = None
    CONSUMER_AADHAR: Annotated[Text, AfterValidator(_aadhaar)] = None
    CONSUMER_NO: Annotated[Text, AfterValidator(_consumer_no)] = None
    # DISCOM zone of the consumer no ("U", "R1", "R2"...). Optional; printed next
    # to the consumer no on the Customer Details sheet.
    ZONE: Annotated[Text, AfterValidator(_zone)] = None
    DEALER_NAME: Text = None
    SANCTIONED_CAPACITY: Kw = None
    CONSUMER_APP_NO: Annotated[Text, AfterValidator(_app_no)] = None
    CONSUMER_APP_DATE: Day = None
    # PM Surya Ghar subsidy portal application. Optional; shown only on the
    # Customer Details sheet. Documents keep using CONSUMER_APP_NO/DATE.
    SUBSIDY_APP_NO: Annotated[Text, AfterValidator(_upper)] = None
    SUBSIDY_APP_DATE: Day = None
    # The bank the consumer's solar loan is from; null = no bank loan.
    BANK_LOAN: Text = None
    # Ticked when the consumer's name has changed (e.g. on the electricity bill).
    NAME_CHANGE: Annotated[bool, BeforeValidator(_yes_no)] = False
    # Ticked once the inspection is done. A new customer starts not done; a
    # record without it (from before this field) reads by its category, see
    # inspection_done().
    INSPECTION_DONE: Annotated[bool, BeforeValidator(_yes_no)] = False
    SOLAR_CAPACITY: Kw = None
    INSTALLATION_TYPE: Annotated[Text, AfterValidator(_one_of(INSTALLATION_TYPES, "Residential / Commercial"))] = None
    PHASE: Annotated[Text, AfterValidator(_one_of(PHASES, "Phase"))] = None
    INVERTER_MAKE: Text = None
    INVERTER_CAPACITY: Kw = None
    INVERTER_SR_NO: Serials = None
    PANEL_COMPANY: Text = None
    PANEL_WATT: Count = None
    NO_OF_PANEL: Count = None
    INSTALLATION_CITY: Text = None
    INSTALLATION_DISTRICT: Text = None
    DISCOM_REGISTERED_OFFICE: Text = None
    # The real price, used for payments. Never printed on a generated document.
    SYSTEM_COST: Rupees = None
    # Amount printed on the documents (Net-Metering Agreement). Documents role /
    # admin only (see customers router).
    AGREEMENT_SYSTEM_COST: Rupees = None
    # Free text for anything else worth noting (bottom of the form). Never printed.
    NOTES: Annotated[Optional[Annotated[str, Field(max_length=2000)]], Blank] = None

    def to_store(self, only_sent: bool = False) -> dict:
        """Values as stored in MongoDB (dates as "YYYY-MM-DD").
        only_sent=True (updates): just the fields the request included."""
        return self.model_dump(mode="json", exclude_unset=only_sent)


class CustomerUpdate(CustomerCreate):
    # The edit form sends only the fields it changed, plus `base`: what each of
    # them was when the form opened. A field someone else changed meanwhile is
    # a conflict (409) unless `force` ("Use mine"). Without `base` (other
    # callers, old cached pages) nothing is compared.
    base: Optional[dict] = None
    force: bool = False

    def to_store(self, only_sent: bool = False) -> dict:
        return self.model_dump(mode="json", exclude_unset=only_sent, exclude={"base", "force"})

    def base_values(self) -> dict:
        """`base` as it would be stored (same checks / formats as a save), so
        it compares with the stored record. A value that no longer passes the
        checks (old data) is compared as sent."""
        out = {}
        for field, value in (self.base or {}).items():
            if field not in CustomerCreate.model_fields:
                continue
            try:
                out[field] = CustomerCreate.model_validate({field: value}).to_store(only_sent=True)[field]
            except Exception:
                out[field] = value
        return out


def same_value(a, b) -> bool:
    """Equal as customer values: blank ("" / None) is one value, 5 == 5.0."""
    a = None if a == "" else a
    b = None if b == "" else b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool) and not isinstance(b, bool):
        return float(a) == float(b)
    return a == b


# Stored fields the derived ones (derived_fields) are calculated from.
DERIVED_INPUTS = ("PANEL_WATT", "NO_OF_PANEL", "INVERTER_MAKE", "PANEL_COMPANY",
                  "SUBSIDY_APP_DATE", "CONSUMER_APP_DATE", "created_at")


def created_day(value) -> Optional[str]:
    """India day ("YYYY-MM-DD") of created_at (stored as ISO text in UTC)."""
    try:
        dt = value if isinstance(value, datetime) else datetime.fromisoformat(str(value))
    except (TypeError, ValueError):
        return None
    if dt.tzinfo is None:
        return dt.date().isoformat()
    return dt.astimezone(BUSINESS_TZ).date().isoformat()


def registered_date(customer: dict) -> Optional[str]:
    """The day a customer counts as registered — the one date every page sorts
    and counts by (Customers, Installations, Today, Sales):

      1. SUBSIDY_APP_DATE  (portal application date; the import fills it)
      2. CONSUMER_APP_DATE (DISCOM application date)
      3. the India day the customer was added (created_at)

    A customer added by hand usually has no date yet, so it shows as added
    today and moves to its portal date once that is typed in or imported.
    (Imported customers always have the portal date: their created_at is just
    the import day.) Stored as REGISTERED_DATE so MongoDB can index and sort
    on it; sync_registered_dates() repairs it after writes that bypass the API."""
    return (customer.get("SUBSIDY_APP_DATE") or customer.get("CONSUMER_APP_DATE")
            or created_day(customer.get("created_at")))


def registered_date_fixes(customers) -> list:
    """(_id, REGISTERED_DATE) for every customer whose stored value is wrong.
    `customers` need _id, SUBSIDY_APP_DATE, CONSUMER_APP_DATE, created_at and
    REGISTERED_DATE (REGISTERED_DATE_PROJECTION)."""
    return [(c["_id"], want) for c in customers if c.get("REGISTERED_DATE") != (want := registered_date(c))]


REGISTERED_DATE_PROJECTION = {
    "SUBSIDY_APP_DATE": 1, "CONSUMER_APP_DATE": 1, "created_at": 1, "REGISTERED_DATE": 1,
}


def derived_fields(customer: dict, warranty_years=lambda list_type, make: None) -> dict:
    """Values calculated from other fields. Recomputed on every save from the
    full (merged) customer, so they can never disagree with their inputs.
    `warranty_years(list_type, make)` looks a make's warranty up in the catalog.
    On create, pass created_at in `customer` (REGISTERED_DATE falls back to it)."""
    watt, qty = customer.get("PANEL_WATT"), customer.get("NO_OF_PANEL")
    return {
        "TOTAL_PANEL_CAPACITY": watt * qty if watt and qty else None,
        "INVERTER_GUARANTEE": warranty_years("inverter_make", customer.get("INVERTER_MAKE")),
        "PANEL_GUARANTEE": warranty_years("panel_company", customer.get("PANEL_COMPANY")),
        "REGISTERED_DATE": registered_date(customer),
    }
