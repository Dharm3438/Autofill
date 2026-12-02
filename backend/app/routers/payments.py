"""Request payments page (admin only — `payments:manage`).

Lists every customer to ask for money now, in three stages (see
models/installation.payment_due): wiring done → pay their own share so panels
can be ordered; panels installed → own share still due; subsidy received →
the whole balance. The page groups them by dealer and builds one WhatsApp
message per dealer, so the answer carries each dealer's mobile number from the
dealer list. Only what the page shows is returned — no customer documents."""
from fastapi import APIRouter, Depends

from ..core.database import get_db
from ..core.permissions import P, require
from ..models.installation import (
    PANELS_STEP,
    PAYMENT_STAGES,
    SUBSIDY_STEP,
    WIRING_STEP,
    merge_steps,
    payment_due,
)

router = APIRouter(prefix="/payments", tags=["payments"])


@router.get("/due")
async def payments_due(_=Depends(require(P.PAYMENTS_MANAGE))):
    db = get_db()
    # Only customers with a cost and at least wiring done can owe anything yet.
    # Left out: customers on hold, and imported pre-app customers that are "old"
    # (same rule as Today and Sales). App customers stay after they turn "old"
    # (every work step done): that is exactly when the balance falls due.
    query = {
        "on_hold": None,
        "$or": [{"customer_category": {"$ne": "old"}}, {"import_batch": {"$exists": False}}],
        "SYSTEM_COST": {"$gt": 0},
        "installation_steps": {"$elemMatch": {
            "key": {"$in": [WIRING_STEP, PANELS_STEP, SUBSIDY_STEP]}, "status": "done",
        }},
    }
    fields = {
        "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "DEALER_NAME": 1, "SOLAR_CAPACITY": 1,
        "SYSTEM_COST": 1, "received_payments.amount": 1, "installation_steps": 1,
        "portal.subsidy_amount": 1,
    }
    customers = []
    async for c in db.customers.find(query, fields):
        due = payment_due(c, merge_steps(c.get("installation_steps")))
        if not due:
            continue
        customers.append({
            "id": str(c["_id"]),
            "name": c.get("CONSUMER_NAME") or "",
            "phone": c.get("CONSUMER_PHONE") or None,
            "dealer": c.get("DEALER_NAME") or None,
            "kw": c.get("SOLAR_CAPACITY"),
            **due,
        })
    customers.sort(key=lambda r: (-r["due"], r["name"].lower()))

    # Per dealer: amount + count per stage, and the dealer's mobile number.
    phones = {}
    async for d in db.catalog_items.find({"type": "dealer"}, {"value": 1, "phone": 1}):
        phones[d["value"]] = d.get("phone")
    dealers: dict = {}
    for r in customers:
        d = dealers.setdefault(r["dealer"], {
            "dealer": r["dealer"], "phone": phones.get(r["dealer"]) if r["dealer"] else None,
            "total": 0, "count": 0,
            "stages": {s: {"due": 0, "count": 0} for s in PAYMENT_STAGES},
        })
        d["total"] += r["due"]
        d["count"] += 1
        d["stages"][r["stage"]]["due"] += r["due"]
        d["stages"][r["stage"]]["count"] += 1
    dealer_rows = sorted(
        dealers.values(),
        key=lambda d: (d["dealer"] is None, -d["total"], (d["dealer"] or "").lower()),
    )

    stages = {s: {"due": 0, "count": 0} for s in PAYMENT_STAGES}
    for r in customers:
        stages[r["stage"]]["due"] += r["due"]
        stages[r["stage"]]["count"] += 1

    return {"success": True, "data": {
        "customers": customers,
        "dealers": dealer_rows,
        "stages": stages,
        "total_due": sum(r["due"] for r in customers),
    }}
