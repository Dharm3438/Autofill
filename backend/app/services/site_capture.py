"""
Site work: what workers send from the site link (routers/site.py), checked
here without touching the database so it can be tested on its own.

A customer's work has six parts, each sent (and then owned) by one worker:
  structure the structure: 2 photos (+ up to 2 more); no geo-tag
  grouting  the cement grouting: 1 photo (+ up to 2 more)
  painting  the colour / coating: 1 photo (+ up to 2 more)
  panels    one serial per panel (scanned, or a photo of the label when it won't
            scan; a scan also sends the camera frame it read, as label_<n>, so
            the office can check every serial) + the customer installation photo (required, geo-tagged:
            taken with the camera, location stamped on it, `geo` kept)
  inverter  (its photos geo-tagged too) the inverter serial (scanned, or a label photo) + the inverter
            photo (both required)
  wiring    optional photos (generation meter, ACDB + DCDB, earthing, 2 other)
Each worker's link shows only the parts given to them on the Today page
(routers/site.link_scope); "Wiring & inverter" is one card holding whichever
of the two sections are theirs.

Panel serials are what the office copies into the portal for the DCR, which
can't be changed once filled, so every serial is checked: its shape, no
duplicate on the customer, never on another customer (routers/site.py).
"""
import hashlib
import re
from collections import Counter
from datetime import date, datetime

from ..core.localtime import BUSINESS_TZ
from ..models.installation import EARLIEST_WORK_DAY, group_step_keys
from .formatting import fmt_date

PARTS = ("structure", "grouting", "painting", "panels", "wiring", "inverter")
PART_LABELS = {"structure": "Structure", "grouting": "Cement grouting", "painting": "Colour",
               "panels": "Panel installation", "wiring": "Wiring", "inverter": "Inverter"}

# The checklist steps each part's send ticks (services/work_steps.site_tick).
PART_STEPS = {
    "structure": ("structure",),
    "grouting": ("cement_grouting",),
    "painting": ("painting",),
    "panels": ("panels",),
    "wiring": tuple(group_step_keys("wiring")),
    "inverter": ("inverter",),
}
STEP_PART = {k: part for part, keys in PART_STEPS.items() for k in keys}

# How the phone knows when a photo was taken (`taken` in a send):
#   camera  taken on the page's own camera (or a serial scanned there): the phone's clock then
#   exif    picked from the gallery, the date written inside the photo
#   file    picked from the gallery without one: the file's date (a guess — a
#           photo forwarded on WhatsApp carries the day it was saved)
TAKEN_HOW = ("camera", "exif", "file")

# Photo-only parts: how many photos are required (photo_1 … photo_n), plus
# EXTRA_SLOTS optional ones.
PHOTO_PARTS = {"structure": 2, "grouting": 1, "painting": 1}
EXTRA_SLOTS = ("extra_1", "extra_2")

# Photo slots per part (fixed file names, so a retried upload overwrites).
# Panel label photos are "label_<n>" (slot n = 1..panel count).
WIRING_SLOTS = ("gen_meter", "acdb_dcdb", "earthing", "other_1", "other_2")
# Slots of the first version, still accepted (a phone may hold such a draft).
OLD_WIRING_SLOTS = ("acdb", "dcdb", "other_3")
SLOT_LABELS = {
    "installation": "Customer installation photo",
    "inverter": "Inverter photo",
    "label": "Serial number sticker",
    "joined": "Inverter photo (both in one)",
    "gen_meter": "Generation meter",
    "acdb_dcdb": "ACDB + DCDB",
    "acdb": "ACDB",
    "dcdb": "DCDB",
    "earthing": "Earthing",
    "other_1": "Other 1", "other_2": "Other 2", "other_3": "Other 3",
    "photo_1": "Photo 1", "photo_2": "Photo 2", "extra_1": "Extra photo 1", "extra_2": "Extra photo 2",
}
MAX_PANELS = 60
MAX_PHOTO_BYTES = 400 * 1024   # the page shrinks photos to ~150-280 KB
MAX_LABEL_CHARS = 40
MAX_TAKEN = MAX_PANELS * 2 + 10   # capture times in one send

# A serial after cleaning: letters / digits (and - or /), 5 to 30 long.
SERIAL_RE = re.compile(r"^[A-Z0-9][A-Z0-9/\-]{4,29}$")
_LABEL_SLOT_RE = re.compile(r"^label_(\d{1,2})$")


class SiteError(ValueError):
    """A send the server refuses (422), with a sentence for the worker."""


def clean_serial(value) -> str:
    """What a scanner or a worker gave, as stored: control characters (codes
    end with \\r) and spaces removed, upper case."""
    text = "".join(ch for ch in str(value or "") if ch.isprintable())
    return re.sub(r"\s+", "", text).upper()


def device_hash(device_key: str) -> str:
    """The phone's random key, as kept on a part (never the key itself)."""
    return hashlib.sha256(f"site-device:{device_key}".encode()).hexdigest()[:32]


def token_hash(token: str) -> str:
    return hashlib.sha256(f"site-link:{token}".encode()).hexdigest()


def photo_key(customer_id: str, part: str, slot: str) -> str:
    return f"customers/{customer_id}/site/{part}/{slot}.jpg"


def photo_slots(part: str) -> tuple:
    """A photo-only part's slots: the required ones, then the optional ones."""
    return tuple(f"photo_{i}" for i in range(1, PHOTO_PARTS[part] + 1)) + EXTRA_SLOTS


def slot_allowed(part: str, slot: str, panel_count: int = MAX_PANELS) -> bool:
    if part in PHOTO_PARTS:
        return slot in photo_slots(part)
    if part == "panels":
        if slot == "installation":
            return True
        m = _LABEL_SLOT_RE.match(slot or "")
        return bool(m) and 1 <= int(m.group(1)) <= min(panel_count, MAX_PANELS)
    if part == "wiring":
        return slot in WIRING_SLOTS or slot in OLD_WIRING_SLOTS
    if part == "inverter":
        return slot in ("inverter", "label", "joined")
    return False


def serial_problem(value: str) -> str | None:
    if not value:
        return "Serial number is empty"
    if not SERIAL_RE.match(value):
        return f"“{value}” doesn't look like a serial number (5–30 letters and digits)"
    return None


# ── Learned shapes ────────────────────────────────────────────────────────────
# There are no per-make rules typed in yet: the shape of a make's serials is
# learned from what earlier customers with that make carry (same length, same
# leading letters). A serial that doesn't fit is a warning, never a refusal.

SHAPE_PREFIX_MAX = 8   # how many leading characters are compared


def serial_shape(values, *, min_samples: int = 3, share: float = 0.8) -> dict | None:
    """{length, prefix, samples}: what most of a make's serials have in common.

    length = the usual length (must be `share` of them, else None);
    prefix = the LONGEST start (letters or digits, up to SHAPE_PREFIX_MAX
    characters) that `share` of the same-length serials carry, "" if none.
    One odd serial in the list can't spoil it. None when too few."""
    vals = [clean_serial(v) for v in values or [] if clean_serial(v)]
    if len(vals) < min_samples:
        return None
    length, n = Counter(len(v) for v in vals).most_common(1)[0]
    if n / len(vals) < share:
        return None
    same = [v for v in vals if len(v) == length]
    prefix = ""
    for k in range(min(length, SHAPE_PREFIX_MAX), 0, -1):
        start, count = Counter(v[:k] for v in same).most_common(1)[0]
        if count / len(same) >= share:
            prefix = start
            break
    return {"length": length, "prefix": prefix, "samples": len(vals)}


def shape_warning(value: str, shape: dict | None) -> str | None:
    if not shape or not value:
        return None
    if len(value) != shape["length"] or (shape["prefix"] and not value.startswith(shape["prefix"])):
        start = f"start with {shape['prefix']}, " if shape["prefix"] else ""
        return f"Other serials of this make {start}{shape['length']} characters long"
    return None


def odd_serials(values) -> list[str]:
    """Serials of ONE customer's panels that differ from the rest (same make, so
    they should look alike): a different length or a different start than most
    of that customer's other panels. Needs 4+ serials and a clear majority."""
    vals = [clean_serial(v) for v in values or [] if clean_serial(v)]
    shape = serial_shape(vals, min_samples=4, share=0.6)
    if not shape:
        return []
    return [v for v in vals if shape_warning(v, shape)]


# ── Sends ─────────────────────────────────────────────────────────────────────

def _photos(part: str, photos, panel_count: int) -> dict:
    out = {}
    for slot, on in (photos or {}).items():
        if not on:
            continue
        if not slot_allowed(part, slot, panel_count):
            raise SiteError(f"Unknown photo: {slot}")
        out[slot] = True
    return out


def _serial_entry(raw: dict, slot_name: str, photos: dict, label: str) -> dict:
    how = (raw or {}).get("how")
    value = clean_serial((raw or {}).get("value"))
    if how == "scan":
        problem = serial_problem(value)
        if problem:
            raise SiteError(f"{label}: {problem}")
        entry = {"value": value, "how": "scan", "format": str(raw.get("format") or "")[:20] or None}
        if slot_name in photos:
            # The scanner keeps a picture of the label it read, so the office
            # can check the scan against it.
            entry["photo"] = slot_name
        return entry
    if how == "photo":
        if slot_name not in photos:
            raise SiteError(f"{label}: take a photo of the label")
        # A photo-only entry has no value until the office reads it.
        return {"value": None, "how": "photo", "photo": slot_name}
    raise SiteError(f"{label}: scan it or take a photo of the label")


def _num(value, lo: float, hi: float):
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return v if lo <= v <= hi else None


def _text(value, n: int):
    t = " ".join(str(value or "").split())[:n]
    return t or None


def clean_geo(raw) -> dict | None:
    """Where and when the installation photo was taken, as the phone saw it
    (stamped on the photo too). None = not sent (an older page, or a resend
    that kept the photo). {missing: True, reason} = no location."""
    if not isinstance(raw, dict):
        return None
    lat, lng = _num(raw.get("lat"), -90, 90), _num(raw.get("lng"), -180, 180)
    out = {
        # gallery = a photo already stamped by a GPS camera app, picked when
        # the phone gave no location (its EXIF GPS, if any, is sent as lat/lng).
        "source": raw.get("source") if raw.get("source") in ("camera", "camera_app", "gallery") else "camera",
        "fresh": raw.get("fresh") is not False,
        "taken_at": _text(raw.get("taken_at"), 40),
    }
    if raw.get("badge") is True:
        out["badge"] = True   # the full badge is below this photo (utils/geoStamp.js)
    if lat is None or lng is None:
        return {**out, "missing": True, "reason": _text(raw.get("reason"), 120) or "No location"}
    acc = _num(raw.get("accuracy"), 0, 100000)
    return {
        **out,
        "lat": round(lat, 6), "lng": round(lng, 6),
        "accuracy": round(acc) if acc is not None else None,
        "place": _text(raw.get("place"), 120),
        "address": _text(raw.get("address"), 300),
        "postcode": _text(raw.get("postcode"), 12),
    }


# Photos the server refuses without a location (part → slots). The other parts'
# photos carry one too when taken on the page, but may come from the gallery.
GEO_SLOTS = {"panels": ("installation",), "inverter": ("inverter", "label")}


def geo_missing(part: str, photos: dict, old_photos: dict, geos: dict) -> list[str]:
    """The names of the geo-tagged photos this send brings without a location.
    A photo sent before and unchanged (same size) is not asked again."""
    out = []
    for slot in GEO_SLOTS.get(part, ()):
        if slot not in photos:
            continue
        before = (old_photos or {}).get(slot)
        same = before is True or (isinstance(before, dict) and before.get("bytes") == photos[slot]["bytes"])
        geo = geos.get(slot)
        if not same and (not geo or geo.get("missing")):
            out.append(SLOT_LABELS.get(slot, slot))
    return out


def geo_warnings(geo: dict | None, customer_pin) -> list[str]:
    """What the office should check about the installation photo's location."""
    if not geo:
        return []
    out = []
    gallery = geo.get("source") == "gallery"
    if gallery:
        out.append("Installation photo picked from the gallery (GPS camera app): check the stamp on it"
                   + (", no GPS data in the file" if geo.get("missing") else ""))
    elif geo.get("missing"):
        out.append("Installation photo has no GPS location")
    elif geo.get("accuracy") and geo["accuracy"] > 200:
        out.append(f"Installation photo location is rough (±{geo['accuracy']} m)")
    if not geo.get("fresh", True):
        out.append("Installation photo may be an old photo (not just taken)")
    pin = re.sub(r"\D", "", str(geo.get("postcode") or ""))
    mine = re.sub(r"\D", "", str(customer_pin or ""))
    if len(pin) == 6 and len(mine) == 6 and pin[:3] != mine[:3]:
        out.append(f"Installation photo taken at PIN {pin} (customer: {mine})")
    return out


def clean_panels(body: dict, record_count: int | None) -> dict:
    """Check a Panels send. `body` = {serials: [{how, value, format}], photos:
    {slot: true}, panel_count?}. Returns what is stored."""
    count = body.get("panel_count")
    if count is not None:
        if not isinstance(count, int) or not 1 <= count <= MAX_PANELS:
            raise SiteError(f"Panel count must be 1 to {MAX_PANELS}")
    expected = count or record_count
    serials = body.get("serials") or []
    if not serials:
        raise SiteError("Scan the panel serial numbers")
    if len(serials) > MAX_PANELS:
        raise SiteError(f"At most {MAX_PANELS} panels")
    if expected and len(serials) != expected:
        raise SiteError(f"{len(serials)} serials for {expected} panels: fill every panel, "
                        "or change the panel count")
    photos = _photos("panels", body.get("photos"), len(serials))
    if "installation" not in photos:
        raise SiteError("Add the customer installation photo")
    entries, seen = [], {}
    for i, raw in enumerate(serials, start=1):
        e = _serial_entry(raw, f"label_{i}", photos, f"Panel {i}")
        if e["value"]:
            if e["value"] in seen:
                raise SiteError(f"Panel {i} is the same as panel {seen[e['value']]} ({e['value']})")
            seen[e["value"]] = i
        entries.append(e)
    return {
        "serials": entries,
        "photos": photos,
        "panel_count": count if count and count != record_count else None,
        "geo": clean_geo(body.get("geo")),
    }


def clean_wiring(body: dict) -> dict:
    photos = _photos("wiring", body.get("photos"), 0)
    labels = {}
    for slot, text in (body.get("labels") or {}).items():
        if slot.startswith("other_") and slot in photos and str(text or "").strip():
            labels[slot] = str(text).strip()[:MAX_LABEL_CHARS]
    return {"photos": photos, "labels": labels}


def clean_inverter(body: dict) -> dict:
    """Two photos, both required: the inverter's front ("inverter") and its
    serial number sticker ("label": the scanner's picture of it, or a photo).
    The phone also sends them joined side by side ("joined"), the one photo
    the office sees and the portal takes; left out when it couldn't be made
    (the office's page joins the two then). A code that wouldn't scan is typed
    by the office from the sticker's photo."""
    photos = _photos("inverter", body.get("photos"), 0)
    need = [text for slot, text in (("inverter", "photo 1 (front of the inverter)"),
                                    ("label", "photo 2 (serial number sticker)")) if slot not in photos]
    if need:
        raise SiteError(f"Take {' and '.join(need)}. If you don't see both on this page, reload it")
    raw = body.get("serial") or {}
    entry = _serial_entry(raw, "label", photos, "Inverter serial") if raw.get("how") else None
    return {"serial": entry, "photos": photos}


def photo_count(doc: dict) -> int:
    """How many photos the office sees: the inverter's two joined are one."""
    photos = doc.get("photos") or {}
    return len(photos) - (2 if "joined" in photos else 0)


def clean_photo_part(part: str, body: dict) -> dict:
    """Structure, grouting, colour: the required photos, and any extra ones."""
    photos = _photos(part, body.get("photos"), 0)
    need = [s for s in photo_slots(part)[:PHOTO_PARTS[part]] if s not in photos]
    if need:
        n = PHOTO_PARTS[part]
        raise SiteError(f"Add {'both photos' if n == 2 else 'the photo'} of the {PART_LABELS[part].lower()}")
    return {"photos": photos}


CLEANERS = {
    **{p: (lambda body, c, p=p: clean_photo_part(p, body)) for p in PHOTO_PARTS},
    "panels": lambda body, c: clean_panels(body, c.get("NO_OF_PANEL")),
    "wiring": lambda body, c: clean_wiring(body),
    "inverter": lambda body, c: clean_inverter(body),
}


def _taken_day(at) -> date | None:
    """India's day of an ISO time from the phone (no zone = India time)."""
    if not isinstance(at, str) or not 10 <= len(at) <= 40:
        return None
    try:
        dt = datetime.fromisoformat(at.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=BUSINESS_TZ)
    return dt.astimezone(BUSINESS_TZ).date()


def clean_taken(raw, slots) -> dict:
    """The capture times a send carries, for its own photos (`slots`) and the
    scanned serial ("serial"): {key: {at, how}}. Anything else is dropped."""
    out = {}
    if not isinstance(raw, dict):
        return out
    for key, v in list(raw.items())[:MAX_TAKEN]:
        if key not in slots and key != "serial":
            continue
        if not isinstance(v, dict) or _taken_day(v.get("at")) is None:
            continue
        how = v.get("how") if v.get("how") in TAKEN_HOW else "file"
        out[key] = {"at": v["at"][:40], "how": how}
    return out


def work_day(taken: dict, today: date) -> tuple[str, list[str]]:
    """The day a part's work was done = the day its photos were taken (the
    latest, when they span days), not the day they were sent. Returns
    (day "YYYY-MM-DD", notes for "Needs a look"). Times in the future or
    before EARLIEST_WORK_DAY are left out; with no usable time, today."""
    days, guessed, bad = [], False, False
    for v in (taken or {}).values():
        d = _taken_day((v or {}).get("at"))
        if d is None:
            continue
        if not EARLIEST_WORK_DAY <= d <= today:
            bad = True
            continue
        days.append(d)
        guessed = guessed or v.get("how") == "file"
    notes = []
    if bad:
        notes.append("A photo's date was impossible (in the future or before 2020): left out")
    if not days:
        notes.append("Capture date unknown: the day it was sent is used")
        return today.isoformat(), notes
    day = max(days)
    if min(days) != day:
        notes.append(f"Photos taken on different days ({fmt_date(min(days).isoformat())} to "
                     f"{fmt_date(day.isoformat())}): {fmt_date(day.isoformat())} used")
    if guessed:
        notes.append("Photo date guessed from the file (no date inside the photo)")
    return day.isoformat(), notes


def panel_values(panels: dict | None) -> list[str]:
    """The panel serials known so far (photo-only slots the office hasn't read
    yet are left out)."""
    return [s["value"] for s in (panels or {}).get("serials") or [] if s.get("value")]


def look_sig(panels: dict | None) -> str:
    """What the office looks at when it checks the panels: the installation
    photo's location + the serials. A look is remembered against this, so a
    new photo or a corrected serial is looked at again."""
    panels = panels or {}
    geo = panels.get("geo") or {}
    raw = "|".join([str(geo.get("taken_at") or ""), str(geo.get("source") or ""), str(geo.get("postcode") or ""),
                    str(geo.get("accuracy") or ""), str(bool(geo.get("missing"))), ",".join(panel_values(panels))])
    return hashlib.sha1(raw.encode()).hexdigest()[:16]


def looked_at(panels: dict | None) -> bool:
    """The office already opened the photo / serials as they are now."""
    return bool(((panels or {}).get("looked") or {}).get("sig")) and panels["looked"]["sig"] == look_sig(panels)


def needs_attention(site: dict, customer: dict) -> list[str]:
    """Short reasons the review page lists a customer under "Needs a look"."""
    out = []
    panels = site.get("panels") or {}
    todo = sum(1 for s in panels.get("serials") or [] if not s.get("value"))
    if todo:
        out.append(f"{todo} panel serial{'s' if todo != 1 else ''} to read from photo")
    seen = looked_at(panels)   # opened by the office: the photo / serial notes go away
    odd = [] if seen else odd_serials(panel_values(panels))
    if odd:
        out.append(f"{len(odd)} panel serial{'s' if len(odd) != 1 else ''} look different from the others "
                   f"({', '.join(odd[:3])}{'…' if len(odd) > 3 else ''})")
    # Compared with the record as it is now: once the record is corrected to
    # the site's count, the note is gone.
    if panels.get("panel_count") and panels["panel_count"] != customer.get("NO_OF_PANEL"):
        out.append(f"Site says {panels['panel_count']} panels (record: {customer.get('NO_OF_PANEL') or '—'})")
    if panels.get("photo_waiting"):
        out.append("Installation photo waiting (office photo kept)")
    if not seen:
        out += geo_warnings(panels.get("geo"), customer.get("PIN_CODE"))
    inv = site.get("inverter") or {}
    if inv and not inv.get("serial"):
        out.append("Inverter serial not sent")
    elif inv and not inv["serial"].get("value"):
        out.append("Inverter serial to read from photo")
    if inv.get("conflict"):
        out.append("Inverter serial differs from the one saved")
    made = customer.get("doc_started_at") or ""
    for part in PARTS:
        doc = site.get(part) or {}
        out += [f"{PART_LABELS[part]}: {n}" for n in doc.get("day_notes") or []]
        moved = doc.get("install_date_changed") or {}
        # Until the documents are made again after the change.
        if moved and made and made < (moved.get("at") or ""):
            out.append(f"Installation date changed by the site photos ({fmt_date(moved.get('from')) or '—'} → "
                       f"{fmt_date(moved.get('to')) or '—'}): make the documents again")
    return out
