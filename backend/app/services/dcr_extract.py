"""
Read the panel serial numbers (and a few checks) out of a government DCR PDF.

The DCR certificate from solardcrportal.nise.res.in is a text PDF (not a scan),
so its words can be read directly. The serials appear under "Panel Sr Numbers"
(e.g. "WS09269076851608 (540 Wp)") and again in the warranty certificate's
table; their page varies with the number of panels, so every page is read and
each serial is kept once, in the order it first appears.

Also read, to check the DCR against the customer: the DCR certificate number,
the portal application number (NP-…), and the panel count + kW the DCR states.
Nothing here touches the database.
"""
from __future__ import annotations

import re

import fitz  # PyMuPDF

# The "Panel Sr Numbers" list prints every serial followed by its wattage,
# "UMHDB10FJZ600B029643 (600 Wp)". That label is what marks a serial, because
# makers write them differently: Waaree "WS09269076851608" (letters then
# digits), UTL/Fujiyama "UMHDB10FJZ600B029643" (letters and digits mixed).
SERIAL_WP_RE = re.compile(r"(?<![A-Za-z0-9-])([A-Za-z0-9]{8,30})\s*\(\s*(\d{2,4})\s*Wp\s*\)", re.I)
# Fallback when no serial carries a wattage: 2–5 capital letters then 10–18
# digits. Word boundaries keep it from matching inside longer tokens.
SERIAL_RE = re.compile(r"\b([A-Z]{2,5}\d{10,18})\b")
# "Panel Sr Numbers Return": panels sent back to the maker / seller. They are
# not this customer's (they get fitted at someone else's), so they are left
# out. The list runs to the next list, the warranty certificate or the end.
RETURNED_RE = re.compile(
    r"Panel\s+Sr\s+Numbers\s+Return\b(.*?)(?=Panel\s+Sr\s+Numbers\b(?!\s+Return)|Warranty|\Z)", re.I | re.S)
CERT_RE = re.compile(r"DCR\s+Certificate\s+Number\s*:?\s*([\d]{4}(?:-\d{4}){3})", re.I)
APP_RE = re.compile(r"\b(NP-[A-Z0-9]+-\d+)\b")
# "Invoice / E-Way Ref | Date | KW (Kilowatt) | Quantity" then the values.
TOTALS_RE = re.compile(
    r"KW\s*\(Kilowatt\)\s*Quantity\s+(\S+)\s+(\d{1,2}-[A-Za-z]{3}-\d{4})\s+([\d.]+)\s+(\d+)", re.I)
CELL_TECH_RE = re.compile(r"Cell\s+Technology\s*:\s*([A-Za-z][A-Za-z \-]*?)\s*[)\n,]", re.I)
# Warranty certificate, Section D: "Product / Workmanship Warranty | 10 years".
PRODUCT_WARRANTY_RE = re.compile(r"Product\s*/\s*Workmanship\s+Warranty\s+(\d{1,2})\s*years?", re.I)
PERFORMANCE_WARRANTY_RE = re.compile(r"Performance\s+Warranty\s+(\d{1,2})\s*years?", re.I)
MODULE_MAKER_RE = re.compile(r"Solar\s+Module\s+Manufactured\s+By\s*:\s*(.+?)\s*(?:Address|$)", re.I | re.M)


def _pdf_text(pdf_bytes: bytes) -> str:
    with fitz.open(stream=pdf_bytes, filetype="pdf") as doc:
        return "\n".join(page.get_text() for page in doc)


def _unique(items):
    seen, out = set(), []
    for it in items:
        if it not in seen:
            seen.add(it)
            out.append(it)
    return out


def extract_from_text(text: str) -> dict:
    """The DCR's details from its text (split out so tests need no PDF)."""
    returned = _unique(no.upper() for part in RETURNED_RE.findall(text)
                       for no, _watt in SERIAL_WP_RE.findall(part) if re.search(r"\d", no))
    wp = {}
    for no, watt in SERIAL_WP_RE.findall(text):
        no = no.upper()
        if re.search(r"\d", no) and no not in returned:
            wp.setdefault(no, int(watt))
    serials = list(wp) or [s for s in _unique(SERIAL_RE.findall(text)) if s not in returned]

    cert = CERT_RE.search(text)
    app = APP_RE.search(text)
    totals = TOTALS_RE.search(text)
    techs = _unique(t.strip() for t in CELL_TECH_RE.findall(text))
    maker = MODULE_MAKER_RE.search(text)

    product = PRODUCT_WARRANTY_RE.search(text)
    performance = PERFORMANCE_WARRANTY_RE.search(text)
    quantity = int(totals.group(4)) if totals else None
    kw = float(totals.group(3)) if totals else None
    return {
        "serials": serials,
        "returned": returned,
        "panel_wp": sorted(set(wp.values())),
        "certificate_no": cert.group(1) if cert else None,
        "app_no": app.group(1).upper() if app else None,
        "invoice_no": totals.group(1) if totals else None,
        "quantity": quantity,
        "kw": kw,
        "cell_technology": techs[0] if techs else None,
        "product_warranty_years": int(product.group(1)) if product else None,
        "performance_warranty_years": int(performance.group(1)) if performance else None,
        "module_maker": re.sub(r"\s+", " ", maker.group(1)).strip() if maker else None,
    }


def extract_dcr(pdf_bytes: bytes) -> dict:
    """The DCR's details; raises ValueError if the PDF can't be read."""
    try:
        text = _pdf_text(pdf_bytes)
    except Exception as exc:  # noqa: BLE001 — any parse failure is "unreadable"
        raise ValueError("Could not read the DCR PDF") from exc
    return extract_from_text(text)


def _digits(v) -> str:
    return re.sub(r"\D", "", str(v or ""))


def dcr_warnings(info: dict, customer: dict, listed: str = "the DCR lists") -> list[str]:
    """Plain-language problems to show the admin next to the serials found.
    `listed` = how to name the list when the serials are not the DCR's own."""
    out = []
    serials = info.get("serials") or []
    if not serials:
        out.append("No panel serial numbers were found in this DCR. Type them in by hand.")
    qty = info.get("quantity")
    if qty is not None and serials and qty != len(serials):
        out.append(f"The DCR says {qty} panels but {len(serials)} serial numbers were found.")
    panels = customer.get("NO_OF_PANEL")
    if panels and serials and int(panels) != len(serials):
        out.append(f"The customer has {panels} panels but {listed} {len(serials)} serial numbers.")
    lengths = {len(s) for s in serials}
    if len(lengths) > 1:
        out.append("Some serial numbers are a different length from the others — check them.")
    app_no = info.get("app_no")
    mine = (customer.get("SUBSIDY_APP_NO") or "").upper()
    if app_no and mine and app_no != mine:
        out.append(f"This DCR is for application {app_no}, but this customer's portal application is {mine}. "
                   "Is it the right customer's DCR?")
    watt = customer.get("PANEL_WATT")
    wps = info.get("panel_wp") or []
    if watt and wps and any(int(w) != int(watt) for w in wps):
        out.append(f"The DCR's panels are {', '.join(map(str, wps))} Wp; the customer's panels are {watt} W.")
    return out


def clean_serials(raw) -> list[str]:
    """Serials typed by hand: split on commas/spaces/new lines, upper-case,
    keep letters and digits only, drop blanks and repeats."""
    if isinstance(raw, str):
        parts = re.split(r"[\s,;]+", raw)
    else:
        parts = [str(p) for p in (raw or [])]
    cleaned = (re.sub(r"[^A-Z0-9]", "", p.upper()) for p in parts)
    return _unique(p for p in cleaned if p)
