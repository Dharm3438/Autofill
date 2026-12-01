"""Daily digest trigger, called by a scheduler (not by people).

POST /api/digest/daily is answered only with the right `X-Digest-Key` header
(settings.DIGEST_KEY, a long random secret also stored in the scheduler).
The GitHub Actions workflow .github/workflows/daily-digest.yml calls it every
evening; Render wakes the sleeping backend for that request.
"""
import hmac
from datetime import date

from fastapi import APIRouter, Header, HTTPException, Query

from ..core.config import settings
from ..core.database import get_db
from ..core.localtime import local_today
from ..services.daily_digest import send_daily_digest
from ..services.mailer import EmailNotConfigured, EmailSendError

router = APIRouter(prefix="/digest", tags=["digest"])


@router.post("/daily")
async def send_daily(
    x_digest_key: str = Header(default=""),
    day: date | None = Query(default=None, alias="date"),
    force: bool = False,
):
    """Email today's (India's day) digest to the super admins, once a day.
    `date=YYYY-MM-DD` sends another day; `force=true` sends again."""
    if len(settings.DIGEST_KEY) < 32:
        raise HTTPException(status_code=503, detail="The daily digest is not set up (DIGEST_KEY)")
    if not hmac.compare_digest(x_digest_key.encode(), settings.DIGEST_KEY.encode()):
        raise HTTPException(status_code=403, detail="Wrong digest key")
    try:
        result = await send_daily_digest(get_db(), day or local_today(), force=force)
    except (EmailNotConfigured, EmailSendError) as e:
        print(f"daily digest: email failed: {e}")
        raise HTTPException(status_code=502, detail=f"The digest email could not be sent: {e}")
    print(f"daily digest: {result}")
    return {"success": True, "data": result, "message": "Sent" if result["sent"] else result["reason"]}
