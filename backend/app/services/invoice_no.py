"""Automatic tax-invoice numbers: INV/<financial year>/<n>, starting at 5000
each financial year (INV/26-27/5000, 5001, …), from a counter in the
`counters` collection (`invoice:<fy>`), like receipt numbers. A number is given
when an invoice is first saved and never changes; one given to an invoice that
then failed to save is skipped, never reused.
"""
from datetime import date

from pymongo import ReturnDocument

from .receipts import fy_label

INVOICE_PREFIX = "INV"
FIRST_NUMBER = 5000


def _format(day: date, n: int) -> str:
    return f"{INVOICE_PREFIX}/{fy_label(day)}/{n}"


async def peek_invoice_no(db, day: date) -> str:
    """The number the next invoice would get (shown on the draft; nothing is used up)."""
    doc = await db.counters.find_one({"_id": f"invoice:{fy_label(day)}"}, {"seq": 1})
    return _format(day, FIRST_NUMBER + int((doc or {}).get("seq") or 0))


async def next_invoice_no(db, day: date) -> str:
    """Use up and return the next number for the financial year of `day`."""
    doc = await db.counters.find_one_and_update(
        {"_id": f"invoice:{fy_label(day)}"}, {"$inc": {"seq": 1}},
        upsert=True, return_document=ReturnDocument.AFTER,
    )
    return _format(day, FIRST_NUMBER + int(doc["seq"]) - 1)
