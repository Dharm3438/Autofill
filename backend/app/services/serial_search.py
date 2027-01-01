"""Finding a customer by an inverter or panel serial number (Customers and
Installations search boxes, for users who work on documents).

Where serials live: INVERTER_SR_NO (comma-separated text) and, for panels,
`dcr.serials`, `site_panel_serials` (site link) and `portal.panel_serials`.

Typing is forgiven only where labels are misread: O = 0, I = 1, and spaces,
dashes, dots and slashes don't matter. Any part of a serial is enough ("CVO450").
Nothing else is guessed: a near-miss is another unit.
"""
import re

INVERTER_FIELD = "INVERTER_SR_NO"
# (stored at, where it came from), in the order a match is reported.
PANEL_FIELDS = (("dcr.serials", "DCR"), ("site_panel_serials", "site link"),
                ("portal.panel_serials", "portal"))
SERIAL_FIELDS = (INVERTER_FIELD, *(f for f, _ in PANEL_FIELDS))
# Shortest typed part looked up: less would match half the list. Digits alone
# need more, as they are usually part of a phone or consumer number.
MIN_LENGTH = 5
MIN_DIGITS_ONLY = 6
# No serial is longer; keeps a pasted paragraph out of the pattern.
MAX_LENGTH = 40

_SAME = {"O": "[O0]", "0": "[O0]", "I": "[I1]", "1": "[I1]"}
_GAP = r"[\s\-./]*"


def serial_pattern(text: str) -> str | None:
    """The typed text as a pattern for part of a serial, or None when it can't be one."""
    chars = re.sub(r"[\s\-./]", "", str(text or "").strip(" ,;:()\"'")).upper()
    if not re.fullmatch(r"[A-Z0-9]+", chars) or not re.search(r"\d", chars):
        return None
    shortest = MIN_DIGITS_ONLY if chars.isdigit() else MIN_LENGTH
    if not shortest <= len(chars) <= MAX_LENGTH:
        return None
    return _GAP.join(_SAME.get(ch, ch) for ch in chars)


def serial_conditions(text: str) -> list[dict]:
    """Mongo conditions, any of which means a serial carries `text`."""
    pattern = serial_pattern(text)
    return [{f: {"$regex": pattern, "$options": "i"}} for f in SERIAL_FIELDS] if pattern else []


def _values(customer: dict, path: str) -> list:
    value = customer
    for key in path.split("."):
        value = value.get(key) if isinstance(value, dict) else None
    if isinstance(value, str):
        value = re.split(r"[,;\n]+", value)
    return [v.strip() for v in value or [] if isinstance(v, str) and v.strip()]


def matched_serials(customer: dict, texts: list[str]) -> list[dict]:
    """The customer's serials carrying any of `texts`, each once:
    [{kind: inverter | panel, serial, source (panels)}]."""
    patterns = [re.compile(p, re.I) for p in map(serial_pattern, texts) if p]
    if not patterns:
        return []
    out, seen = [], set()
    for path, kind, source in ((INVERTER_FIELD, "inverter", None),
                               *((f, "panel", s) for f, s in PANEL_FIELDS)):
        for value in _values(customer, path):
            if (kind, value.upper()) in seen or not any(p.search(value) for p in patterns):
                continue
            seen.add((kind, value.upper()))
            out.append({"kind": kind, "serial": value, **({"source": source} if source else {})})
    return out


async def serial_matches(collection, ids: list, texts: list[str]) -> dict:
    """{customer id: matched serials} for the customers on the page. Reads
    nothing unless the search could be a serial."""
    if not ids or not any(serial_pattern(t) for t in texts):
        return {}
    found = {}
    async for c in collection.find({"_id": {"$in": ids}}, {f: 1 for f in SERIAL_FIELDS}):
        if hits := matched_serials(c, texts):
            found[c["_id"]] = hits
    return found
