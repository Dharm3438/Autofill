"""
How stored values are printed — the one place that turns typed data into text
for documents, the Customer Details sheet and inventory labels.

`document_value` prints capacities and watts as plain numbers ("3.3", "540");
`document_value_with_unit` adds the unit ("3.3 kW", "540 W"). Documents use the
unit form for table cells (full ${FIELD}$ markers) and the plain form for the
short markers inside sentences, where the template already carries the unit
("${KW}$ kWp capacity", "${IKW}$ KW model") — see build_replacements.
"""
from datetime import date


def fmt_number(n) -> str:
    """5.0 -> '5', 3.30 -> '3.3', 3.245 -> '3.245'. None -> ''."""
    if n is None:
        return ""
    return f"{float(n):.3f}".rstrip("0").rstrip(".")


def fmt_inr(n) -> str:
    """Whole rupees with Indian grouping: 150000 -> '1,50,000', -78000 ->
    '-78,000' (a refund from Tally). None -> ''."""
    if n is None:
        return ""
    if int(n) < 0:
        return "-" + fmt_inr(-int(n))
    whole = str(int(n))
    if len(whole) <= 3:
        return whole
    head, tail = whole[:-3], whole[-3:]
    groups = []
    while len(head) > 2:
        groups.insert(0, head[-2:])
        head = head[:-2]
    if head:
        groups.insert(0, head)
    return ",".join(groups + [tail])


def fmt_date(iso) -> str:
    """'2026-03-15' -> '15-03-2026'. None -> ''."""
    if not iso:
        return ""
    return date.fromisoformat(str(iso)[:10]).strftime("%d-%m-%Y")


def fmt_years(n) -> str:
    """Guarantee: 10 -> '10 YEAR' (the wording the documents have always used)."""
    return "" if n is None else f"{int(n)} YEAR"


def fmt_kw(n) -> str:
    """5.4 -> '5.4 kW'."""
    return "" if n is None else f"{fmt_number(n)} kW"


def fmt_watt(n) -> str:
    """540 -> '540 W'."""
    return "" if n is None else f"{fmt_number(n)} W"


def fmt_kwp_from_watts(n) -> str:
    """Total panel capacity is stored in watts: 5400 -> '5.4 kWp'."""
    return "" if n is None else f"{fmt_number(float(n) / 1000)} kWp"


# Field -> formatter. Every field not listed here is text and printed as-is.
DOCUMENT_FORMATS = {
    "SYSTEM_COST":           fmt_inr,
    "AGREEMENT_SYSTEM_COST": fmt_inr,
    "SOLAR_CAPACITY":        fmt_number,
    "SANCTIONED_CAPACITY":   fmt_number,
    "INVERTER_CAPACITY":     fmt_number,
    "PANEL_WATT":            fmt_number,
    "NO_OF_PANEL":           fmt_number,
    "TOTAL_PANEL_CAPACITY":  fmt_number,
    "INVERTER_GUARANTEE":    fmt_years,
    "PANEL_GUARANTEE":       fmt_years,
    "CONSUMER_APP_DATE":     fmt_date,
    "SUBSIDY_APP_DATE":      fmt_date,
    "INSTALLATION_DATE":     fmt_date,
}


def document_value(key: str, value) -> str:
    """One customer field as it appears on a document ('' when blank)."""
    if value is None:
        return ""
    fmt = DOCUMENT_FORMATS.get(key)
    return fmt(value) if fmt else str(value).strip()


# Fields printed with their unit on documents (see module docstring).
UNIT_FORMATS = {
    "SOLAR_CAPACITY":       fmt_kw,
    "SANCTIONED_CAPACITY":  fmt_kw,
    "INVERTER_CAPACITY":    fmt_kw,
    "PANEL_WATT":           fmt_watt,
    "TOTAL_PANEL_CAPACITY": fmt_kwp_from_watts,
}


def document_value_with_unit(key: str, value) -> str:
    """Like document_value, with the unit for capacities / watts ('3.3 kW')."""
    if value is None:
        return ""
    fmt = UNIT_FORMATS.get(key)
    return fmt(value) if fmt else document_value(key, value)
