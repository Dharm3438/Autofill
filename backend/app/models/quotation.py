"""Quotations: price offers made for a prospect before they become a customer.

Admin only (`quotations:manage`). The PDF itself is drawn in the browser
(frontend/src/utils/quotationPdf.js) from these fields, so nothing is
rendered or streamed by the API; the server only keeps the history.

Everything printed that changes per quotation is a field here. The rest of the
template (structure, DCDB/ACDB, cables, earthing, payment terms…) is the same
for everyone and lives in the PDF builder.
"""
import re
from datetime import date
from typing import Optional

from pydantic import BaseModel, Field, field_validator, model_validator

PHONE_RE = re.compile(r"^\d{10}$")


def _blank_to_none(v):
    if isinstance(v, str):
        v = " ".join(v.split())
        return v or None
    return v


class QuotationIn(BaseModel):
    customer_name: str = Field(min_length=1, max_length=120)
    address: Optional[str] = Field(default=None, max_length=300)
    mobile: Optional[str] = None
    date: str                                   # "YYYY-MM-DD", printed DD-MM-YYYY
    system_kw: float = Field(gt=0, le=1000)     # "Quotation for {X} kW …"

    inverter_make: str = Field(min_length=1, max_length=60)
    inverter_kw: float = Field(gt=0, le=1000)
    inverter_warranty: Optional[str] = Field(default=None, max_length=30)  # "10 YEAR"

    panel_company: str = Field(min_length=1, max_length=60)
    panel_watt: int = Field(gt=0, le=2000)
    no_of_panels: int = Field(gt=0, le=1000)
    panel_type: Optional[str] = Field(default=None, max_length=80)      # "Mono Bifacial TOPCON"
    panel_warranty: Optional[str] = Field(default=None, max_length=30)  # "30 YEAR"

    monthly_units: int = Field(gt=0, le=1_000_000)       # "upto {X} unit per Month"
    total_pay: int = Field(gt=0, le=100_000_000)   # whole rupees
    subsidy: int = Field(default=0, ge=0, le=100_000_000)

    @field_validator("customer_name", "address", "inverter_make", "inverter_warranty",
                     "panel_company", "panel_type", "panel_warranty", mode="before")
    @classmethod
    def _tidy(cls, v):
        return _blank_to_none(v)

    @field_validator("mobile", mode="before")
    @classmethod
    def _mobile(cls, v):
        v = _blank_to_none(v)
        if v is None:
            return None
        digits = re.sub(r"\D", "", str(v))
        if len(digits) == 12 and digits.startswith("91"):
            digits = digits[2:]
        if not PHONE_RE.match(digits):
            raise ValueError("Mobile must be 10 digits")
        return digits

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


def quotation_out(doc: dict) -> dict:
    out = {k: v for k, v in doc.items() if k not in ("_id", "created_at", "updated_at")}
    out["id"] = str(doc["_id"])
    for k in ("created_at", "updated_at"):
        if doc.get(k):
            out[k] = doc[k].isoformat()
    return out
