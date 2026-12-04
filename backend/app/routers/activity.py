"""
Activity page (admin only, `activity:view`): what everyone did on one day.

GET /api/activity?date=YYYY-MM-DD (default: India's today) answers the whole
day at once — entries newest first, tiles, a card per person — and the page
filters by person / kind / search in the browser. The words and old → new
values come from services/activity_feed.py; the records themselves are the
activity log every write endpoint already keeps (services/activity.py).
"""
from datetime import date
from typing import Optional

from bson import ObjectId
from fastapi import APIRouter, Depends, HTTPException, Query

from ..core.database import get_db
from ..core.localtime import local_today
from ..core.permissions import P, require
from ..services.activity_feed import build_feed

router = APIRouter(prefix="/activity", tags=["activity"])

# A day's log is small (tens to a few hundred records); this only guards
# against a runaway day growing the answer without bound.
MAX_RECORDS = 2000


@router.get("")
async def day_activity(day: Optional[str] = Query(None, alias="date"), user=Depends(require(P.ACTIVITY_VIEW))):
    today = local_today()
    try:
        d = date.fromisoformat(day) if day else today
    except ValueError:
        raise HTTPException(status_code=422, detail="Date must be YYYY-MM-DD")

    db = get_db()
    acts = [a async for a in db.activity_log.find({"day": d.isoformat()}).sort("at", -1).limit(MAX_RECORDS)]
    users = [u async for u in db.users.find({}, {"name": 1, "username": 1, "email": 1, "roles": 1, "is_active": 1})]

    created_ids = [a["customer_id"] for a in acts if a.get("action") == "customer_created" and a.get("customer_id")]
    oids = [ObjectId(i) for i in created_ids if ObjectId.is_valid(i)]
    created = {}
    if oids:
        async for c in db.customers.find({"_id": {"$in": oids}},
                                         {"SOLAR_CAPACITY": 1, "DEALER_NAME": 1, "INSTALLATION_DISTRICT": 1}):
            created[str(c["_id"])] = c

    data = build_feed(acts, users, created)
    data.update({"date": d.isoformat(), "today": today.isoformat(), "truncated": len(acts) >= MAX_RECORDS})
    return {"success": True, "data": data}
