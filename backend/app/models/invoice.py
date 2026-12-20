"""Tax invoice for a customer (one per customer), stored on the customer as
`invoice` = {invoice_no, date, total, customer_gstin, lines[], created_at,
created_by_name, updated_at, updated_by_name, sent_at, printed_at}.

The admin picks the invoice total (GST included) and splits it over the line
items; each line's amount includes its GST, and the tax is worked backwards
from it (`line_tax`), so the invoice always adds up to the total exactly.
Amounts are whole rupees; the tax split is in paise.

The PDF is drawn in the browser (utils/invoicePdf.js, which has a copy of
`line_tax` / `invoice_totals`: change both together). The invoice number is
given by the server on the first save (`services/invoice_no.py`:
INV/<FY>/5000, 5001, … per financial year) and never changes; invoices saved
before that keep the number someone typed (`INVOICE_NO_RE`).

A new invoice has exactly two lines (`DEFAULT_LINES`): "Solar Power Generation
System" (70% of the total; carries `details` = the inverter and panel lines and
`serials` = the panel serial numbers, any of which may be absent) and "Solar
Panel Installation" (the other 30%).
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

MAX_LINES = 8   # what fits on the one-page PDF (old invoices may have more than two)
MAX_SERIALS = 40
KIT_SHARE = 70  # percent of the total on the generation-system line; installation gets the rest

# The two lines of every new invoice, in print order. The kit takes KIT_SHARE %
# of the total (whole rupees), installation takes whatever is left so the sum is
# exact. HSN/SAC and GST % can be changed per invoice.
DEFAULT_LINES = (
    {"key": "kit", "description": "Solar Power Generation System", "hsn": "854143", "unit": "Set", "gst_rate": 5},
    {"key": "install", "description": "Solar Panel Installation", "hsn": "995461", "unit": "Job", "gst_rate": 18},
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
    note: Optional[str] = Field(default=None, max_length=160)   # small second line (old invoices)
    details: List[str] = Field(default_factory=list, max_length=6)   # inverter / panel lines under the description
    serials: List[str] = Field(default_factory=list, max_length=MAX_SERIALS)  # panel serial numbers (table below)
    hsn: Optional[str] = Field(default=None, max_length=12)
    qty: float = Field(gt=0, le=100000)
    unit: Optional[str] = Field(default=None, max_length=10)
    amount: int = Field(ge=0, le=100_000_000)                   # rupees, GST included
    gst_rate: int

    _strip = field_validator("key", "description", "note", "hsn", "unit", mode="before")(_clean)

    @field_validator("details", mode="before")
    @classmethod
    def _details(cls, v):
        out = [_clean(x) for x in (v or []) if isinstance(x, str)]
        out = [x[:160] for x in out if x]
        return out

    @field_validator("serials", mode="before")
    @classmethod
    def _serials(cls, v):
        if isinstance(v, str):
            v = re.split(r"[,;\s]+", v)
        out, seen = [], set()
        for x in v or []:
            x = _clean(x) if isinstance(x, str) else None
            if x and x.upper() not in seen:
                seen.add(x.upper())
                out.append(x[:40])
        return out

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
    invoice_no: Optional[str] = None           # ignored: the server numbers a new invoice and keeps the number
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
        if v and not INVOICE_NO_RE.match(v):
            raise ValueError("Invoice number: up to 40 letters, digits and / - . _ (like INV/26-27/5000)")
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


def split_total(total: int) -> tuple[int, int]:
    """(kit, installation) rupees: the kit's KIT_SHARE % rounded half up, installation the rest."""
    total = int(total or 0)
    kit = (total * KIT_SHARE + 50) // 100
    return kit, total - kit


def _years(n) -> str | None:
    n = _num(n)
    return f"{n} {'Year' if n == 1 else 'Years'}" if n else None


def kit_details(c: dict) -> list:
    """Up to five rows under "Solar Power Generation System", each built from what
    the customer has (a missing serial, size or warranty is simply left out):
        "UTL Inverter - 3.6 kW"
        "S3A1"                             (the inverter's serial: own row, it can be long)
        "10 Years performance warranty"
        "WAAREE Panel - 550 W x 6 Nos"
        "30 Years performance warranty"
    The PDF prints a row ending in "warranty" in grey under its item; the panel
    serial numbers follow as plain comma-separated text (no labels)."""
    inv_kw, watt, count = _num(c.get("INVERTER_CAPACITY")), _num(c.get("PANEL_WATT")), _num(c.get("NO_OF_PANEL"))
    inverter = [
        f"{c.get('INVERTER_MAKE') or ''} Inverter".strip(),
        f"{inv_kw} kW" if inv_kw else None,
    ]
    panel = [
        f"{c.get('PANEL_COMPANY') or ''} Panel".strip(),
        (f"{watt} W" + (f" x {count} Nos" if count else "")) if watt else (f"{count} Nos" if count else None),
    ]
    sr_no = (c.get("INVERTER_SR_NO") or "").strip()
    out = []
    for parts, own, years in ((inverter, "INVERTER_MAKE", c.get("INVERTER_GUARANTEE")),
                              (panel, "PANEL_COMPANY", c.get("PANEL_GUARANTEE"))):
        if any(parts[1:]) or c.get(own) or (parts is inverter and sr_no):
            out.append(" - ".join(x for x in parts if x)[:160])
            if parts is inverter and sr_no:
                out.append(sr_no[:160])
            if _years(years):
                out.append(f"{_years(years)} performance warranty")
    return out


def default_lines(c: dict, total: int, serials: list | None = None) -> list:
    """The two standard lines pre-filled from the customer: the generation
    system (inverter / panel lines and panel serials when known) and installation."""
    kit, install = split_total(total)
    lines = []
    for d, amount in zip(DEFAULT_LINES, (kit, install)):
        line = {"key": d["key"], "description": d["description"], "note": None, "details": [], "serials": [],
                "hsn": d["hsn"], "qty": 1, "unit": d["unit"], "amount": amount, "gst_rate": d["gst_rate"]}
        if d["key"] == "kit":
            line["details"] = kit_details(c)
            line["serials"] = list(serials or [])[:MAX_SERIALS]
        lines.append(line)
    return lines
