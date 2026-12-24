"""
The inverter + panel datasheet delivered with Download Documents.

The sheets themselves are prebuilt (scripts/build_datasheets.py): each source
PDF in backend/Data sheet/ is compressed to about 150 KB and uploaded to R2
under datasheets/, and DOCS/datasheets/index.json lists them — kind (inverter /
panel), make, the size range taken from the file name (kW for inverters, W for
panels) and the R2 key. Nothing is stored on the customer: the sheets are
picked fresh on every download from INVERTER_MAKE + INVERTER_CAPACITY and
PANEL_COMPANY + PANEL_WATT.

Rules:
  • the make matches the sheet's make with case, spaces and punctuation ignored
    ("K Solare" = "KSOLARE"; "Vikram Solar" also takes a "Vikram" sheet);
  • the size must be inside the sheet's range; when two sheets of a make both
    cover it (600 W in "500 to 600" and "600 to 630"), the higher range wins;
  • both sheets or nothing: with either one missing no datasheet is delivered
    (half a datasheet could be uploaded by mistake) and `missing` says why.

The inverter sheet comes first, then the panel sheet, joined into one PDF
"5_<Name>_Datasheet.pdf" — by the browser from the R2 links (free), or by the
server only for the fallback zip. Never part of the signing page's download.
"""
import json
import re
from functools import lru_cache
from pathlib import Path

INDEX_PATH = Path(__file__).resolve().parents[2] / "DOCS" / "datasheets" / "index.json"
OUT_SUFFIX = "_Datasheet.pdf"
_EPS = 1e-6


def make_key(text) -> str:
    """'K Solare' / 'KSOLARE' → 'ksolare': what makes are matched on (also
    by scripts/build_datasheets.py for the index)."""
    return re.sub(r"[^a-z0-9]", "", str(text or "").lower())


@lru_cache(maxsize=1)
def load_index() -> tuple[dict, ...]:
    """The sheets in R2 (DOCS/datasheets/index.json); none when the file is missing."""
    try:
        return tuple(json.loads(INDEX_PATH.read_text(encoding="utf-8")))
    except FileNotFoundError:
        return ()


def _same_make(customer_key: str, sheet_key: str) -> bool:
    if not customer_key or not sheet_key:
        return False
    return customer_key == sheet_key or customer_key.startswith(sheet_key)


def _number(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def find_sheet(kind: str, make, size, index=None) -> dict | None:
    """The sheet for this make and size (kW / W), the highest range winning
    when several cover it; None when there is none."""
    key, size = make_key(make), _number(size)
    if not key or size is None:
        return None
    hits = [s for s in (load_index() if index is None else index)
            if s["kind"] == kind and _same_make(key, s["key"])
            and s["min"] - _EPS <= size <= s["max"] + _EPS]
    if not hits:
        return None
    return max(hits, key=lambda s: (s["max"], s["min"]))


def _fmt(n) -> str:
    return f"{float(n):g}"


def _describe(kind: str, make, size) -> str:
    unit = "kW" if kind == "inverter" else "W"
    what = "inverter" if kind == "inverter" else "panel"
    if not make and _number(size) is None:
        return f"{what} make and size not set"
    if not make:
        return f"{what} make not set"
    if _number(size) is None:
        return f"{make} {what} size not set"
    return f"no sheet for {make} {_fmt(size)} {unit} {what}"


def pick(customer: dict, index=None) -> dict:
    """{"name", "keys": [inverter R2 key, panel R2 key]} when both sheets are
    found, else {"missing": "Datasheet not added: …"}."""
    inv_make, inv_size = customer.get("INVERTER_MAKE"), customer.get("INVERTER_CAPACITY")
    pan_make, pan_size = customer.get("PANEL_COMPANY"), customer.get("PANEL_WATT")
    inverter = find_sheet("inverter", inv_make, inv_size, index)
    panel = find_sheet("panel", pan_make, pan_size, index)
    gaps = []
    if not inverter:
        gaps.append(_describe("inverter", inv_make, inv_size))
    if not panel:
        gaps.append(_describe("panel", pan_make, pan_size))
    if gaps:
        return {"missing": "Datasheet not added: " + "; ".join(gaps) + "."}
    return {"name": out_name(customer.get("CONSUMER_NAME")),
            "keys": [inverter["r2_key"], panel["r2_key"]]}


def out_name(customer_name=None) -> str:
    from .doc_generation import sanitize, zip_name
    name = sanitize(customer_name or "")
    return zip_name("Datasheet", (name + OUT_SUFFIX) if name else OUT_SUFFIX.lstrip("_"))
