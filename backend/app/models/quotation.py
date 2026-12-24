"""Quotations: price offers made for a prospect before they become a customer.

Every role can make quotations (`quotations:manage`) and edit or delete its
own; an admin (`quotations:all`) also sees everyone's, view only. The PDF
itself is drawn in the browser (frontend/src/utils/quotationPdf.js) from these
fields, so nothing is rendered or streamed by the API; the server only keeps
the history.

Everything printed that changes per quotation is a field here, including the
header. Only its mobile can be changed (a dealer prints their own number); the
company name, address and GSTIN are always ours (`FIXED_HEADER`), whatever the
browser sends.
Residential / Commercial, the phase and the wire size are chosen per quotation.
The rest of the template (structure, DCDB/ACDB, earthing, payment
terms…) is the same for everyone and lives in the PDF builder.
The same rules are checked in the form (`problem()` in pages/QuotationsPage.jsx).
"""
import re
from datetime import date
from decimal import Decimal
from typing import Optional

from pydantic import BaseModel, Field, field_validator, model_validator

PHONE_RE = re.compile(r"^\d{10}$")

# The panel types offered (a fixed list; the form is a select).
PANEL_TYPES = (
    "Mono Bifacial DCR",
    "Mono Bifacial Topcon DCR",
    "Mono Bifacial Non DCR",
    "Mono Bifacial Topcon Non DCR",
)
DEFAULT_PANEL_TYPE = "Mono Bifacial Topcon DCR"

# Residential (default) or commercial, single (default) or three phase: printed
# in the subject, the inverter and the generation meter rows.
INSTALLATION_TYPES = ("Residential", "Commercial")
PHASES = ("Single Phase", "Three Phase")

# Wire size for the DC / AC cable rows. The form fills it from the system size
# (default_cable) and the user may pick another; same list and rule as
# CABLE_SIZES / defaultCable in frontend/src/utils/quotationPdf.js.
CABLE_SIZES = ("2.5 sq mm", "4 sq mm", "6 sq mm", "4 core 10 sq mm aluminium")


def default_cable(kw: float) -> str:
    """Up to 3.99 kW 2.5 sq mm; 4–6.5 kW 4 sq mm; above 6.5 kW 6 sq mm (above
    10 kW the 4 core 10 sq mm aluminium cable)."""
    if kw < 4:
        return "2.5 sq mm"
    if kw <= 6.5:
        return "4 sq mm"
    if kw <= 10:
        return "6 sq mm"
    return "4 core 10 sq mm aluminium"

# The header: our company. Only company_mobile can be changed per quotation.
DEFAULT_HEADER = {
    "company_name": "Rajlaxmi Agency",
    "company_address": "Ganesh Cross Road, Near Naik Photo Studio, Chalisgaon-424101",
    "company_mobile": "9975701977",
    "company_gstin": "27CKFPK3379F1ZZ",
}
FIXED_HEADER = {k: v for k, v in DEFAULT_HEADER.items() if k != "company_mobile"}


def _blank_to_none(v):
    if isinstance(v, str):
        v = " ".join(v.split())
        return v or None
    return v


def _mobile(v, label):
    digits = re.sub(r"\D", "", str(v))
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    if not PHONE_RE.match(digits):
        raise ValueError(f"{label} must be 10 digits")
    return digits


class QuotationIn(BaseModel):
    # company_name / company_address / company_gstin are not inputs: anything
    # sent for them is ignored and FIXED_HEADER is stored (quotation_doc).
    company_mobile: str

    customer_name: str = Field(min_length=1, max_length=120)
    address: Optional[str] = Field(default=None, max_length=300)
    mobile: str
    date: str                                   # "YYYY-MM-DD", printed DD-MM-YYYY
    system_kw: float = Field(gt=0, le=100)      # "Quotation for {X} kW …", up to 2 decimals
    installation_type: str = "Residential"
    phase: str = "Single Phase"
    cable_size: Optional[str] = None            # blank → default_cable(system_kw)

    inverter_make: str = Field(min_length=1, max_length=60)
    inverter_kw: float = Field(gt=0, le=1000)
    inverter_warranty: Optional[str] = Field(default=None, max_length=30)  # "10 YEAR"

    panel_company: str = Field(min_length=1, max_length=60)
    panel_watt: int = Field(gt=0, le=2000)
    no_of_panels: int = Field(gt=0, le=99)
    panel_type: str = DEFAULT_PANEL_TYPE
    panel_warranty: Optional[str] = Field(default=None, max_length=30)  # "30 YEAR"

    monthly_units: int = Field(gt=0, le=1_000_000)       # "upto {X} unit per Month"
    total_pay: int = Field(gt=0, le=100_000_000)   # whole rupees
    subsidy: int = Field(default=0, ge=0, le=100_000_000)

    @field_validator("customer_name", "address",
                     "inverter_make", "inverter_warranty", "panel_company", "panel_warranty", mode="before")
    @classmethod
    def _tidy(cls, v):
        return _blank_to_none(v)

    @field_validator("mobile", mode="before")
    @classmethod
    def _customer_mobile(cls, v):
        if _blank_to_none(v) is None:
            raise ValueError("Enter the customer's mobile")
        return _mobile(v, "Mobile")

    @field_validator("company_mobile", mode="before")
    @classmethod
    def _company_mobile(cls, v):
        if _blank_to_none(v) is None:
            raise ValueError("Enter the mobile for the header")
        return _mobile(v, "Header mobile")

    @field_validator("system_kw")
    @classmethod
    def _two_decimals(cls, v):
        if Decimal(str(v)).as_tuple().exponent < -2:
            raise ValueError("System size can have at most 2 decimal places")
        return v

    @field_validator("panel_type", mode="before")
    @classmethod
    def _panel_type(cls, v):
        v = _blank_to_none(v) or DEFAULT_PANEL_TYPE
        if v not in PANEL_TYPES:
            raise ValueError(f"Panel type must be one of: {', '.join(PANEL_TYPES)}")
        return v

    @field_validator("installation_type", mode="before")
    @classmethod
    def _installation_type(cls, v):
        v = _blank_to_none(v) or "Residential"
        if v not in INSTALLATION_TYPES:
            raise ValueError("Type must be Residential or Commercial")
        return v

    @field_validator("phase", mode="before")
    @classmethod
    def _phase(cls, v):
        v = _blank_to_none(v) or "Single Phase"
        if v not in PHASES:
            raise ValueError("Phase must be Single Phase or Three Phase")
        return v

    @field_validator("cable_size", mode="before")
    @classmethod
    def _cable_size(cls, v):
        v = _blank_to_none(v)
        if v is not None and v not in CABLE_SIZES:
            raise ValueError(f"Wire size must be one of: {', '.join(CABLE_SIZES)}")
        return v

    @field_validator("monthly_units", "total_pay", "subsidy", "no_of_panels", "panel_watt", mode="before")
    @classmethod
    def _whole_number(cls, v):
        # Digits only: no "3.5", "1e5" or "-1" sneaking in as text.
        if isinstance(v, str) and not v.strip().isdigit():
            raise ValueError("must be a whole number")
        if isinstance(v, float) and not v.is_integer():
            raise ValueError("must be a whole number")
        return v

    @field_validator("date")
    @classmethod
    def _date(cls, v):
        try:
            return date.fromisoformat(v).isoformat()
        except (TypeError, ValueError):
            raise ValueError("Date must be YYYY-MM-DD")

    @model_validator(mode="after")
    def _subsidy_not_above_total(self):
        if self.subsidy > self.total_pay:
            raise ValueError("Subsidy can't be more than the total price")
        if self.cable_size is None:
            self.cable_size = default_cable(self.system_kw)
        return self


def quotation_doc(q: QuotationIn) -> dict:
    """What is stored: the input, our fixed header and the price after subsidy."""
    doc = {**q.model_dump(), **FIXED_HEADER}
    doc["price_after_subsidy"] = q.total_pay - q.subsidy
    return doc


def quotation_out(doc: dict, user_id: Optional[str] = None) -> dict:
    """A saved quotation for the browser. `mine` says whether `user_id` made
    it (only the maker may edit or delete it)."""
    out = {k: v for k, v in doc.items() if k not in ("_id", "created_at", "updated_at")}
    out["id"] = str(doc["_id"])
    for k, v in DEFAULT_HEADER.items():  # saved before the header was editable
        out.setdefault(k, v)
    # Our address is printed as it is now, also on quotations saved before it moved.
    out["company_address"] = FIXED_HEADER["company_address"]
    # Saved before type / phase / wire size were chosen.
    out.setdefault("installation_type", "Residential")
    out.setdefault("phase", "Single Phase")
    if not out.get("cable_size") and out.get("system_kw"):
        out["cable_size"] = default_cable(float(out["system_kw"]))
    for k in ("created_at", "updated_at"):
        if doc.get(k):
            out[k] = doc[k].isoformat()
    if user_id is not None:
        out["mine"] = doc.get("created_by") == user_id
    return out


# ── A customer's quotation (bank loans) ──────────────────────────────────────
# Made for every customer from their record, never typed and never saved in
# `quotations` (the Quotations page lists only prospects). The browser draws it
# with the same layout as the Quotations page (utils/quotationPdf.js) and puts
# it in the document Download as 8_<Name>_Quotation.pdf. No date is printed.
UNITS_PER_KW = 120                      # "Up to X units per month" = kW × 120
CUSTOMER_QUOTATION_FIELDS = (
    "CONSUMER_NAME", "CONSUMER_ADDRESS", "PIN_CODE", "CONSUMER_PHONE", "SOLAR_CAPACITY",
    "INSTALLATION_TYPE", "PHASE", "INVERTER_MAKE", "INVERTER_CAPACITY", "INVERTER_GUARANTEE",
    "PANEL_COMPANY", "PANEL_WATT", "NO_OF_PANEL", "PANEL_GUARANTEE", "SYSTEM_COST",
    "portal.subsidy_amount",
)
# What the quotation can't do without, with the label the toast names.
_QUOTATION_NEEDS = (
    ("CONSUMER_NAME", "Name"), ("SOLAR_CAPACITY", "Solar Capacity"),
    ("INVERTER_MAKE", "Inverter Make"), ("INVERTER_CAPACITY", "Inverter Capacity"),
    ("PANEL_COMPANY", "Panel Company"), ("PANEL_WATT", "Panel Watt"), ("NO_OF_PANEL", "No of Panels"),
    ("SYSTEM_COST", "System Cost"),
)


def _years(n) -> Optional[str]:
    return None if n is None else f"{int(n)} YEAR"


def customer_quotation(customer: dict) -> dict:
    """The quotation's fields from a customer record (the browser's
    layoutQuotation reads them), or {"missing": why} when it can't be made.
    Price = SYSTEM_COST; subsidy = customer_subsidy (portal / by kW /
    Commercial 0); no date."""
    from .installation import customer_subsidy   # here: installation imports a lot

    blank = [label for key, label in _QUOTATION_NEEDS if customer.get(key) in (None, "")]
    if blank:
        return {"missing": f"Quotation not added: {', '.join(blank)} not set."}
    kw = float(customer["SOLAR_CAPACITY"])
    total = int(customer["SYSTEM_COST"])
    subsidy = min(customer_subsidy(customer), total)
    address = customer.get("CONSUMER_ADDRESS") or None
    pin = customer.get("PIN_CODE")
    if address and pin and str(pin) not in address:
        address = f"{address} - {pin}"
    mobile = re.sub(r"\D", "", str(customer.get("CONSUMER_PHONE") or ""))
    return {
        **DEFAULT_HEADER,
        "customer_name": customer["CONSUMER_NAME"],
        "address": address,
        "mobile": mobile if PHONE_RE.match(mobile) else None,
        "date": None,
        "system_kw": kw,
        "installation_type": customer.get("INSTALLATION_TYPE") or "Residential",
        "phase": customer.get("PHASE") or "Single Phase",
        "cable_size": default_cable(kw),
        "inverter_make": customer["INVERTER_MAKE"],
        "inverter_kw": float(customer["INVERTER_CAPACITY"]),
        "inverter_warranty": _years(customer.get("INVERTER_GUARANTEE")),
        "panel_company": customer["PANEL_COMPANY"],
        "panel_watt": int(customer["PANEL_WATT"]),
        "no_of_panels": int(customer["NO_OF_PANEL"]),
        "panel_type": DEFAULT_PANEL_TYPE,
        "panel_warranty": _years(customer.get("PANEL_GUARANTEE")),
        "monthly_units": max(1, round(kw * UNITS_PER_KW)),
        "total_pay": total,
        "subsidy": subsidy,
        "price_after_subsidy": total - subsidy,
    }
