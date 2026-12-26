"""The release order message (Customers page → Release order), sent by hand
from the admin's own WhatsApp to one fixed number."""
import math
import re

from .zones import subdivision_text

# Where every release order goes.
RELEASE_ORDER_PHONE = "9975701977"

# "HIRAPUR ROAD, CHALISGAON -424101": the message leaves the pin code out.
_PIN_AT_END = re.compile(r"[\s,.\-–(]*(?:pin\s*(?:code)?[\s:.\-]*)?\b\d{3}\s?\d{3}\b[\s.,)]*$", re.IGNORECASE)


def _capacity(kw) -> str:
    """3.6 -> "3KW": whole kW, never rounded up (below 1 kW as it is)."""
    if not kw:
        return ""
    return f"{math.floor(kw) if kw >= 1 else f'{kw:g}'}KW"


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
    """One value per line, no labels; a blank one is left out."""
    return "\n".join(value for _label, value in _lines(customer) if value)


def missing(customer: dict) -> list[str]:
    return [label for label, value in _lines(customer) if not value]
