"""Payment receipt numbers and the "sent" mark. Run from backend/:

    python -m unittest discover -s tests
"""
import os
import sys
import unittest
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.models.installation import PaymentUpdate, ReceiptSent  # noqa: E402
from app.routers import installations  # noqa: E402
from app.services.receipts import fy_label  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


class _Coll:
    def __init__(self, coll):
        self.c = coll

    def find(self, q, projection=None):
        from test_new_customer_focus import _Cursor
        return _Cursor(self.c.find(q, projection))

    async def find_one(self, q, projection=None):
        return self.c.find_one(q, projection)

    async def update_one(self, q, u):
        return self.c.update_one(q, u)

    async def find_one_and_update(self, q, u, upsert=False, return_document=None, projection=None):
        return self.c.find_one_and_update(q, u, upsert=upsert, return_document=return_document,
                                          projection=projection)

    def aggregate(self, pipeline):
        docs = list(self.c.aggregate(pipeline))

        class Agg:
            async def to_list(self, length=None):
                return docs if length is None else docs[:length]
        return Agg()


class FyTest(unittest.TestCase):
    def test_financial_year(self):
        self.assertEqual(fy_label(date(2026, 4, 1)), "26-27")
        self.assertEqual(fy_label(date(2027, 3, 31)), "26-27")
        self.assertEqual(fy_label(date(2026, 3, 31)), "25-26")
        self.assertEqual(fy_label(date(2099, 12, 1)), "99-00")


@unittest.skipIf(mongomock is None, "pip install mongomock")
class ReceiptsTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "counters": _Coll(self.raw.counters),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        self.admin = make_user("admin")
        self.id = str(self.raw.customers.insert_one({"CONSUMER_NAME": "Amit", "SYSTEM_COST": 180000}).inserted_id)

    def save(self, *entries, confirm=True, user=None):
        body = PaymentUpdate(received_payments=[dict(e) for e in entries], confirm_removals=confirm)
        return run(installations.update_installation_payment(
            self.id, body, user=user or self.admin))["data"]["received_payments"]

    def test_removing_a_payment_needs_confirmation(self):
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"},
                         {"amount": 12000, "date": "2026-11-18", "mode": "cash"}, confirm=False)
        # Adding and editing need no confirmation.
        rows = self.save({**rows[0], "amount": 55000}, rows[1],
                         {"amount": 3000, "date": "2026-11-20", "mode": "cash"}, confirm=False)
        self.assertEqual(len(rows), 3)
        # Dropping one without it is refused, and nothing changes.
        with self.assertRaises(HTTPException) as ctx:
            self.save(rows[0], rows[2], confirm=False)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("1 saved payment", ctx.exception.detail)
        self.assertIn("12,000", ctx.exception.detail)
        self.assertEqual(len(self.stored()), 3)
        # Replacing an entry with a new one (no receipt number) is a removal too.
        with self.assertRaises(HTTPException):
            self.save(rows[0], rows[1], {"amount": 3000, "date": "2026-11-20", "mode": "cash"}, confirm=False)
        # Confirmed, it goes.
        left = self.save(rows[0], rows[2])
        self.assertEqual([r["receipt_no"] for r in left], [rows[0]["receipt_no"], rows[2]["receipt_no"]])

    def test_old_unnumbered_payments_count_too(self):
        self.raw.customers.update_one({}, {"$set": {"received_payments": [
            {"amount": 1000, "date": "2026-05-01"}, {"amount": 2000, "date": "2026-06-01"}]}})
        # Re-saving both (the form sends them without numbers) is not a removal.
        rows = self.save({"amount": 1000, "date": "2026-05-01"}, {"amount": 2500, "date": "2026-06-01"}, confirm=False)
        self.assertEqual(len(rows), 2)
        self.raw.customers.update_one({}, {"$set": {"received_payments": [
            {"amount": 1000, "date": "2026-05-01"}, {"amount": 2000, "date": "2026-06-01"}]}})
        with self.assertRaises(HTTPException):
            self.save({"amount": 1000, "date": "2026-05-01"}, confirm=False)

    def test_new_payments_need_a_date(self):
        with self.assertRaises(HTTPException) as ctx:
            self.save({"amount": 5000, "mode": "cash"})
        self.assertEqual(ctx.exception.status_code, 422)
        rows = self.save({"amount": 5000, "date": "2026-11-05", "mode": "cash"})
        # A saved payment can't lose its date.
        with self.assertRaises(HTTPException):
            self.save({**rows[0], "date": None})

    def test_old_dateless_payments_may_stay_dateless(self):
        self.raw.customers.update_one({}, {"$set": {"received_payments": [{"amount": 1000}]}})
        rows = self.save({"amount": 1000}, {"amount": 2000, "date": "2026-11-05", "mode": "cash"})
        self.assertEqual(len(rows), 2)
        # Once numbered, re-saving it without a date is still fine; adding another dateless one isn't.
        self.save(*rows)
        with self.assertRaises(HTTPException):
            self.save(*rows, {"amount": 300, "mode": "cash"})

    def stored(self):
        return self.raw.customers.find_one()["received_payments"]

    def test_each_payment_gets_the_next_number_and_keeps_it(self):
        first = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"})
        self.assertEqual(first[0]["receipt_no"], "RA/26-27/0001")
        # The form sends everything back, plus a new row.
        rows = self.save(first[0], {"amount": 12000, "date": "2026-11-18", "mode": "cash"})
        self.assertEqual([r["receipt_no"] for r in rows], ["RA/26-27/0001", "RA/26-27/0002"])
        # Correcting an amount keeps its number.
        rows = self.save({**rows[0], "amount": 55000}, rows[1])
        self.assertEqual([r["receipt_no"] for r in rows], ["RA/26-27/0001", "RA/26-27/0002"])

    def test_numbers_run_per_financial_year_and_are_never_reused(self):
        a = self.save({"amount": 1000, "date": "2026-03-20", "mode": "cash"})
        self.assertEqual(a[0]["receipt_no"], "RA/25-26/0001")
        self.save()  # payment deleted
        b = self.save({"amount": 1000, "date": "2026-03-21", "mode": "cash"})
        self.assertEqual(b[0]["receipt_no"], "RA/25-26/0002")
        c = self.save(b[0], {"amount": 2000, "date": "2026-04-02", "mode": "cash"})
        self.assertEqual(c[1]["receipt_no"], "RA/26-27/0001")

    def test_client_cannot_invent_or_duplicate_numbers(self):
        first = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"})
        rows = self.save(first[0], {**first[0], "amount": 100}, {"amount": 5, "date": "2026-11-06", "mode": "cash",
                                                                  "receipt_no": "RA/26-27/0999"})
        self.assertEqual([r["receipt_no"] for r in rows], ["RA/26-27/0001", "RA/26-27/0002", "RA/26-27/0003"])

    def test_sent_mark_is_kept_by_the_server(self):
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"})
        run(installations.mark_receipt_sent(self.id, ReceiptSent(receipt_no=rows[0]["receipt_no"])))
        sent = self.stored()[0]["receipt_sent_at"]
        self.assertTrue(sent)
        # A save (which sends no sent time) keeps it; a forged one is ignored.
        rows = self.save({**rows[0], "receipt_sent_at": None})
        self.assertEqual(rows[0]["receipt_sent_at"], sent)
        rows = self.save({"amount": 1, "date": "2026-11-05", "mode": "cash", "receipt_sent_at": "2020-01-01"}, rows[0])
        self.assertIsNone(rows[0]["receipt_sent_at"])
        with self.assertRaises(HTTPException) as e:
            run(installations.mark_receipt_sent(self.id, ReceiptSent(receipt_no="RA/26-27/0999")))
        self.assertEqual(e.exception.status_code, 404)

    def test_printed_mark_is_kept_by_the_server(self):
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"})
        res = run(installations.mark_receipt_printed(self.id, ReceiptSent(receipt_no=rows[0]["receipt_no"])))
        printed = self.stored()[0]["receipt_printed_at"]
        self.assertTrue(printed)
        self.assertIsNone(self.stored()[0]["receipt_sent_at"])  # printing is not sending
        self.assertEqual(res["data"]["received_payments"][0]["receipt_printed_at"], printed)
        rows = self.save({**rows[0], "receipt_printed_at": None})
        self.assertEqual(rows[0]["receipt_printed_at"], printed)
        rows = self.save({"amount": 1, "date": "2026-11-05", "mode": "cash", "receipt_printed_at": "2020-01-01"}, rows[0])
        self.assertIsNone(rows[0]["receipt_printed_at"])
        with self.assertRaises(HTTPException) as e:
            run(installations.mark_receipt_printed(self.id, ReceiptSent(receipt_no="RA/26-27/0999")))
        self.assertEqual(e.exception.status_code, 404)

    def test_old_payments_get_numbers_when_a_receipt_is_opened(self):
        self.raw.customers.update_one({}, {"$set": {"received_payments": [
            {"amount": 10000, "date": "2026-06-01", "mode": None},
            {"amount": 20000, "date": "2026-07-01", "mode": "cash"},
        ]}})
        data = run(installations.number_payment_receipts(self.id))["data"]
        self.assertEqual([r["receipt_no"] for r in data["received_payments"]], ["RA/26-27/0001", "RA/26-27/0002"])
        again = run(installations.number_payment_receipts(self.id))["data"]
        self.assertEqual(again["received_payments"], data["received_payments"])
        self.assertEqual(self.stored(), data["received_payments"])

    def test_receipt_details_only_for_payments_users(self):
        self.raw.customers.update_one({}, {"$set": {"CONSUMER_PHONE": "9000000001", "SOLAR_CAPACITY": 3.3}})
        admin = run(installations.get_installation(self.id, user=self.admin))["data"]
        self.assertEqual(admin["receipt_customer"]["CONSUMER_PHONE"], "9000000001")
        installer = run(installations.get_installation(self.id, user=make_user("installation")))["data"]
        self.assertEqual(installer["receipt_customer"]["CONSUMER_PHONE"], "9000000001")
        documents = run(installations.get_installation(self.id, user=make_user("documents")))["data"]
        self.assertEqual(documents["receipt_customer"]["CONSUMER_PHONE"], "9000000001")   # view only
        entry = make_user("data_entry")
        self.raw.customers.update_one({}, {"$set": {"created_by": str(entry["_id"])}})
        self.assertNotIn("receipt_customer", run(installations.get_installation(self.id, user=entry))["data"])

    def test_installation_staff_add_and_edit_but_cannot_remove(self):
        installer = make_user("installation")
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"}, user=installer)
        rows = self.save({**rows[0], "amount": 55000},
                         {"amount": 12000, "date": "2026-11-18", "mode": "cash"}, user=installer)
        self.assertEqual([r["amount"] for r in self.stored()], [55000, 12000])
        # Removing one — even confirmed — is refused and changes nothing.
        with self.assertRaises(HTTPException) as ctx:
            self.save(rows[0], user=installer)
        self.assertEqual(ctx.exception.status_code, 403)
        self.assertEqual(len(self.stored()), 2)
        # Swapping a saved entry for a new one is a removal too.
        with self.assertRaises(HTTPException):
            self.save(rows[0], {"amount": 12000, "date": "2026-11-18", "mode": "cash"}, user=installer)
        # An admin may remove it.
        self.assertEqual(len(self.save(rows[0], user=self.admin)), 1)
        # Installation staff see the Payment card's data and can mark receipts.
        data = run(installations.get_installation(self.id, user=installer))["data"]
        self.assertEqual(data["received_payment"], 55000)
        run(installations.mark_receipt_sent(self.id, ReceiptSent(receipt_no=rows[0]["receipt_no"]), user=installer))
        run(installations.mark_receipt_printed(self.id, ReceiptSent(receipt_no=rows[0]["receipt_no"]), user=installer))

    def test_payment_routes_need_payments_record(self):
        from app.core.permissions import P
        paths = {"/{customer_id}/payment", "/{customer_id}/receipts",
                 "/{customer_id}/receipts/sent", "/{customer_id}/receipts/printed"}
        for route in installations.router.routes:
            if route.path.removeprefix(installations.router.prefix) in paths:
                perms = route.dependant.dependencies[-1].call.__required_permissions__
                self.assertEqual(set(perms), {P.INSTALLATIONS_WRITE, P.PAYMENTS_RECORD}, route.path)


if __name__ == "__main__":
    unittest.main()
