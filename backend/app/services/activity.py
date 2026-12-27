"""
Activity log: one small record per thing a person does in the app (signed in,
added a customer, ticked a step, entered a payment, made a quotation…).

It feeds the super admin's daily digest email (services/daily_digest.py) and
is the app's history: who did what, when, and for edits the old and new
values. Records are kept for good (no expiry) and never changed or deleted by
the app. Writing one is best-effort: a failed write never fails the user's
request.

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

# action → wording used in the digest
ACTIONS = {
    "login": "Signed in",
    "account_created": "Created an account",
    "customer_created": "Added a customer",
    "customer_updated": "Edited a customer",
    "customer_deleted": "Deleted a customer",
    "steps_changed": "Updated installation steps",
    "serials_saved": "Saved inverter serials",
    "panel_serials_saved": "Saved panel serial numbers",
    "hold_changed": "Put on / took off hold",
    "payment_saved": "Entered payments",
    "payments_imported": "Imported payments from Tally",
    "payments_import_undone": "Undid a Tally payment import",
    "subsidy_check_uploaded": "Uploaded the portal MIS (portal status + subsidies)",
    "subsidy_check_marked": "Ticked subsidies received from the portal MIS",
    "subsidy_not_yet": "Checked a subsidy on the portal: not yet",
    "portal_status_applied": "Approved portal status changes",
    "documents_generated": "Generated documents",
    "agreement_made": "Made an agreement",
    "release_order_photo": "Added a meter photo for the release order",
    "release_order_sent": "Sent a release order",
    "agreement_signature_saved": "Added a signature for the agreement",
    "agreement_signature_removed": "Removed the agreement signature",
    "aadhaar_photo_saved": "Added an Aadhaar photo",
    "office_signature_agreed": "Confirmed the customer agreed to the signature on all documents",
    "office_documents_built": "Built the signed documents",
    "file_uploaded": "Uploaded a file",
    "signing_link_sent": "Sent a signing link",
    "customer_signed": "Customer signed",
    "signing_incomplete": "Signed documents not made",
    "quotation_created": "Made a quotation",
    "quotation_updated": "Edited a quotation",
    "quotation_deleted": "Deleted a quotation",
    "user_access_changed": "Changed a user's access",
    "receipt_sent": "Sent a payment receipt",
    "receipt_printed": "Printed a payment receipt",
    "worker_payment_added": "Entered a worker payment",
    "worker_payment_updated": "Edited a worker payment",
    "worker_payment_deleted": "Deleted a worker payment",
    "worker_rates_changed": "Changed the worker rates",
    "worker_opening_changed": "Changed a worker's opening balance",
    "gattu_changed": "Changed a site's gattu count",
    "invoice_saved": "Saved a tax invoice",
    "invoice_sent": "Sent a tax invoice",
    "invoice_printed": "Printed a tax invoice",
    "dealer_update_sent": "Sent a dealer their WhatsApp update",
    "dealer_updates_sent": "Sent the dealers' daily WhatsApp update",
    "dealer_update_settings": "Changed the dealer WhatsApp update settings",
    "file_deleted": "Removed an uploaded file",
    "stock_set": "Set inventory stock",
    "catalog_added": "Added a dropdown option",
    "catalog_changed": "Changed a dropdown option",
    "catalog_renamed": "Renamed a dropdown option",
    "catalog_deleted": "Deleted a dropdown option",
    "plan_added": "Planned a job",
    "plan_removed": "Removed a planned job",
    "plan_missed": "Marked a job not done",
    "worker_assigned": "Assigned a worker",
    "site_link_sent": "Sent a worker their site link",
    "site_link_cancelled": "Cancelled a site link",
    "site_part_sent": "Sent site work from the site link",
    "site_serials_edited": "Corrected site serial numbers",
    "site_photo_used": "Used the site installation photo",
    "site_owner_cleared": "Let a site part be sent again",
    "site_look_done": "Looked at the site photo and serials",
    "site_photo_rotated": "Turned a site photo",
    "site_reset": "Reset site work",
    "inverter_link_sent": "Sent a customer the inverter photo link",
    "inverter_links_sent": "Sent inverter photo links on WhatsApp",
    "inverter_photo_received": "Customer sent the inverter photo",
    "inverter_photo_added": "Added an inverter photo",
    "inverter_photo_checked": "Checked an inverter photo",
    "inverter_photo_uploaded": "Marked inverter photos uploaded on the portal",
    "password_changed": "Changed their password",
    "password_reset": "Reset their password",
    "name_changed": "Changed their name",
    "username_changed": "Changed their username",
    "email_changed": "Changed their email",
    "logout_all": "Signed out everywhere",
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
    if not isinstance(user, dict):  # e.g. tests calling a route without a user
        user = None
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


def _plain(v):
    """A value as stored in the log (dates and other objects as text)."""
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    if isinstance(v, (list, tuple)):
        return [_plain(x) for x in v]
    if isinstance(v, dict):
        return {str(k): _plain(x) for k, x in v.items()}
    return str(v)


def field_changes(before: dict, after: dict, skip=()) -> dict:
    """{field: {"from": old, "to": new}} for every field in `after` whose value
    differs from `before` — the edit history of one save."""
    return {
        k: {"from": _plain(before.get(k)), "to": _plain(v)}
        for k, v in after.items()
        if k not in skip and before.get(k) != v
    }


_STEP_FIELDS = ("status", "completed_date", "performed_by")


def step_changes(before: list, after: list) -> dict:
    """What changed in the checklist between two step lists (as returned by
    merge_steps): keys ticked (`done`), un-ticked (`undone`), and for every
    changed step its old and new status / date / done by (`steps`)."""
    old = {s["key"]: s for s in before or []}
    done, undone, steps = [], [], {}
    for s in after:
        was = old.get(s["key"], {})
        if s.get("status") == "done" and was.get("status") != "done":
            done.append(s["key"])
        elif s.get("status") != "done" and was.get("status") == "done":
            undone.append(s["key"])
        if any(was.get(f) != s.get(f) for f in _STEP_FIELDS):
            steps[s["key"]] = {"from": {f: _plain(was.get(f)) for f in _STEP_FIELDS},
                               "to": {f: _plain(s.get(f)) for f in _STEP_FIELDS}}
    return {"done": done, "undone": undone, "steps": steps}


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
    removed = []
    for p in before or []:
        k = _payment_key(p)
        if k in remaining:
            remaining.remove(k)
            removed.append(p)
    return {
        "added": [_plain(p) for p in added],
        "removed": [_plain(p) for p in removed],
        "added_count": len(added),
        "added_amount": sum(int(p.get("amount") or 0) for p in added),
        "added_by_mode": modes,
        "removed_count": len(removed),
        "removed_amount": sum(int(p.get("amount") or 0) for p in removed),
    }
