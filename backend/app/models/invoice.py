"""Tax invoice for a customer (one per customer), stored on the customer as
`invoice` = {invoice_no, date, total, customer_gstin, lines[], created_at,
created_by_name, updated_at, updated_by_name, sent_at, printed_at}.

The admin picks the invoice total (GST included) and splits it over the line
items; each line's amount includes its GST, and the tax is worked backwards
from it (`line_tax`), so the invoice always adds up to the total exactly.
Amounts are whole rupees; the tax split is in paise.

The PDF is drawn in the browser (utils/invoicePdf.js, which has a copy of
`line_tax` / `invoice_totals`: change both together). The invoice number is
typed by the admin (required, unique across customers; `INVOICE_NO_RE`).
"""
import re
from typing import List, Optional

from pydantic import BaseModel, Field, field_validator, model_validator

from .installation import check_work_day

# Letters, digits and / - . _ and spaces, e.g. "INV/26-27/0001" or "RA-112".
INVOICE_NO_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9/\-._ ]{0,39}$")

# GST slabs the form offers. Which one applies to which line is the
# accountant's call; DEFAULT_LINES only pre-fills a sensible start.
GST_RATES = (0, 5, 12, 18, 28)

MAX_LINES = 8   # what fits on the one-page PDF

# The five standard lines, in print order, with the share of the total each
# starts with (installation takes whatever is left so the sum is exact).
# HSN/SAC and GST % are pre-filled here and can be changed per invoice.
DEFAULT_LINES = (
    {"key": "panels", "hsn": "8541 43", "unit": "Nos", "gst_rate": 5, "share": 0.58},
    {"key": "inverter", "hsn": "8504 40", "unit": "No", "gst_rate": 5, "share": 0.15},
    {"key": "structure", "hsn": "7308 90", "unit": "Set", "gst_rate": 5, "share": 0.11},
    {"key": "bos", "hsn": "8537 10", "unit": "Set", "gst_rate": 5, "share": 0.07},
    {"key": "installation", "hsn": "9954", "unit": "Job", "gst_rate": 18, "share": None},
)

GSTIN_RE = re.compile(r"^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$")


def _clean(v):
    if isinstance(v, str):
        v = " ".join(v.split())
        return v or None
    return v


class InvoiceLine(BaseModel):
    key: Optional[str] = Field(default=None, max_length=20)
    description: str = Field(min_length=1, max_length=160)
    note: Optional[str] = Field(default=None, max_length=160)   # small second line
    hsn: Optional[str] = Field(default=None, max_length=12)
    qty: float = Field(gt=0, le=100000)
    unit: Optional[str] = Field(default=None, max_length=10)
    amount: int = Field(ge=0, le=100_000_000)                   # rupees, GST included
    gst_rate: int

    _strip = field_validator("key", "description", "note", "hsn", "unit", mode="before")(_clean)

    @field_validator("hsn")
    @classmethod
    def _hsn(cls, v):
        if v and not re.fullmatch(r"[0-9 ]{2,12}", v):
            raise ValueError("HSN/SAC code: digits only")
        return v

    @field_validator("gst_rate")
    @classmethod
    def _rate(cls, v):
        if v not in GST_RATES:
            raise ValueError(f"GST rate must be one of {', '.join(f'{r}%' for r in GST_RATES)}")
        return v


class InvoiceIn(BaseModel):
    invoice_no: str                            # typed by the admin, required, unique
    date: str                                  # "YYYY-MM-DD"
    total: int = Field(gt=0, le=100_000_000)   # rupees, GST included
    customer_gstin: Optional[str] = None
    lines: List[InvoiceLine] = Field(min_length=1, max_length=MAX_LINES)
    # updated_at of the invoice the form opened (None = it had none): someone
    # else's save in between is refused instead of overwritten.
    base_updated_at: Optional[str] = None

    @field_validator("invoice_no", mode="before")
    @classmethod
    def _invoice_no(cls, v):
        v = _clean(v) if isinstance(v, str) else None
        if not v:
            raise ValueError("Invoice number is required")
        if not INVOICE_NO_RE.match(v):
            raise ValueError("Invoice number: up to 40 letters, digits and / - . _ (like INV/26-27/0001)")
        return v

    @field_validator("customer_gstin", mode="before")
    @classmethod
    def _gstin(cls, v):
        v = _clean(v)
        if v is None:
            return None
        v = v.upper().replace(" ", "")
        if not GSTIN_RE.match(v):
            raise ValueError("Customer GSTIN must be 15 characters, like 27ABCDE1234F1Z5")
        return v

    @field_validator("date")
    @classmethod
    def _date(cls, v):
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", v or ""):
            raise ValueError("Invoice date is required")
        return v

    @model_validator(mode="after")
    def _adds_up(self):
        s = sum(line.amount for line in self.lines)
        if s != self.total:
            raise ValueError(f"The lines add up to Rs {s:,} but the invoice total is Rs {self.total:,}")
        return self


class InvoiceMark(BaseModel):
    what: str  # "sent" | "printed"

    @field_validator("what")
    @classmethod
    def _what(cls, v):
        if v not in ("sent", "printed"):
            raise ValueError("what must be sent or printed")
        return v


def invoice_summary(c: dict) -> dict | None:
    """The short form the Payment card shows (GET /installations/{id})."""
    inv = c.get("invoice")
    if not inv:
        return None
    return {k: inv.get(k) for k in ("invoice_no", "date", "total", "sent_at", "printed_at")}


def check_invoice_date(value: str, current: Optional[str]) -> None:
    check_work_day(value, current, "The invoice date")


def line_tax(amount: int, rate: int) -> dict:
    """One line's taxable value and GST, in paise, from its GST-inclusive
    amount in rupees: taxable = amount × 100 / (100 + rate), rounded half up;
    GST = the rest, split CGST (the larger half) / SGST."""
    amount_p = amount * 100
    taxable = (amount_p * 200 + (100 + rate)) // (2 * (100 + rate))
    tax = amount_p - taxable
    cgst = (tax + 1) // 2
    return {"taxable": taxable, "tax": tax, "cgst": cgst, "sgst": tax - cgst}


def invoice_totals(lines: list) -> dict:
    """Per-line tax and a summary per GST rate (all paise)."""
    out_lines, by_rate = [], {}
    for line in lines:
        t = line_tax(int(line.get("amount") or 0), int(line.get("gst_rate") or 0))
        out_lines.append(t)
        r = by_rate.setdefault(int(line.get("gst_rate") or 0), {"taxable": 0, "tax": 0, "cgst": 0, "sgst": 0})
        for k in r:
            r[k] += t[k]
    total = {k: sum(t[k] for t in out_lines) for k in ("taxable", "tax", "cgst", "sgst")}
    return {"lines": out_lines, "by_rate": dict(sorted(by_rate.items())), **total}


def _num(v):
    try:
        n = float(v)
    except (TypeError, ValueError):
        return None
    return int(n) if n == int(n) else round(n, 2)


def default_lines(c: dict, total: int) -> list:
    """The five standard lines pre-filled from the customer, with `total`
    split by DEFAULT_LINES' shares (rounded to Rs 100; installation takes the rest)."""
    kw = _num(c.get("SOLAR_CAPACITY"))
    watt, count = _num(c.get("PANEL_WATT")), _num(c.get("NO_OF_PANEL"))
    inv_kw = _num(c.get("INVERTER_CAPACITY"))
    text = {
        "panels": (
            " ".join(x for x in ["Solar PV modules,", c.get("PANEL_COMPANY") or "",
                                 f"{watt} Wp" if watt else "", "DCR"] if x),
            f"Warranty {c['PANEL_GUARANTEE']} YEAR" if c.get("PANEL_GUARANTEE") else None,
            count or 1,
        ),
        "inverter": (
            " ".join(x for x in ["On-grid solar inverter,", c.get("INVERTER_MAKE") or "",
                                 f"{inv_kw} kW" if inv_kw else ""] if x),
            " · ".join(x for x in [
                f"Sr. no. {c['INVERTER_SR_NO']}" if c.get("INVERTER_SR_NO") else "",
                f"Warranty {c['INVERTER_GUARANTEE']} YEAR" if c.get("INVERTER_GUARANTEE") else "",
            ] if x) or None,
            1,
        ),
        "structure": ("Module mounting structure, hot-dip galvanised",
                      f"For {kw} kW" if kw else None, 1),
        "bos": ("Balance of system",
                "DCDB, ACDB, DC/AC cables, earthing kit, lightning arrester", 1),
        "installation": ("Installation, testing & commissioning",
                         "Labour, transport, civil work", 1),
    }
    lines, used = [], 0
    for d in DEFAULT_LINES:
        if d["share"] is None:
            amount = max(total - used, 0)
        else:
            amount = int(round(total * d["share"] / 100.0)) * 100
            used += amount
        desc, note, qty = text[d["key"]]
        lines.append({"key": d["key"], "description": desc, "note": note, "hsn": d["hsn"],
                      "qty": qty, "unit": d["unit"], "amount": amount, "gst_rate": d["gst_rate"]})
    return lines
