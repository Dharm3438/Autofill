"""
Activity log: one small record per thing a person does in the app (signed in,
added a customer, ticked a step, entered a payment, made a quotation…).

It feeds the super admin's daily digest email (services/daily_digest.py) and
answers "who did what today". It is a log, not an audit trail: records are
best-effort (a failed write never fails the user's request) and expire after
ACTIVITY_KEEP_DAYS (TTL index on `at`, see core/database.py).

Record shape (collection `activity_log`):
    at           datetime (UTC) — when it happened
    day          "YYYY-MM-DD", India's day (what the digest groups by)
    action       one of ACTIONS
    user_id      str | None (None = the customer, e.g. signing)
    user_name    str | None
    customer_id  str | None
    customer_name str | None
    detail       small dict, depends on the action (never personal data
                 beyond a customer's name, never passwords or codes)
"""
from datetime import datetime, timezone

from ..core.database import get_db
from ..core.localtime import BUSINESS_TZ

ACTIVITY_KEEP_DAYS = 180

# action → wording used in the digest
ACTIONS = {
    "login": "Signed in",
    "account_created": "Created an account",
    "customer_created": "Added a customer",
    "customer_updated": "Edited a customer",
    "customer_deleted": "Deleted a customer",
    "steps_changed": "Updated installation steps",
    "serials_saved": "Saved inverter serials",
    "hold_changed": "Put on / took off hold",
    "payment_saved": "Entered payments",
    "documents_generated": "Generated documents",
    "file_uploaded": "Uploaded a file",
    "signing_link_sent": "Sent a signing link",
    "customer_signed": "Customer signed",
    "quotation_created": "Made a quotation",
    "quotation_updated": "Edited a quotation",
    "quotation_deleted": "Deleted a quotation",
    "user_access_changed": "Changed a user's access",
}


def user_label(user: dict | None) -> str | None:
    if not user:
        return None
    return user.get("name") or user.get("username") or user.get("email")


async def record(
    action: str,
    user: dict | None = None,
    *,
    customer: dict | None = None,
    customer_id: str | None = None,
    detail: dict | None = None,
    db=None,
) -> None:
    """Write one activity record. Never raises: logging must not break the
    request it describes."""
    try:
        now = datetime.now(timezone.utc)
        if customer is not None and customer_id is None and customer.get("_id") is not None:
            customer_id = str(customer["_id"])
        doc = {
            "at": now,
            "day": now.astimezone(BUSINESS_TZ).date().isoformat(),
            "action": action,
            "user_id": str(user["_id"]) if user and user.get("_id") is not None else None,
            "user_name": user_label(user),
            "customer_id": customer_id,
            "customer_name": (customer or {}).get("CONSUMER_NAME"),
            "detail": detail or {},
        }
        coll = getattr(db if db is not None else get_db(), "activity_log", None)
        if coll is None:  # unit tests' small database stand-ins have no such collection
            return
        await coll.insert_one(doc)
    except Exception as e:  # pragma: no cover - logged, never raised
        print(f"activity log write failed ({action}): {e}")


def step_changes(before: list, after: list) -> dict:
    """Which checklist steps were ticked / un-ticked between two step lists
    (as returned by merge_steps). Keys only; the digest adds the labels."""
    old = {s["key"]: s.get("status") for s in before or []}
    done, undone = [], []
    for s in after:
        was = old.get(s["key"])
        if s.get("status") == "done" and was != "done":
            done.append(s["key"])
        elif s.get("status") != "done" and was == "done":
            undone.append(s["key"])
    return {"done": done, "undone": undone}


def _payment_key(p: dict) -> tuple:
    return (p.get("amount"), p.get("date"), p.get("mode"), p.get("cheque_no"), p.get("cheque_bank"))


def payment_changes(before: list, after: list) -> dict:
    """New and removed received-payment entries between two saves (multiset
    difference, so two identical entries on one day still count twice)."""
    remaining = [_payment_key(p) for p in before or []]
    added = []
    for p in after or []:
        k = _payment_key(p)
        if k in remaining:
            remaining.remove(k)
        else:
            added.append(p)
    modes: dict[str, int] = {}
    for p in added:
        m = p.get("mode") or "unknown"
        modes[m] = modes.get(m, 0) + int(p.get("amount") or 0)
    return {
        "added_count": len(added),
        "added_amount": sum(int(p.get("amount") or 0) for p in added),
        "added_by_mode": modes,
        "removed_count": len(remaining),
        "removed_amount": sum(int(k[0] or 0) for k in remaining),
    }
