"""
Customer Details print sheet.

Fills the agency's one-page "Customer Details" PDF (backend/DOCS/
customer_details_template.pdf) with a customer's data so the admin can print
it. Values are written straight onto the original PDF, so the letterhead and
table layout stay exactly as designed (no DOCX round-trip, no LibreOffice).

Filled: "Attended By:" (dealer) top left, the system type ("Residential -
Single Phase") top right, the first table (customer details, incl. pin code,
the consumer no's zone in a "Zone:" half drawn onto that row, bank loan and a
tick when the name changed) and the "Total System
Cost" row of the amount table. The installation checklist and payment rows are
left blank for writing by hand. Any blank field leaves its cell blank.
"""
import re
from pathlib import Path

import fitz  # PyMuPDF

from .formatting import document_value, fmt_number

TEMPLATE_PATH = (
    Path(__file__).parent.parent.parent / "DOCS" / "customer_details_template.pdf"
)

FONT = "hebo"          # built-in Helvetica Bold: filled values stand out from the printed labels
FONT_SIZE = 10         # same size as the template's row labels
MIN_FONT_SIZE = 8      # one-line values shrink down to this before wrapping
PAD = 5                # left padding inside a cell, matches the labels
TEXT_COLOR = (0, 0, 0)

# Cell geometry in PDF points, measured from the template (A4, 596 x 842).
# Columns of the "Particular" part of the details table.
_FULL = (219.0, 558.0)    # whole "Particular" cell
_LEFT = (219.0, 393.0)    # left half
_RIGHT = (393.0, 558.0)   # right half

# Row top/bottom per details-table row.
_ROWS = {
    "name":    (107.6, 130.1),
    "address": (130.1, 158.6),
    "mobile":  (158.6, 181.9),          # row 3: Mobile No / Pincode
    "email":   (181.9, 204.4),
    "aadhar":  (204.4, 226.9),
    "consumer_no": (226.9, 250.1),
    "load":    (250.1, 273.4),
    "inverter": (273.4, 295.9),
    "panel":   (295.9, 318.4),
    "subsidy_app_no": (318.4, 341.6),   # row 10: Subsidy Portal Application No / Date
    "app_no":  (341.6, 364.1),          # row 11: Application No / Date
    "bank":    (364.1, 386.6),          # row 12: Bank Loan / Name Change
}

# "Attended By:" line above the table: the dealer name goes after the label,
# and the system type ("Residential - Single Phase") at the right end.
_ATTENDED_BY_X = (104.7, 360.0)
_ATTENDED_BY_ROW = (64.0, 82.0)
_SYSTEM_TYPE_X = (360.0, 558.0 + PAD)   # ends on the table's right edge

# The template's consumer no row has one cell; the sheet splits it like the
# Mobile No / Pincode row (same divider and label style) for the zone.
_DIVIDER_X = 393.5
_DIVIDER_COLOR = (0.6, 0.6, 0.6)
_LABEL_X = 398.25
_LABEL_FONT = "helv"
_ZONE_LABEL = "Zone:"

# Right-half cells that already carry a printed label ("Pincode:", "Date:");
# the value is written just after where the label ends.
_PINCODE_LABEL_END_X = 437.2
_DATE_LABEL_END_X = 422.1

# Row 12's small box right of the "Name Change" label: ticked when the
# consumer's name has changed.
_NAME_CHANGE_BOX = (483.8, 364.1, 558.0, 386.6)

# Amount table: "Total System Cost" row, amount column.
_TOTAL_COST_CELL = (70.5, 683.3, 306.8, 706.5)


def _s(customer: dict, key: str) -> str:
    """A field as printed (dates DD-MM-YYYY, money 1,50,000, kW 3.3)."""
    return document_value(key, customer.get(key))


def _aadhaar(customer: dict) -> str:
    """Aadhaar in groups of 4 with two spaces between them: '1234  5678  9012'
    (as the customer form shows it, AADHAAR_GAP in utils/customerFields.js)."""
    digits = "".join(ch for ch in _s(customer, "CONSUMER_AADHAR") if not ch.isspace())
    return "  ".join(digits[i:i + 4] for i in range(0, len(digits), 4))


def _required_load(customer: dict) -> str:
    """Solar Capacity with its unit: '3.3 kW'."""
    v = _s(customer, "SOLAR_CAPACITY")
    return f"{v} kW" if v else ""


def _inverter_capacity(customer: dict) -> str:
    """'3 kW' (the make goes in the cell on its left)."""
    cap = _s(customer, "INVERTER_CAPACITY")
    return f"{cap} kW" if cap else ""


def _panel_capacity(customer: dict) -> str:
    """'540 W * 6 = 3.24 kW' — whatever parts are present (the make goes in
    the cell on its left)."""
    watt = _s(customer, "PANEL_WATT")
    qty = _s(customer, "NO_OF_PANEL")

    spec = ""
    if watt:
        spec = f"{watt} W"
        if qty:
            spec += f" * {qty}"

    total_w = customer.get("TOTAL_PANEL_CAPACITY")
    if total_w:
        total = f"{fmt_number(total_w / 1000)} kW"
        spec = f"{spec} = {total}" if spec else total

    return spec


def _system_type(customer: dict) -> str:
    """'Residential - Single Phase' (whichever part is set)."""
    return " - ".join(v for v in (_s(customer, "INSTALLATION_TYPE"), _s(customer, "PHASE")) if v)


def _write_right(page: fitz.Page, x0: float, x1: float, row: tuple, text: str) -> None:
    """One line ending at x1 - PAD (shrunk down to MIN_FONT_SIZE to fit)."""
    if not text:
        return
    size = FONT_SIZE
    while size > MIN_FONT_SIZE and fitz.get_text_length(text, FONT, size) > (x1 - x0) - 2 * PAD:
        size -= 0.5
    y0, y1 = row
    width = fitz.get_text_length(text, FONT, size)
    page.insert_text((x1 - PAD - width, (y0 + y1) / 2 + size * 0.35), text,
                     fontname=FONT, fontsize=size, color=TEXT_COLOR)


def _split_zone_cell(page: fitz.Page, row: tuple) -> float:
    """Divide the consumer no cell in two and print the "Zone:" label in the
    right half. Returns where the zone value starts."""
    y0, y1 = row
    page.draw_line((_DIVIDER_X, y0), (_DIVIDER_X, y1), color=_DIVIDER_COLOR, width=1)
    page.insert_text((_LABEL_X, (y0 + y1) / 2 + FONT_SIZE * 0.35), _ZONE_LABEL,
                     fontname=_LABEL_FONT, fontsize=FONT_SIZE, color=TEXT_COLOR)
    return _LABEL_X + fitz.get_text_length(_ZONE_LABEL, _LABEL_FONT, FONT_SIZE)


def _write(page: fitz.Page, x0: float, x1: float, row: tuple, text: str) -> None:
    """
    Write `text` vertically centred in the cell spanning x0..x1 / row.
    Shrinks the font to fit on one line; if it still doesn't fit at the
    minimum size, wraps inside the cell instead.
    """
    if not text:
        return
    y0, y1 = row
    width = (x1 - x0) - 2 * PAD

    size = FONT_SIZE
    while size > MIN_FONT_SIZE and fitz.get_text_length(text, FONT, size) > width:
        size -= 0.5

    if fitz.get_text_length(text, FONT, size) <= width:
        baseline = (y0 + y1) / 2 + size * 0.35
        page.insert_text((x0 + PAD, baseline), text,
                         fontname=FONT, fontsize=size, color=TEXT_COLOR)
        return

    # Too long for one line: wrap within the cell, using the largest size
    # that fits (insert_textbox writes nothing and returns < 0 if it doesn't).
    rect = fitz.Rect(x0 + PAD, y0 + 1, x1 - PAD, y1 - 1)
    size = FONT_SIZE - 1
    while size >= 5:
        if page.insert_textbox(rect, text, fontname=FONT, fontsize=size,
                               color=TEXT_COLOR) >= 0:
            return
        size -= 0.5


def _tick(page: fitz.Page, box: tuple) -> None:
    """Draw a check mark centred in `box` (Helvetica has no ✓ glyph)."""
    x0, y0, x1, y1 = box
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    h = (y1 - y0) * 0.5
    page.draw_polyline(
        [(cx - h * 0.5, cy), (cx - h * 0.15, cy + h * 0.4), (cx + h * 0.55, cy - h * 0.45)],
        color=TEXT_COLOR, width=1.6, closePath=False,
    )


def build_customer_details_pdf(customer: dict) -> bytes:
    """Return the filled Customer Details sheet as PDF bytes."""
    doc = fitz.open(TEMPLATE_PATH)
    try:
        page = doc[0]
        R = _ROWS

        _write(page, *_ATTENDED_BY_X, _ATTENDED_BY_ROW, _s(customer, "DEALER_NAME"))
        _write_right(page, *_SYSTEM_TYPE_X, _ATTENDED_BY_ROW, _system_type(customer))
        _write(page, *_FULL, R["name"], _s(customer, "CONSUMER_NAME"))
        _write(page, *_FULL, R["address"], _s(customer, "CONSUMER_ADDRESS"))
        _write(page, *_LEFT, R["mobile"], _s(customer, "CONSUMER_PHONE"))
        _write(page, _PINCODE_LABEL_END_X - PAD + 3, _RIGHT[1], R["mobile"],
               _s(customer, "PIN_CODE"))
        _write(page, *_FULL, R["email"], _s(customer, "CONSUMER_EMAIL"))
        _write(page, *_FULL, R["aadhar"], _aadhaar(customer))
        _write(page, *_LEFT, R["consumer_no"], _s(customer, "CONSUMER_NO"))
        zone_x = _split_zone_cell(page, R["consumer_no"])
        _write(page, zone_x - PAD + 3, _RIGHT[1], R["consumer_no"], _s(customer, "ZONE"))
        _write(page, *_FULL, R["load"], _required_load(customer))
        _write(page, *_LEFT, R["inverter"], _s(customer, "INVERTER_MAKE"))
        _write(page, *_RIGHT, R["inverter"], _inverter_capacity(customer))
        _write(page, *_LEFT, R["panel"], _s(customer, "PANEL_COMPANY"))
        _write(page, *_RIGHT, R["panel"], _panel_capacity(customer))
        for row, no_key, date_key in (
            ("subsidy_app_no", "SUBSIDY_APP_NO", "SUBSIDY_APP_DATE"),
            ("app_no", "CONSUMER_APP_NO", "CONSUMER_APP_DATE"),
        ):
            _write(page, *_LEFT, R[row], _s(customer, no_key))
            _write(page, _DATE_LABEL_END_X - PAD + 3, _RIGHT[1], R[row],
                   _s(customer, date_key))
        # No bank (null) means no loan: the cell stays blank.
        _write(page, *_LEFT, R["bank"], _s(customer, "BANK_LOAN"))
        if customer.get("NAME_CHANGE") is True:
            _tick(page, _NAME_CHANGE_BOX)

        x0, y0, x1, y1 = _TOTAL_COST_CELL
        cost = _s(customer, "SYSTEM_COST")
        _write(page, x0, x1, (y0, y1), f"Rs. {cost}" if cost else "")

        return doc.tobytes(garbage=3, deflate=True)
    finally:
        doc.close()


def details_sheet_filename(customer: dict) -> str:
    name = re.sub(r"[^A-Za-z0-9]+", "_", _s(customer, "CONSUMER_NAME")).strip("_")
    return f"Customer_Details_{name or 'customer'}.pdf"
