"""HTTP errors that carry more than the one-sentence `detail`."""
from fastapi import HTTPException


class Conflict(HTTPException):
    """409 for a save that would overwrite someone else's change. `extra` goes
    into the body next to `detail` (main.py), e.g. {"conflict": "payments",
    "received_payments": [...]}, so the page can show the latest values."""

    def __init__(self, detail: str, **extra):
        super().__init__(status_code=409, detail=detail)
        self.extra = extra


def who_when(stamp: dict | None) -> str:
    """ "by Ravi at 10:42" from a {by_name, at} stamp (India time); "" without one."""
    if not stamp:
        return ""
    from datetime import datetime
    from .localtime import BUSINESS_TZ
    parts = []
    if stamp.get("by_name"):
        parts.append(f"by {stamp['by_name']}")
    try:
        at = datetime.fromisoformat(stamp["at"]).astimezone(BUSINESS_TZ)
        parts.append(f"at {at:%H:%M}")
    except (KeyError, TypeError, ValueError):
        pass
    return " ".join(parts)
