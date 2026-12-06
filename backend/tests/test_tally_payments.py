"""Payments brought in from Tally: kept through Payment card saves, no RA numbers,
negatives only for them, and the import script (scripts/import_tally_payments.py).
Run from backend/:

    python -m unittest discover -s tests
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.models.installation import PaymentUpdate  # noqa: E402
from app.routers import installations  # noqa: E402
from app.routers.payments import receipt_row  # noqa: E402
from app.services.formatting import fmt_inr  # noqa: E402
from app.services.receipts import attach_tally, removed_payments  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402

import import_tally_payments as itp  # noqa: E402


def tally_entry(ref, amount, date="2026-05-10", voucher="Receipt", no="12"):
    return {"amount": amount, "date": date, "mode": "cash", "cheque_no": None, "cheque_bank": None,
            "receipt_no": None, "receipt_sent_at": None, "receipt_printed_at": None,
            "source": "tally", "tally_ref": ref,
            "tally": {"voucher": voucher, "no": no, "ledger": "Amit P.Csn", "against": "Cash",
                      "narration": None, "batch": "b1", "imported_at": "2026-12-07T00:00:00+00:00"}}


def form_row(e):
    """What the Payment card sends back for a stored entry."""
    return {k: e.get(k) for k in ("amount", "date", "mode", "cheque_no", "cheque_bank", "receipt_no", "tally_ref")}


@unittest.skipIf(mongomock is None, "pip install mongomock")
class PaymentCardKeepsTallyTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "counters": _Coll(self.raw.counters),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        self.admin = make_user("admin")
        self.stored = [tally_entry("g-1", 50000), tally_entry("g-2", -1400, voucher="Payment", no="7")]
        self.id = str(self.raw.customers.insert_one(
            {"CONSUMER_NAME": "Amit", "SYSTEM_COST": 180000, "received_payments": self.stored}).inserted_id)

    def save(self, *entries, confirm=True, user=None):
        body = PaymentUpdate(received_payments=[dict(e) for e in entries], confirm_removals=confirm)
        return run(installations.update_installation_payment(
            self.id, body, user=user or self.admin))["data"]

    def test_tally_details_survive_a_save_and_get_no_receipt_number(self):
        data = self.save(*[form_row(e) for e in self.stored], {"amount": 20000, "date": "2026-11-05", "mode": "online"})
        rows = data["received_payments"]
        self.assertEqual([r.get("source") for r in rows], ["tally", "tally", None])
        self.assertEqual(rows[0]["tally"]["no"], "12")
        self.assertIsNone(rows[0]["receipt_no"])
        self.assertIsNone(rows[1]["receipt_no"])
        self.assertTrue(rows[2]["receipt_no"].startswith("RA/"))  # a typed payment still gets one
        self.assertEqual(data["received_payment"], 50000 - 1400 + 20000)

    def test_editing_a_tally_payment_keeps_it_from_tally(self):
        rows = self.save({**form_row(self.stored[0]), "amount": 51000, "mode": "online"},
                         form_row(self.stored[1]))["received_payments"]
        self.assertEqual(rows[0]["amount"], 51000)
        self.assertEqual(rows[0]["source"], "tally")
        self.assertEqual(rows[0]["tally"]["ledger"], "Amit P.Csn")

    def test_client_cannot_mark_a_payment_as_from_tally(self):
        rows = self.save(*[form_row(e) for e in self.stored],
                         {"amount": 9000, "date": "2026-11-05", "mode": "cash", "tally_ref": "made-up"},
                         )["received_payments"]
        self.assertIsNone(rows[2].get("source"))
        self.assertNotIn("tally_ref", rows[2])
        self.assertTrue(rows[2]["receipt_no"].startswith("RA/"))

    def test_one_tally_ref_cannot_be_claimed_twice(self):
        rows = self.save(*[form_row(e) for e in self.stored], form_row(self.stored[0]))["received_payments"]
        self.assertEqual([r.get("source") for r in rows], ["tally", "tally", None])

    def test_negative_only_for_tally_payments(self):
        with self.assertRaises(HTTPException) as ctx:
            self.save(*[form_row(e) for e in self.stored], {"amount": -500, "date": "2026-11-05", "mode": "cash"})
        self.assertEqual(ctx.exception.status_code, 422)
        # A Tally refund may stay negative (and be edited).
        rows = self.save(form_row(self.stored[0]), {**form_row(self.stored[1]), "amount": -1500})["received_payments"]
        self.assertEqual(rows[1]["amount"], -1500)

    def test_removing_a_tally_payment_needs_confirmation(self):
        with self.assertRaises(HTTPException) as ctx:
            self.save(form_row(self.stored[0]), confirm=False)
        self.assertEqual(ctx.exception.status_code, 409)
        rows = self.save(form_row(self.stored[0]))["received_payments"]
        self.assertEqual(len(rows), 1)

    def test_opening_a_receipt_does_not_number_tally_payments(self):
        run(installations.number_payment_receipts(self.id, None))
        stored = self.raw.customers.find_one({})["received_payments"]
        self.assertEqual([e["receipt_no"] for e in stored], [None, None])


class HelpersTest(unittest.TestCase):
    def test_attach_tally_copies_server_fields_only_for_known_refs(self):
        stored = [tally_entry("g-1", 100)]
        out = attach_tally(stored, [{"amount": 100, "tally_ref": "g-1", "source": "x", "tally": {"no": "fake"}},
                                    {"amount": 5, "tally_ref": "g-9", "source": "tally"}])
        self.assertEqual(out[0]["tally"]["no"], "12")
        self.assertEqual(out[0]["source"], "tally")
        self.assertNotIn("source", out[1])
        self.assertNotIn("tally_ref", out[1])

    def test_removed_payments_knows_tally_entries(self):
        stored = [tally_entry("g-1", 100), tally_entry("g-2", 200)]
        self.assertEqual(removed_payments(stored, [form_row(stored[1])]), [stored[0]])
        self.assertEqual(removed_payments(stored, [form_row(stored[0]), form_row(stored[1])]), [])

    def test_receipt_window_counts_refunds_and_skips_tally_in_unsent(self):
        row = receipt_row({"_id": "x", "SYSTEM_COST": 100000, "received_payments": [
            tally_entry("g-1", 60000), tally_entry("g-2", -5000),
            {"amount": 10000, "date": "2026-11-01", "receipt_no": "RA/26-27/0001"}]})
        self.assertEqual(row["received"], 65000)
        self.assertEqual(row["balance"], 35000)
        self.assertEqual(row["unsent"], 1)

    def test_negative_rupees(self):
        self.assertEqual(fmt_inr(-78000), "-78,000")
        self.assertEqual(fmt_inr(-1400), "-1,400")
        self.assertEqual(fmt_inr(150000), "1,50,000")


def plan_item(cid, expect=(), add=(), redate=()):
    return {"customer_id": str(cid), "name": "Amit", "group": "test",
            "expect": list(expect), "add": list(add), "redate": list(redate)}


def add_row(ref, amount, date="2026-05-10"):
    return {"amount": amount, "date": date, "mode": "cash", "tally_ref": ref,
            "tally": {"voucher": "Receipt", "no": "1", "ledger": "Amit P.Csn", "against": "Cash"}}


@unittest.skipIf(mongomock is None, "pip install mongomock")
class ImportScriptTest(unittest.TestCase):
    def setUp(self):
        self.db = mongomock.MongoClient().db
        self.user = {"_id": "u1", "name": "Office", "roles": ["admin"]}
        self.typed = {"amount": 78000, "date": "2026-12-04", "mode": "cash", "receipt_no": "RA/26-27/0005"}
        self.cid = self.db.customers.insert_one({"CONSUMER_NAME": "Amit", "received_payments": [self.typed]}).inserted_id
        self.empty = self.db.customers.insert_one({"CONSUMER_NAME": "Bina"}).inserted_id

    def plan(self):
        return {"customers": [
            plan_item(self.empty, add=[add_row("g-1", 50000), add_row("g-2", -1400, "2026-06-01")]),
            plan_item(self.cid, expect=[self.typed], add=[add_row("g-3", 30000)],
                      redate=[{"receipt_no": "RA/26-27/0005", "amount": 78000, "from": "2026-12-04", "to": "2026-11-11"}]),
        ]}

    def test_plan_checks(self):
        self.assertEqual(itp.check_plan(self.plan()), [])
        bad = self.plan()
        bad["customers"][0]["add"][1]["tally_ref"] = "g-1"
        bad["customers"][0]["add"][0]["amount"] = 10.5
        problems = itp.check_plan(bad)
        self.assertTrue(any("tally_ref" in p for p in problems))
        self.assertTrue(any("whole number" in p for p in problems))

    def test_dry_run_writes_nothing(self):
        results = itp.apply(self.db, self.plan(), self.user, "b1", dry_run=True)
        self.assertEqual([r["status"] for r in results], ["would import", "would import"])
        self.assertIsNone(self.db.customers.find_one({"_id": self.empty}).get("received_payments"))
        self.assertEqual(self.db.activity_log.count_documents({}), 0)

    def test_import_adds_redates_logs_and_is_not_repeated(self):
        results = itp.apply(self.db, self.plan(), self.user, "b1", dry_run=False)
        self.assertEqual([r["status"] for r in results], ["imported", "imported"])
        bina = self.db.customers.find_one({"_id": self.empty})["received_payments"]
        self.assertEqual([(e["amount"], e["source"], e["tally"]["batch"]) for e in bina],
                         [(50000, "tally", "b1"), (-1400, "tally", "b1")])
        self.assertIsNone(bina[0]["receipt_no"])
        amit = self.db.customers.find_one({"_id": self.cid})["received_payments"]
        self.assertEqual(amit[0]["date"], "2026-11-11")       # app payment now on Tally's date
        self.assertEqual(amit[0]["receipt_no"], "RA/26-27/0005")
        self.assertEqual(amit[1]["tally_ref"], "g-3")
        logs = list(self.db.activity_log.find({}))
        self.assertEqual({l["action"] for l in logs}, {"payments_imported"})
        self.assertEqual(len(logs), 2)
        # Running the same plan again changes nothing: the payments no longer match it.
        again = itp.apply(self.db, self.plan(), self.user, "b1", dry_run=False)
        self.assertEqual({r["status"] for r in again}, {"skipped"})

    def test_customer_changed_since_the_plan_is_skipped(self):
        self.db.customers.update_one({"_id": self.cid}, {"$push": {"received_payments": {
            "amount": 5000, "date": "2026-12-05", "mode": "cash", "receipt_no": "RA/26-27/0006"}}})
        results = itp.apply(self.db, self.plan(), self.user, "b1", dry_run=False)
        self.assertEqual(results[1]["status"], "skipped")
        self.assertIn("changed since the plan", results[1]["reason"])
        self.assertEqual(len(self.db.customers.find_one({"_id": self.cid})["received_payments"]), 2)

    def test_future_tally_date_is_refused(self):
        plan = {"customers": [plan_item(self.empty, add=[add_row("g-1", 500, "2099-01-01")])]}
        results = itp.apply(self.db, plan, self.user, "b1", dry_run=False)
        self.assertEqual(results[0]["status"], "skipped")

    def test_undo_takes_the_batch_back_out(self):
        results = itp.apply(self.db, self.plan(), self.user, "b1", dry_run=False)
        # Someone types a payment for Bina afterwards: undo keeps it.
        self.db.customers.update_one({"_id": self.empty}, {"$push": {"received_payments": {
            "amount": 7000, "date": "2026-12-06", "mode": "cash", "receipt_no": "RA/26-27/0009"}}})
        out = itp.undo(self.db, {"batch": "b1", "results": results}, self.user)
        self.assertEqual([r["status"] for r in out], ["undone", "undone"])
        bina = self.db.customers.find_one({"_id": self.empty})["received_payments"]
        self.assertEqual([e["amount"] for e in bina], [7000])
        amit = self.db.customers.find_one({"_id": self.cid})["received_payments"]
        self.assertEqual(amit, [self.typed])
        self.assertEqual(self.db.activity_log.count_documents({"action": "payments_import_undone"}), 2)


if __name__ == "__main__":
    unittest.main()
