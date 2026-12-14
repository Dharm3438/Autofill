"""Two people saving the same customer at once: nobody's change is silently lost.

Run: python -m unittest tests.test_concurrent_saves (needs mongomock).
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.core.errors import Conflict  # noqa: E402
from app.models.installation import InstallationStepUpdate, PaymentUpdate, ReceiptSent  # noqa: E402
from app.routers import installations  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402


class _Racy(_Coll):
    """A customers collection where someone else's write lands just before
    our next update (once per queued write)."""

    def __init__(self, coll):
        super().__init__(coll)
        self.sneak = []   # (filter, update) to apply right before our update

    async def update_one(self, q, u):
        while self.sneak:
            self.c.update_one(*self.sneak.pop(0))
        return self.c.update_one(q, u)


@unittest.skipIf(mongomock is None, "pip install mongomock")
class _Base(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.customers = _Racy(self.raw.customers)
        database.db = type("DB", (), {
            "customers": self.customers,
            "counters": _Coll(self.raw.counters),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        self.admin = make_user("admin")
        self.oid = self.raw.customers.insert_one({"CONSUMER_NAME": "Amit", "SYSTEM_COST": 180000}).inserted_id
        self.id = str(self.oid)

    def stored(self, field):
        return self.raw.customers.find_one({"_id": self.oid}).get(field)


class StepsTest(_Base):
    def tick(self, key):
        return run(installations.update_installation_step(
            self.id, key, InstallationStepUpdate(status="done"), user=self.admin))

    def done(self):
        return {s["key"] for s in self.stored("installation_steps") or [] if s["status"] == "done"}

    def test_two_ticks_at_once_both_stay(self):
        self.tick("structure")
        # Someone else ticks Colour between our read and our write.
        steps = self.stored("installation_steps")
        theirs = [{**s, "status": "done", "completed_date": "2026-12-01"} if s["key"] == "painting" else s
                  for s in steps]
        self.customers.sneak.append(({"_id": self.oid}, {"$set": {"installation_steps": theirs}}))
        self.tick("cement_grouting")
        self.assertEqual(self.done(), {"structure", "painting", "cement_grouting"})

    def test_first_save_of_a_checklist_is_guarded_too(self):
        self.customers.sneak.append(({"_id": self.oid}, {"$set": {"installation_steps": [
            {"key": "structure", "status": "done", "completed_date": "2026-12-01", "performed_by": None}]}}))
        self.tick("painting")
        self.assertEqual(self.done(), {"structure", "painting"})


class PaymentsTest(_Base):
    def save(self, *entries, base=None, user=None):
        body = PaymentUpdate(received_payments=[dict(e) for e in entries], confirm_removals=True,
                             base_payments=base)
        return run(installations.update_installation_payment(
            self.id, body, user=user or self.admin))["data"]["received_payments"]

    def test_stale_form_is_refused_with_the_saved_list(self):
        mine = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"}, base=[])
        # Another person adds a payment from their open card.
        self.save(*mine, {"amount": 20000, "date": "2026-11-20", "mode": "cash"}, base=mine,
                  user=make_user("installation"))
        # My card still shows only the first payment; my save must not drop theirs.
        with self.assertRaises(Conflict) as ctx:
            self.save(*mine, {"amount": 5000, "date": "2026-11-21", "mode": "cash"}, base=mine)
        body = ctx.exception.extra
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(body["conflict"], "payments")
        self.assertEqual([p["amount"] for p in body["received_payments"]], [50000, 20000])
        self.assertIn("Someone else saved payments", ctx.exception.detail)
        self.assertEqual(len(self.stored("received_payments")), 2)

    def test_up_to_date_form_saves(self):
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"}, base=[])
        rows = self.save(*rows, {"amount": 100, "date": "2026-11-06", "mode": "cash"}, base=rows)
        self.assertEqual(len(rows), 2)
        self.assertEqual(self.stored("payments_saved")["by"], str(self.admin["_id"]))

    def test_old_page_without_base_still_saves(self):
        self.assertEqual(len(self.save({"amount": 1, "date": "2026-11-05", "mode": "cash"})), 1)

    def test_receipt_marks_never_cause_a_conflict(self):
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"}, base=[])
        run(installations.mark_receipt_sent(self.id, ReceiptSent(receipt_no=rows[0]["receipt_no"]),
                                            user=self.admin))
        # The form's base has no sent time; still the same payments.
        rows2 = self.save(*rows, {"amount": 100, "date": "2026-11-06", "mode": "cash"}, base=rows)
        self.assertEqual(len(rows2), 2)
        self.assertTrue(self.stored("received_payments")[0]["receipt_sent_at"])

    def test_save_landing_in_between_is_not_overwritten(self):
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"}, base=[])
        theirs = rows + [{"amount": 7000, "date": "2026-11-07", "mode": "cash", "receipt_no": "X/1"}]
        self.customers.sneak.append(({"_id": self.oid}, {"$set": {"received_payments": theirs}}))
        with self.assertRaises(Conflict):
            self.save(*rows, {"amount": 100, "date": "2026-11-06", "mode": "cash"}, base=rows)
        self.assertEqual([p["amount"] for p in self.stored("received_payments")], [50000, 7000])

    def test_a_receipt_mark_landing_in_between_just_retries(self):
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"}, base=[])
        self.customers.sneak.append(({"_id": self.oid, "received_payments.receipt_no": rows[0]["receipt_no"]},
                                     {"$set": {"received_payments.$.receipt_sent_at": "2026-12-06T10:00:00+00:00"}}))
        saved = self.save(*rows, {"amount": 100, "date": "2026-11-06", "mode": "cash"}, base=rows)
        self.assertEqual(len(saved), 2)
        self.assertEqual(self.stored("received_payments")[0]["receipt_sent_at"], "2026-12-06T10:00:00+00:00")

    def test_old_page_is_protected_after_its_first_read(self):
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"}, base=[])
        theirs = rows + [{"amount": 7000, "date": "2026-11-07", "mode": "cash", "receipt_no": "X/1"}]
        self.customers.sneak.append(({"_id": self.oid}, {"$set": {"received_payments": theirs}}))
        with self.assertRaises(Conflict):
            self.save(*rows, {"amount": 100, "date": "2026-11-06", "mode": "cash"})   # no base
        self.assertEqual(len(self.stored("received_payments")), 2)

    def test_marking_sent_keeps_a_payment_saved_meanwhile(self):
        rows = self.save({"amount": 50000, "date": "2026-11-05", "mode": "online"}, base=[])
        # Another payment is added right after the receipt window read the list.
        self.save(*rows, {"amount": 9000, "date": "2026-11-08", "mode": "cash"}, base=rows)
        run(installations.mark_receipt_printed(self.id, ReceiptSent(receipt_no=rows[0]["receipt_no"]),
                                               user=self.admin))
        stored = self.stored("received_payments")
        self.assertEqual([p["amount"] for p in stored], [50000, 9000])
        self.assertTrue(stored[0]["receipt_printed_at"])

    def test_unknown_receipt_is_404(self):
        with self.assertRaises(HTTPException) as ctx:
            run(installations.mark_receipt_sent(self.id, ReceiptSent(receipt_no="nope"), user=self.admin))
        self.assertEqual(ctx.exception.status_code, 404)


class CustomerFormTest(unittest.TestCase):
    """The edit form sends only what it changed, with `base` = what it showed."""

    def setUp(self):
        from test_permissions import _body, seeded_db
        from app.routers import customers
        self.customers = customers
        self.db = seeded_db()
        database.db = self.db
        self.admin = make_user("admin")
        self.other = make_user("documents")
        self.c = run(customers.create_customer(_body("Amit", "A1"), user=self.admin))["data"]

    def edit(self, user=None, force=False, **changes):
        from app.models.customer import CustomerUpdate
        base = {f: self.c.get(f) for f in changes}
        body = CustomerUpdate(**changes, base=base, force=force)
        return run(self.customers.update_customer(self.c["id"], body, user=user or self.admin))["data"]

    def stored(self):
        return self.db.customers.docs[0]

    def test_different_fields_edited_at_once_both_stay(self):
        self.edit(user=self.other, CONSUMER_ADDRESS="New road, Pachora")
        # My form was opened before that edit; I change only the name.
        self.edit(CONSUMER_NAME="Amit Patil")
        self.assertEqual((self.stored()["CONSUMER_NAME"], self.stored()["CONSUMER_ADDRESS"]),
                         ("Amit Patil", "New road, Pachora"))

    def test_same_field_is_a_conflict_naming_who(self):
        self.edit(user=self.other, CONSUMER_ADDRESS="Their address")
        with self.assertRaises(Conflict) as ctx:
            self.edit(CONSUMER_ADDRESS="My address")
        body = ctx.exception.extra
        self.assertEqual(body["conflict"], "customer")
        self.assertEqual([(c["field"], c["theirs"], c["yours"]) for c in body["changes"]],
                         [("CONSUMER_ADDRESS", "Their address", "My address")])
        self.assertEqual(body["customer"]["CONSUMER_ADDRESS"], "Their address")
        self.assertIn("Address", ctx.exception.detail)
        self.assertIn(self.other.get("name") or self.other.get("username") or self.other["email"],
                      ctx.exception.detail)
        self.assertEqual(self.stored()["CONSUMER_ADDRESS"], "Their address")

    def test_use_mine_overwrites(self):
        self.edit(user=self.other, CONSUMER_ADDRESS="Their address")
        self.edit(force=True, CONSUMER_ADDRESS="My address")
        self.assertEqual(self.stored()["CONSUMER_ADDRESS"], "My address")

    def test_same_new_value_is_no_conflict(self):
        self.edit(user=self.other, CONSUMER_ADDRESS="Same")
        self.edit(CONSUMER_ADDRESS="Same")

    def test_numbers_compare_as_numbers(self):
        # The form's base for a kW value may be 3 where 3.0 is stored.
        self.edit(SOLAR_CAPACITY=3.0)
        self.c["SOLAR_CAPACITY"] = 3
        self.edit(SOLAR_CAPACITY=4)
        self.assertEqual(self.stored()["SOLAR_CAPACITY"], 4.0)

    def test_inspection_default_is_no_conflict(self):
        """An old customer saved before the field: the form shows its default
        (done) as base; unticking it is not someone else's change."""
        self.assertIs(self.c["INSPECTION_DONE"], False)   # a new customer starts pending
        self.db.customers.docs[0].pop("INSPECTION_DONE", None)
        self.db.customers.docs[0]["customer_category"] = "old"
        self.c["INSPECTION_DONE"] = True                  # what the answer showed
        out = self.edit(INSPECTION_DONE=False)
        self.assertIs(out["INSPECTION_DONE"], False)
        self.assertIs(self.stored()["INSPECTION_DONE"], False)

    def test_derived_total_uses_both_edits(self):
        """A changes the watt while B changes the panel count: the total uses both."""
        real = self.db.customers.update_one
        sneaked = []

        async def racy(flt, update):
            if not sneaked:
                sneaked.append(1)
                self.stored()["NO_OF_PANEL"] = 10   # B's save lands in between
            return await real(flt, update)
        self.db.customers.update_one = racy
        self.edit(PANEL_WATT=self.c["PANEL_WATT"])  # no-op value keeps it valid
        self.db.customers.update_one = real
        st = self.stored()
        self.assertEqual(st["TOTAL_PANEL_CAPACITY"], st["PANEL_WATT"] * 10)

    def test_without_base_nothing_is_compared(self):
        from app.models.customer import CustomerUpdate
        self.edit(user=self.other, CONSUMER_ADDRESS="Their address")
        run(self.customers.update_customer(self.c["id"], CustomerUpdate(CONSUMER_ADDRESS="Mine"),
                                           user=self.admin))
        self.assertEqual(self.stored()["CONSUMER_ADDRESS"], "Mine")


@unittest.skipIf(mongomock is None, "pip install mongomock")
class GenerationClaimTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.db = type("DB", (), {"customers": _Coll(self.raw.customers)})()
        self.oid = self.raw.customers.insert_one({"doc_status": "complete"}).inserted_id

    def test_only_one_of_two_clicks_starts_it(self):
        from app.services.doc_status import claim_generation
        self.assertTrue(run(claim_generation(self.db, self.oid)))
        self.assertFalse(run(claim_generation(self.db, self.oid)))

    def test_a_stuck_generation_can_be_started_again(self):
        from app.services.doc_status import claim_generation, effective_doc_status
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {
            "doc_status": "generating", "doc_started_at": "2026-01-01T00:00:00+00:00"}})
        self.assertEqual(effective_doc_status(self.raw.customers.find_one()), "failed")
        self.assertTrue(run(claim_generation(self.db, self.oid)))
        self.assertEqual(effective_doc_status(self.raw.customers.find_one()), "generating")

    def test_old_generating_without_a_start_time_is_stuck(self):
        from app.services.doc_status import claim_generation
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"doc_status": "generating"}})
        self.assertTrue(run(claim_generation(self.db, self.oid)))


@unittest.skipIf(mongomock is None, "pip install mongomock")
class SubmitClaimTest(unittest.TestCase):
    def setUp(self):
        from app.routers import signing
        self.signing = signing
        self.raw = mongomock.MongoClient().db
        self.db = type("DB", (), {"signing_submissions": _Coll(self.raw.signing_submissions)})()
        self.raw.signing_submissions.insert_one({"token": "t", "submitted": False})

    def test_double_tap_claims_once(self):
        self.assertTrue(run(self.signing._claim_submit(self.db, "t")))
        self.assertFalse(run(self.signing._claim_submit(self.db, "t")))

    def test_submitted_link_cannot_be_claimed(self):
        self.raw.signing_submissions.update_one({}, {"$set": {"submitted": True}})
        self.assertFalse(run(self.signing._claim_submit(self.db, "t")))

    def test_claim_left_by_a_stopped_server_expires(self):
        self.raw.signing_submissions.update_one({}, {"$set": {"submitting_at": "2026-01-01T00:00:00+00:00"}})
        self.assertTrue(run(self.signing._claim_submit(self.db, "t")))


if __name__ == "__main__":
    unittest.main()
