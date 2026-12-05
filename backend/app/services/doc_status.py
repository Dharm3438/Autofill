"""Document generation status, claimed atomically.

`doc_status: "generating"` is set by the request that starts a generation, in
the same database step that checks no other one is running, so a double click
or two people can't start two at once. `doc_started_at` says when: Render's
free plan can stop the server mid-generation (sleep, deploy), which used to
leave "generating" forever. One older than GENERATION_STALE_MINUTES counts as
failed, so it can be started again and the signing page stops waiting.
"""
from datetime import datetime, timedelta, timezone

GENERATION_STALE_MINUTES = 10


def _stale_before() -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=GENERATION_STALE_MINUTES)).isoformat()


def generation_running(customer: dict) -> bool:
    """"generating", started within the last GENERATION_STALE_MINUTES."""
    if customer.get("doc_status") != "generating":
        return False
    started = customer.get("doc_started_at")
    return bool(started) and started >= _stale_before()


def effective_doc_status(customer: dict) -> str:
    """doc_status as the pages should see it: a stuck generation is "failed"."""
    status = customer.get("doc_status") or "none"
    if status == "generating" and not generation_running(customer):
        return "failed"
    return status


def generating_set() -> dict:
    """The $set that marks a generation as started now."""
    return {"doc_status": "generating", "doc_started_at": datetime.now(timezone.utc).isoformat()}


async def claim_generation(db, oid) -> bool:
    """Mark the customer's documents as generating unless a generation is
    already running. True = this caller started it and must run it."""
    res = await db.customers.update_one(
        {"_id": oid, "$or": [
            {"doc_status": {"$ne": "generating"}},
            {"doc_started_at": {"$exists": False}},
            {"doc_started_at": None},
            {"doc_started_at": {"$lt": _stale_before()}},
        ]},
        {"$set": generating_set()},
    )
    return res.matched_count == 1
