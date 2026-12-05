"""Payment receipt numbers (RA/26-27/0001) and the "sent" / "printed" marks.

Every received-payment entry gets a permanent receipt number the first time it
is saved (or, for entries saved before receipts existed, the first time its
receipt is opened). Numbers run per financial year (1 April - 31 March) of the
payment date, from a counter in the `counters` collection, so they never repeat
— a deleted payment's number is simply skipped.

The payment form sends the whole list back on every save, so the server is
what keeps numbers attached to the right entries: a number is kept only if
this customer's stored entries already had it (once), and `receipt_sent_at` /
`receipt_printed_at` are always copied from the stored entry with that number.
"""
from datetime import date, datetime, timezone

from pymongo import ReturnDocument

from ..core.localtime import local_today
from ..models.installation import check_work_day

RECEIPT_PREFIX = "RA"  # Rajlaxmi Agency

# Server-owned marks on a payment entry: when its receipt was sent on WhatsApp
# and when it was (last) printed. Never taken from the client.
MARKS = ("receipt_sent_at", "receipt_printed_at")


def fy_label(day: date) -> str:
    """Financial year of a day: 2026-12-01 -> "26-27", 2027-02-10 -> "26-27"."""
    start = day.year if day.month >= 4 else day.year - 1
    return f"{start % 100:02d}-{(start + 1) % 100:02d}"


def _day(iso) -> date:
    try:
        return date.fromisoformat(iso) if iso else local_today()
    except ValueError:
        return local_today()


async def next_receipt_no(db, day: date) -> str:
    fy = fy_label(day)
    doc = await db.counters.find_one_and_update(
        {"_id": f"receipt:{fy}"},
        {"$inc": {"seq": 1}},
        upsert=True,
        return_document=ReturnDocument.AFTER,
    )
    return f"{RECEIPT_PREFIX}/{fy}/{doc['seq']:04d}"


def removed_payments(stored: list, entries: list) -> list:
    """Stored payments a save would drop. A stored entry stays when a submitted
    entry carries its receipt number (edits keep the number); entries saved
    before receipt numbers are matched by count against the submitted entries
    that carry no stored number."""
    stored = stored or []
    known = {e.get("receipt_no") for e in stored if e.get("receipt_no")}
    kept = {e.get("receipt_no") for e in entries or [] if e.get("receipt_no") in known}
    removed = [e for e in stored if e.get("receipt_no") and e.get("receipt_no") not in kept]
    unnumbered = [e for e in stored if not e.get("receipt_no")]
    fresh = sum(1 for e in entries or [] if e.get("receipt_no") not in known)
    if len(unnumbered) > fresh:
        removed += unnumbered[fresh:]
    return removed


def missing_dates(stored: list, entries: list) -> bool:
    """Whether a save leaves a payment without a date that must have one: every
    new payment needs its date, and a saved one can't lose the date it had.
    Only payments saved long ago without a date may stay dateless (those without
    a receipt number are matched by count, as in removed_payments)."""
    stored = stored or []
    known = {e.get("receipt_no"): e for e in stored if e.get("receipt_no")}
    fresh_dateless = 0
    for e in entries or []:
        if e.get("date"):
            continue
        old = known.get(e.get("receipt_no"))
        if old is None:
            fresh_dateless += 1
        elif old.get("date"):
            return True
    legacy_dateless = sum(1 for e in stored if not e.get("receipt_no") and not e.get("date"))
    return fresh_dateless > legacy_dateless


def bad_payment_date(stored: list, entries: list) -> str | None:
    """The reason a save's payment date is refused (in the future or before
    EARLIEST_WORK_DAY), else None. A date a saved entry already had is kept
    as it is (matched by receipt number; entries saved before receipt numbers
    by any such entry's date), so old records can still be re-saved."""
    by_no = {e.get("receipt_no"): e.get("date") for e in stored or [] if e.get("receipt_no")}
    unnumbered = {e.get("date") for e in stored or [] if not e.get("receipt_no")}
    for i, e in enumerate(entries or [], start=1):
        no = e.get("receipt_no")
        current = by_no.get(no) if no in by_no else (e.get("date") if e.get("date") in unnumbered else None)
        try:
            check_work_day(e.get("date"), current, f"Payment {i}: the date")
        except ValueError as err:
            return str(err)
    return None


async def number_receipts(db, stored: list, entries: list) -> list:
    """`entries` (as about to be stored) with receipt numbers kept / given.

    `stored` is the customer's current list. A number the client sends back is
    kept only if a stored entry has it and no earlier entry in this save has
    claimed it; every other entry gets a fresh number.
    """
    known = {e.get("receipt_no"): e for e in stored or [] if e.get("receipt_no")}
    used = set()
    out = []
    for e in entries:
        e = dict(e)
        no = e.get("receipt_no")
        if no in known and no not in used:
            for m in MARKS:
                e[m] = known[no].get(m)
        else:
            no = await next_receipt_no(db, _day(e.get("date")))
            for m in MARKS:
                e[m] = None
        e["receipt_no"] = no
        used.add(no)
        out.append(e)
    return out


# What the payment form edits (the marks are server-owned and never compared).
FORM_FIELDS = ("amount", "date", "mode", "cheque_no", "cheque_bank", "receipt_no")


def _form_view(entries) -> list:
    return [tuple(str(e.get(f) if e.get(f) is not None else "") for f in FORM_FIELDS)
            for e in entries or [] if isinstance(e, dict)]


def payments_changed(stored: list, base: list | None) -> bool:
    """Whether the stored payments differ from the ones the form was showing
    (`base`) — someone else saved meanwhile. No base (an old cached page) =
    no check. Receipt sent / printed marks don't count."""
    return base is not None and _form_view(stored) != _form_view(base)


def mark_sent(entries: list, receipt_no: str, field: str = "receipt_sent_at") -> list | None:
    """The list with that receipt's mark (`field`, one of MARKS) set to now;
    None if no entry has that number."""
    assert field in MARKS
    now = datetime.now(timezone.utc).isoformat()
    found = False
    out = []
    for e in entries or []:
        if e.get("receipt_no") == receipt_no:
            e = {**e, field: now}
            found = True
        out.append(e)
    return out if found else None
