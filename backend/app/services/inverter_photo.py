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
  photo {id, stamped, bytes, geo, taken_at, sent_at, source customer|office}
  checked {at, by, photo_id}   the office accepted THAT photo
  retake {at, by, photo_id, reason}    the office wants another one
  portal {at, by}              uploaded on the government portal

`checked` and `retake` name the photo they are about, so a new photo is always
looked at again. A worker's inverter photo (site link) counts too when the
customer has sent none: nothing here ever changes `site` or a step.

Pure functions (no database), so they can be tested on their own. `by` is a
user id, never a name (services/user_rename.py).
"""
import re

from ..models.customer import registered_date
from ..models.installation import merge_steps
from ..models.work_rules import IMPLIED_BY, Work

STATES = ("not_sent", "sent", "opened", "retake", "received", "checked", "uploaded")
# Still waiting for a (good) photo.
PENDING = ("not_sent", "sent", "opened", "retake")
RETAKE_REASONS = ("serial", "blurry", "wrong", "far")
MAX_PHOTO_BYTES = 400 * 1024    # the stamped photo (what goes to the portal)
MAX_RAW_BYTES = 1024 * 1024     # the photo as taken, without the strip
PHOTO_ID_RE = re.compile(r"^[a-f0-9]{16}$")

# Who is on the list, for MongoDB (`installed` makes the final call): the
# inverter step, or a later step that proves it, is ticked.
INSTALLED_QUERY = {"installation_steps": {"$elemMatch": {
    "key": {"$in": ["inverter", *sorted(IMPLIED_BY["inverter"])]}, "status": "done"}}}


def installed(c: dict) -> bool:
    return Work(merge_steps(c.get("installation_steps"))).reached("inverter")


def photo_key(customer_id: str, photo_id: str, raw: bool = False) -> str:
    return f"customers/{customer_id}/inverter_photo/{photo_id}{'_raw' if raw else ''}.jpg"


def worker_photo(c: dict) -> dict | None:
    """The worker's inverter photo from the site link: the serial label when
    there is one (the portal wants the serial readable), else the inverter."""
    doc = (c.get("site") or {}).get("inverter") or {}
    photos = doc.get("photos") or {}
    slots = [s for s in ("label", "inverter") if photos.get(s)]
    if not slots:
        return None
    meta = photos[slots[0]] if isinstance(photos[slots[0]], dict) else {}
    return {"id": f"site:{doc.get('sent_at') or ''}", "source": "worker", "slots": slots,
            "geo": meta.get("geo"), "taken_at": meta.get("taken_at"), "sent_at": doc.get("sent_at"),
            "worker": doc.get("worker")}


def current_photo(c: dict) -> dict | None:
    return (c.get("inverter_photo") or {}).get("photo") or worker_photo(c)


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
    return bool(photo) and (photo.get("geo") or {}).get("lat") is not None


def good_phone(phone) -> bool:
    return bool(re.fullmatch(r"[6-9]\d{9}", str(phone or "")))


def file_name(c: dict) -> str:
    """"119760207621_Ramdas_Pawar_Inverter.jpg": found by consumer no on the portal."""
    name = re.sub(r"[^A-Za-z0-9]+", "_", c.get("CONSUMER_NAME") or "").strip("_")
    return "_".join(x for x in (str(c.get("CONSUMER_NO") or ""), name, "Inverter") if x) + ".jpg"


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
