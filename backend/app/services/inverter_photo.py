"""
Inverter photos for the PM Surya Ghar portal (MNRE OM of 21.12.2026, clause
3(q): for every existing installation, a photo of the inverter clearly showing
its serial number, uploaded in the vendor login by 15.01.2027).

What is kept on the customer, as `inverter_photo` (never in customer answers):
  token, created_at            the customer's own link /photo/<token>; no expiry,
                               it stops taking photos once one is accepted
  sent_at, sent_by, via, sends the link went out (whatsapp by hand | msg91 | copy)
  wa {status, request_id, error, at}   the last MSG91 send
  opened_at                    the customer opened it
  photo {id, parts {front, serial: {bytes, geo, taken_at}}, bytes, sent_at,
         source customer|office}
                               two photos (the inverter's front, its serial
                               number sticker), joined side by side into the one
                               file the portal takes
  checked {at, by, photo_id}   the office accepted THAT photo
  retake {at, by, photo_id, reason}    the office wants another one
  portal {at, by}              uploaded on the government portal

`checked` and `retake` name the photo they are about, so a new photo is always
looked at again. A worker's two inverter photos (site link) count too when the
customer has sent none, but only with the geo-tag badge made as they were taken
(geo.badge): older ones, some with a location copied from the installation
photo, don't, and neither does a single photo sent before there were two: the page
shows those (`older_worker_slots`) but they can't be accepted. Those
customers are asked through their link. Nothing here ever changes `site` or a step.

Pure functions (no database), so they can be tested on their own. `by` is a
user id, never a name (services/user_rename.py).
"""
import re

from ..models.customer import registered_date
from ..models.work_rules import Work

STATES = ("not_sent", "sent", "opened", "retake", "received", "checked", "uploaded")
# Still waiting for a (good) photo.
PENDING = ("not_sent", "sent", "opened", "retake")
PARTS = ("front", "serial")     # the two photos, in the order they are joined
MAX_JOINED_BYTES = 300 * 1024   # both, side by side (what goes to the portal)
MAX_RAW_BYTES = 1024 * 1024     # one photo as taken, without the badge
PHOTO_ID_RE = re.compile(r"^[a-f0-9]{16}$")

def installed(c: dict) -> bool:
    """The inverter step, or a later step that proves it, is ticked. Everyone is
    on the page; this is only the row's tag and the Inverter filter."""
    return Work(c.get("installation_steps")).reached("inverter")


def wiring_ticked(c: dict) -> bool:
    """The whole wiring group: with the inverter not ticked, the inverter is
    probably up and only its tick is missing."""
    return not Work(c.get("installation_steps")).wiring_left()


def photo_key(customer_id: str, photo_id: str, part: str = "") -> str:
    """The joined file, or one photo as taken (`part`; "raw" = a single photo of before)."""
    return f"customers/{customer_id}/inverter_photo/{photo_id}{'_' + part if part else ''}.jpg"


def worker_photo(c: dict) -> dict | None:
    """The worker's inverter photo and serial label from the site link, when both
    carry the badge."""
    doc = (c.get("site") or {}).get("inverter") or {}
    photos = doc.get("photos") or {}
    parts = {}
    for part, slot in zip(PARTS, ("inverter", "label")):
        meta = photos.get(slot)
        if not isinstance(meta, dict) or not (meta.get("geo") or {}).get("badge"):
            return None
        parts[part] = {"geo": meta["geo"], "taken_at": meta.get("taken_at")}
    return {"id": f"site:{doc.get('sent_at') or ''}", "source": "worker", "parts": parts,
            "joined": "joined" in photos, "sent_at": doc.get("sent_at"), "worker": doc.get("worker")}


def older_worker_slots(c: dict) -> list:
    """The site link's inverter photos that don't count (no badge, or only one
    of the two): shown on the page to look at, never accepted. Only the inverter's
    own photos, no wiring ones. [] once there is a photo that counts."""
    if current_photo(c):
        return []
    photos = ((c.get("site") or {}).get("inverter") or {}).get("photos") or {}
    return [slot for slot in ("joined", "inverter", "label") if photos.get(slot)]


def own_photo(c: dict) -> dict | None:
    """The two photos from the customer's link or added by the office."""
    photo = (c.get("inverter_photo") or {}).get("photo")
    return photo if photo and photo.get("parts") else None


def current_photo(c: dict) -> dict | None:
    return own_photo(c) or worker_photo(c)


def state(c: dict) -> str:
    ip = c.get("inverter_photo") or {}
    if (ip.get("portal") or {}).get("at"):
        return "uploaded"
    photo = current_photo(c)
    if photo:
        if (ip.get("checked") or {}).get("photo_id") == photo["id"]:
            return "checked"
        if (ip.get("retake") or {}).get("photo_id") == photo["id"]:
            return "retake"
        return "received"
    if ip.get("opened_at"):
        return "opened"
    return "sent" if ip.get("sent_at") else "not_sent"


def has_location(photo: dict | None) -> bool:
    """Both photos carry one."""
    return bool(photo) and all(((photo["parts"].get(p) or {}).get("geo") or {}).get("lat") is not None for p in PARTS)


def good_phone(phone) -> bool:
    return bool(re.fullmatch(r"[6-9]\d{9}", str(phone or "")))


def file_name(c: dict, namesake: bool = False) -> str:
    """"Ramdas Pawar install inverter photo.jpg"; with the last 4 digits of the
    consumer number after the name when another customer has the same one (and
    "commercial": the same person's Residential record has the same number)."""
    name = " ".join(re.sub(r'[\\/:*?"<>|.\x00-\x1f]+', " ", c.get("CONSUMER_NAME") or "").split()) or "Customer"
    last4 = str(c.get("CONSUMER_NO") or "")[-4:] if namesake else ""
    kind = "commercial" if namesake and c.get("INSTALLATION_TYPE") == "Commercial" else ""
    return " ".join(x for x in (name, last4, kind, "install inverter photo") if x) + ".jpg"


def month(c: dict) -> str:
    return (c.get("REGISTERED_DATE") or registered_date(c) or "")[:7]


def in_period(m: str, period: str) -> bool:
    """`period`: "" = all, "2026-04" = a month, "fy2026" = April 2026 to March 2027."""
    if not period:
        return True
    if period.startswith("fy"):
        y = int(period[2:])
        return f"{y}-04" <= m <= f"{y + 1}-03"
    return m == period
