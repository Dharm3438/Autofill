"""Quotations: price offers made for a prospect before they become a customer.

Every role can make quotations (`quotations:manage`) and edit or delete its
own; an admin (`quotations:all`) also sees everyone's, view only. The PDF
itself is drawn in the browser (frontend/src/utils/quotationPdf.js) from these
fields, so nothing is rendered or streamed by the API; the server only keeps
the history.

Everything printed that changes per quotation is a field here, including the
header (company name, address, mobile, GSTIN) so a dealer can print their own.
The rest of the template (structure, DCDB/ACDB, cables, earthing, payment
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

# Header printed when a quotation doesn't say otherwise (our own company).
DEFAULT_HEADER = {
    "company_name": "Rajlaxmi Agency",
    "company_address": "Ch.Shivaji Nagar, Hirapur Road, Beside Post Office Chalisgaon, 424101",
    "company_mobile": "9975701977",
    "company_gstin": "27CKFPK3379F1ZZ",
}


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
    company_name: str = Field(min_length=1, max_length=80)
    company_address: Optional[str] = Field(default=None, max_length=200)
    company_mobile: str
    company_gstin: Optional[str] = Field(default=None, max_length=20)

    customer_name: str = Field(min_length=1, max_length=120)
    address: Optional[str] = Field(default=None, max_length=300)
    mobile: str
    date: str                                   # "YYYY-MM-DD", printed DD-MM-YYYY
    system_kw: float = Field(gt=0, le=100)      # "Quotation for {X} kW …", up to 2 decimals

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

    @field_validator("company_name", "company_address", "company_gstin", "customer_name", "address",
                     "inverter_make", "inverter_warranty", "panel_company", "panel_warranty", mode="before")
    @classmethod
    def _tidy(cls, v):
        return _blank_to_none(v)

    @field_validator("company_gstin")
    @classmethod
    def _gstin(cls, v):
        return v.upper() if v else v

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
        return self


def quotation_doc(q: QuotationIn) -> dict:
    """What is stored: the input plus the price after subsidy."""
    doc = q.model_dump()
    doc["price_after_subsidy"] = q.total_pay - q.subsidy
    return doc


def quotation_out(doc: dict, user_id: Optional[str] = None) -> dict:
    """A saved quotation for the browser. `mine` says whether `user_id` made
    it (only the maker may edit or delete it)."""
    out = {k: v for k, v in doc.items() if k not in ("_id", "created_at", "updated_at")}
    out["id"] = str(doc["_id"])
    for k, v in DEFAULT_HEADER.items():  # saved before the header was editable
        out.setdefault(k, v)
    for k in ("created_at", "updated_at"):
        if doc.get(k):
            out[k] = doc[k].isoformat()
    if user_id is not None:
        out["mine"] = doc.get("created_by") == user_id
    return out
