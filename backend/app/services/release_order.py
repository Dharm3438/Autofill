"""The release order message (Customers page → Release order), sent by hand
from the admin's own WhatsApp to the dealer who does this work."""
import math
import re

from .zones import subdivision_text

# Offered in the window's "Send to" list, besides typing a number. The dealers'
# mobiles come from the Dealer list (Dropdown Lists), so they are kept there;
# renaming one of them there means changing the name here too.
RELEASE_ORDER_DEALERS = ("Santosh Gadia", "Somnath Chaudhary")
OFFICE_PHONE = "9975701977"


async def recipients(database) -> list[dict]:
    """[{name, phone}]: phone None = no mobile in the Dealer list."""
    phones = {d["key"]: d.get("phone") async for d in database.catalog_items.find(
        {"type": "dealer", "key": {"$in": [n.lower() for n in RELEASE_ORDER_DEALERS]}}, {"key": 1, "phone": 1})}
    return [*({"name": n, "phone": phones.get(n.lower()) or None} for n in RELEASE_ORDER_DEALERS),
            {"name": "Office", "phone": OFFICE_PHONE}]

# "HIRAPUR ROAD, CHALISGAON -424101": the message leaves the pin code out.
_PIN_AT_END = re.compile(r"[\s,.\-–(]*(?:pin\s*(?:code)?[\s:.\-]*)?\b\d{3}\s?\d{3}\b[\s.,)]*$", re.IGNORECASE)


def _capacity(kw) -> str:
    """3.6 -> "3 KW": whole kW, never rounded up (below 1 kW as it is)."""
    if not kw:
        return ""
    return f"{math.floor(kw) if kw >= 1 else f'{kw:g}'} KW"


def _lines(customer: dict) -> list[tuple]:
    text = lambda f: " ".join(str(customer.get(f) or "").split())  # noqa: E731
    return [
        ("Consumer No", text("CONSUMER_NO")),
        ("Subdivision", subdivision_text(customer)),
        ("Name", text("CONSUMER_NAME")),
        ("Address", _PIN_AT_END.sub("", text("CONSUMER_ADDRESS"))),
        ("Application No", text("CONSUMER_APP_NO")),
        ("Solar Capacity", _capacity(customer.get("SOLAR_CAPACITY"))),
    ]


def message(customer: dict) -> str:
    """A heading, then "Label: value" lines (*…* is bold in WhatsApp); a blank
    value's line is left out."""
    return "\n".join(["*RELEASE ORDER*", "", *(f"*{label}:* {value}" for label, value in _lines(customer) if value)])


def missing(customer: dict) -> list[str]:
    return [label for label, value in _lines(customer) if not value]
