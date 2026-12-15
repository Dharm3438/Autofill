"""
Documents waiting for after-installation details (inverter serial, installation
date): Generate makes every other document, and the signing link waits until
the whole set is made. Run from backend/:

    python -m unittest tests.test_docs_held -v
"""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

from bson import ObjectId  # noqa: E402
from fastapi import HTTPException  # noqa: E402

from app.routers import signing  # noqa: E402
from app.services import activity, mailer, signed_docs  # noqa: E402
from app.services import doc_generation as dg  # noqa: E402

import mongomock  # noqa: E402

from test_permissions import FakeCollection, make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402


def mongo_db():
    raw = mongomock.MongoClient().db
    db = type("DB", (), {"customers": _Coll(raw.customers),
                         "signing_submissions": FakeCollection()})()
    db.raw = raw
    return db


def full_customer(**over):
    """A customer with every field the templates need."""
    c = {k: "x" for fields in dg.required_fields_by_document().values() for k in fields}
    c.update(over)
    return c


class OnHoldTest(unittest.TestCase):
    def test_complete_customer_holds_nothing(self):
        self.assertEqual(dg.documents_on_hold(full_customer()), {})

    def test_no_inverter_serial_holds_wcr_and_aadhaar_only(self):
        held = dg.documents_on_hold(full_customer(INVERTER_SR_NO=None))
        self.assertEqual(set(held), {"WCR", "Aadhar"})
        self.assertNotIn("NP_Agreement", held)
        self.assertNotIn("NP_Agreement_First_Page", held)
        self.assertIn("Inverter Serial No", dg.held_message(held))

    def test_no_installation_date_holds_annexure_1(self):
        self.assertEqual(set(dg.documents_on_hold(full_customer(INSTALLATION_DATE=None))), {"Annexure_1"})

    def test_after_installation_fields_dont_block_generation(self):
        c = full_customer(INVERTER_SR_NO=None, INSTALLATION_DATE=None)
        self.assertIsNone(dg.validate_customer_for_generation(c, allow_later=True))
        self.assertIsNotNone(dg.validate_customer_for_generation(c))

    def test_other_missing_fields_still_block(self):
        report = dg.validate_customer_for_generation(full_customer(CONSUMER_NAME=None, INVERTER_SR_NO=None),
                                                     allow_later=True)
        self.assertEqual([f["key"] for f in report["missing_fields"]], ["CONSUMER_NAME"])


class MakeDocumentsTest(unittest.TestCase):
    def setUp(self):
        self.db = mongo_db()
        self.oid = ObjectId()
        self.db.raw.customers.insert_one({"_id": self.oid, "CONSUMER_NAME": "R", "docs_held": [{"document": "old"}]})
        self.patches = [mock.patch.object(dg, "manifest_refresh", mock.AsyncMock(return_value={}))]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def make(self, held):
        async def gen(customer, image_bytes=None, *, signed=False, report=None):
            report.update(missing_images=[], held=held)
            return "customers/x/"
        customer = run(self.db.customers.find_one({"_id": self.oid}))
        with mock.patch.object(dg, "generate_for_customer", gen):
            run(signed_docs.make_documents(self.db, customer))
        return run(self.db.customers.find_one({"_id": self.oid}))

    def test_held_documents_are_recorded(self):
        c = self.make({"WCR": ["INVERTER_SR_NO"], "Aadhar": ["INVERTER_SR_NO"]})
        self.assertEqual(c["doc_status"], "complete")
        self.assertEqual({h["document"] for h in c["docs_held"]},
                         {"Work Completion Report", "Aadhaar Declaration"})

    def test_whole_set_clears_the_record(self):
        self.assertNotIn("docs_held", self.make({}))


class SigningLinkWaitsTest(unittest.TestCase):
    def setUp(self):
        self.db = mongo_db()
        self.cid = ObjectId()
        self.db.raw.customers.insert_one(full_customer(
            _id=self.cid, CONSUMER_PHONE="9876543210", CONSUMER_EMAIL="r@example.com",
            signing_status="none", r2_prefix="customers/x/", docs_version=dg.DOCS_VERSION,
            INVERTER_SR_NO=None, docs_held=[{"document": "Work Completion Report"}]))
        self.user = make_user("admin")
        self.started = []
        self.patches = [
            mock.patch.object(signing, "get_db", lambda: self.db),
            mock.patch.object(dg, "uploaded_docs_present", lambda prefix: {"np_stamp": True}),
            mock.patch.object(dg, "build_signing_manifest", mock.AsyncMock(return_value=[])),
            mock.patch.object(activity, "record", mock.AsyncMock()),
            mock.patch.object(mailer, "send_email", mock.Mock(side_effect=AssertionError("no email"))),
            mock.patch.object(signing, "_start_background",
                              lambda coro: (self.started.append(coro), coro.close())),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def link(self):
        return run(signing.create_signing_link(str(self.cid), self.user))

    def test_link_goes_out_without_the_inverter_serial(self):
        # Only the WCR + Aadhaar wait (for the serial): the rest can be signed now.
        self.assertTrue(self.link()["data"]["token"])
        self.assertEqual(self.started, [])

    def test_refused_while_another_detail_is_missing(self):
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {
            "INSTALLATION_DATE": None,
            "docs_held": [{"document": "Work Completion Report"},
                          {"document": "Annexure-1 — Solar Installation Declaration"}]}}))
        with self.assertRaises(HTTPException) as e:
            self.link()
        self.assertEqual(e.exception.status_code, 400)
        self.assertIn("Installation Date", e.exception.detail)
        self.assertEqual(self.started, [])

    def test_installation_date_filled_in_remakes_first(self):
        # Annexure-1 was left out; the date is in now: remade before the link.
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {
            "docs_held": [{"document": "Work Completion Report"},
                          {"document": "Annexure-1 — Solar Installation Declaration"}]}}))
        with self.assertRaises(HTTPException) as e:
            self.link()
        self.assertEqual(e.exception.status_code, 409)
        self.assertEqual(len(self.started), 1)

    def test_filled_in_later_remakes_the_documents_first(self):
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {"INVERTER_SR_NO": "A1"}}))
        with self.assertRaises(HTTPException) as e:
            self.link()
        self.assertEqual(e.exception.status_code, 409)
        self.assertTrue(e.exception.detail["refreshing"])
        self.assertEqual(len(self.started), 1)

    def test_whole_set_goes_straight_through(self):
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {"INVERTER_SR_NO": "A1"},
                                                            "$unset": {"docs_held": ""}}))
        self.assertTrue(self.link()["data"]["token"])


if __name__ == "__main__":
    unittest.main()


class OptionalFieldsInPopupTest(unittest.TestCase):
    """The missing-fields popup (422) still offers the inverter serial, as optional."""

    def test_serial_listed_as_optional(self):
        report = dg.optional_fields_report(full_customer(INVERTER_SR_NO=None))
        self.assertEqual([f["key"] for f in report], ["INVERTER_SR_NO"])
        self.assertIn("Work Completion Report", report[0]["documents"])

    def test_nothing_optional_when_filled(self):
        self.assertEqual(dg.optional_fields_report(full_customer()), [])

    def test_generate_422_carries_optional_fields(self):
        from fastapi import BackgroundTasks
        from app.routers import documents
        db = mongo_db()
        cid = db.raw.customers.insert_one(full_customer(CONSUMER_APP_NO=None, INVERTER_SR_NO=None)).inserted_id
        with mock.patch.object(documents, "get_db", lambda: db):
            with self.assertRaises(HTTPException) as e:
                run(documents.generate_documents(str(cid), BackgroundTasks(), make_user("admin")))
        detail = e.exception.detail
        self.assertEqual(e.exception.status_code, 422)
        self.assertEqual([f["key"] for f in detail["missing_fields"]], ["CONSUMER_APP_NO"])
        self.assertEqual([f["key"] for f in detail["optional_fields"]], ["INVERTER_SR_NO"])


class SignedWithoutSerialTest(unittest.TestCase):
    """A customer who signed before the inverter serial was known: signed, the WCR +
    Aadhaar wait; a later Generate makes them with the stored signature."""

    def setUp(self):
        from app.services import workers as workers_service
        self.db = mongo_db()
        self.db.catalog_items = _Coll(self.db.raw.catalog_items)
        self.db.raw.catalog_items.insert_one({"type": "worker", "value": "Ayush", "active": True,
                                              "tasks": ["documents"]})
        workers_service.forget_workers()
        self.oid = self.db.raw.customers.insert_one(full_customer(
            INVERTER_SR_NO=None, signing_status="finalizing", r2_prefix="customers/x/")).inserted_id
        self.seen = []
        self.patches = [
            mock.patch.object(dg, "manifest_refresh", mock.AsyncMock(return_value={})),
            mock.patch.object(activity, "record", mock.AsyncMock()),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def customer(self):
        return self.db.raw.customers.find_one({"_id": self.oid})

    def make(self):
        async def gen(customer, image_bytes=None, *, signed=False, report=None):
            self.seen.append(signed)
            held = dg.documents_on_hold(customer)
            report.update(missing_images=[], held=held)
            return "customers/x/"
        with mock.patch.object(dg, "generate_for_customer", gen):
            return run(signed_docs.make_documents(self.db, self.customer()))

    def documents_ready(self):
        steps = self.customer().get("installation_steps") or []
        return next((s for s in steps if s.get("key") == "document_upload"), {}).get("status")

    def test_signed_now_wcr_later_with_the_signature(self):
        self.assertEqual(self.make(), "signed")
        c = self.customer()
        self.assertEqual({h["document"] for h in c["docs_held"]},
                         {"Work Completion Report", "Aadhaar Declaration"})
        self.assertNotEqual(self.documents_ready(), "done")     # not the whole set yet

        self.db.raw.customers.update_one({"_id": self.oid}, {"$set": {"INVERTER_SR_NO": "A1"}})
        self.assertEqual(self.make(), "signed")
        self.assertEqual(self.seen, [True, True])               # both runs carry the signature
        self.assertNotIn("docs_held", self.customer())
        self.assertEqual(self.documents_ready(), "done")

    def test_other_missing_detail_stops_a_signed_run(self):
        self.db.raw.customers.update_one({"_id": self.oid}, {"$set": {"INSTALLATION_DATE": None}})
        self.assertEqual(self.make(), "incomplete")
        self.assertIn("Installation Date", self.customer()["signing_problem"])
        self.assertEqual(self.seen, [])
