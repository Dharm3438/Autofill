"""
Signing link on WhatsApp: send-link makes the link and returns it (no email is
sent; the browser opens WhatsApp), and /sent records the admin's WhatsApp tap.
Run from backend/:

    python -m unittest discover -s tests -v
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
from app.services import activity, mailer  # noqa: E402
from app.services import doc_generation  # noqa: E402

from test_permissions import FakeCollection, FakeDB, make_user, run  # noqa: E402


class SigningLinkTests(unittest.TestCase):
    def setUp(self):
        self.db = FakeDB()
        self.db.signing_submissions = FakeCollection()
        self.cid = ObjectId()
        self.customer = {
            "_id": self.cid, "CONSUMER_NAME": "Ramesh Patil", "CONSUMER_PHONE": "9876543210",
            "CONSUMER_EMAIL": "ramesh@example.com", "signing_status": "none",
        }
        run(self.db.customers.insert_one(self.customer))
        self.user = make_user("admin")
        self.recorded = mock.AsyncMock()
        self.patches = [
            # OTP on unless a test turns it off (the default is off for now).
            mock.patch.object(signing.settings, "SIGNING_OTP_REQUIRED", True),
            mock.patch.object(signing, "get_db", lambda: self.db),
            mock.patch.object(doc_generation, "uploaded_docs_present", lambda prefix: {"np_stamp": True}),
            mock.patch.object(doc_generation, "build_signing_manifest", mock.AsyncMock(return_value=[])),
            mock.patch.object(activity, "record", self.recorded),
            mock.patch.object(mailer, "send_email", mock.Mock(side_effect=AssertionError("no email"))),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def _customer(self):
        return run(self.db.customers.find_one({"_id": self.cid}))

    def test_create_link_returns_url_and_sends_nothing(self):
        res = run(signing.create_signing_link(str(self.cid), self.user))
        data = res["data"]
        self.assertIn(f"/signing.html?token={data['token']}", data["url"])
        self.assertEqual(data["phone"], "9876543210")
        self.assertEqual(data["email"], "ramesh@example.com")
        self.assertTrue(data["expires_at"])
        # The link exists, but it isn't "sent" until the admin opens WhatsApp.
        c = self._customer()
        self.assertEqual(c["signing_token"], data["token"])
        self.assertEqual(c["signing_status"], "none")
        self.recorded.assert_not_called()

    def test_needs_a_mobile_and_an_email(self):
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {"CONSUMER_PHONE": "12345"}}))
        with self.assertRaises(HTTPException) as e:
            run(signing.create_signing_link(str(self.cid), self.user))
        self.assertEqual(e.exception.status_code, 400)
        self.assertIn("mobile", e.exception.detail)

        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {"CONSUMER_PHONE": "9876543210", "CONSUMER_EMAIL": None}}))
        with self.assertRaises(HTTPException) as e:
            run(signing.create_signing_link(str(self.cid), self.user))
        self.assertIn("email", e.exception.detail)

    def test_otp_off_needs_no_email(self):
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {"CONSUMER_EMAIL": None}}))
        with mock.patch.object(signing.settings, "SIGNING_OTP_REQUIRED", False):
            data = run(signing.create_signing_link(str(self.cid), self.user))["data"]
            self.assertFalse(data["otp_required"])
            run(signing.mark_signing_link_sent(str(self.cid), signing.LinkSentBody(token=data["token"]), self.user))
        self.assertTrue(self.recorded.await_args.kwargs["detail"]["otp_skipped"])

    def test_otp_off_by_default_for_now(self):
        from app.core.config import Settings
        self.assertFalse(Settings.model_fields["SIGNING_OTP_REQUIRED"].default)

    def test_otp_on_returns_otp_required(self):
        with mock.patch.object(signing.settings, "SIGNING_OTP_REQUIRED", True):
            data = run(signing.create_signing_link(str(self.cid), self.user))["data"]
        self.assertTrue(data["otp_required"])

    def test_needs_the_stamped_np_page(self):
        with mock.patch.object(doc_generation, "uploaded_docs_present", lambda prefix: {}):
            with self.assertRaises(HTTPException) as e:
                run(signing.create_signing_link(str(self.cid), self.user))
        self.assertIn("Stamped NP", e.exception.detail)

    def test_whatsapp_tap_marks_it_sent(self):
        token = run(signing.create_signing_link(str(self.cid), self.user))["data"]["token"]
        res = run(signing.mark_signing_link_sent(str(self.cid), signing.LinkSentBody(token=token), self.user))
        self.assertEqual(res["data"]["signing_status"], "sent")
        c = self._customer()
        self.assertEqual(c["signing_status"], "sent")
        self.assertEqual(c["signing_link_sent_via"], "whatsapp")
        self.assertTrue(c["signing_link_sent_at"])
        self.recorded.assert_awaited_once()
        self.assertEqual(self.recorded.await_args.args[0], "signing_link_sent")

    def test_signed_customer_stays_signed(self):
        token = run(signing.create_signing_link(str(self.cid), self.user))["data"]["token"]
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {"signing_status": "signed"}}))
        run(signing.mark_signing_link_sent(str(self.cid), signing.LinkSentBody(token=token, via="copy"), self.user))
        self.assertEqual(self._customer()["signing_status"], "signed")

    def test_token_of_another_customer_is_refused(self):
        other = ObjectId()
        run(self.db.customers.insert_one({**self.customer, "_id": other}))
        token = run(signing.create_signing_link(str(other), self.user))["data"]["token"]
        with self.assertRaises(HTTPException) as e:
            run(signing.mark_signing_link_sent(str(self.cid), signing.LinkSentBody(token=token), self.user))
        self.assertEqual(e.exception.status_code, 404)


class StaleDocumentsTests(SigningLinkTests):
    """Documents made with an older layout (docs_version) are remade before the
    customer can review them; the admin's window retries while that runs."""

    def _refuse(self):
        with self.assertRaises(HTTPException) as e:
            run(signing.create_signing_link(str(self.cid), self.user))
        self.assertEqual(e.exception.status_code, 409)
        self.assertTrue(e.exception.detail["refreshing"])
        return e.exception.detail

    def test_old_documents_are_remade_first(self):
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {"r2_prefix": "customers/x/"}}))
        started = []
        with mock.patch.object(doc_generation, "validate_customer_for_generation", lambda c, **kw: None), \
                mock.patch.object(doc_generation, "documents_on_hold", lambda c: {}), \
                mock.patch.object(signing, "_start_background", lambda coro: (started.append(coro), coro.close())):
            self.assertIn("latest layout", self._refuse()["message"])
        self.assertEqual(len(started), 1)
        self.assertEqual(self._customer()["doc_status"], "generating")
        self.assertNotIn("signing_token", self._customer())
        # While they are being made, the link waits.
        self._refuse()

    def test_current_documents_go_straight_through(self):
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {
            "r2_prefix": "customers/x/", "docs_version": doc_generation.DOCS_VERSION}}))
        self.assertTrue(run(signing.create_signing_link(str(self.cid), self.user))["data"]["token"])

    def test_customer_missing_fields_keeps_the_old_documents(self):
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {"r2_prefix": "customers/x/"}}))
        with mock.patch.object(doc_generation, "validate_customer_for_generation", lambda c, **kw: {"missing": ["x"]}):
            self.assertTrue(run(signing.create_signing_link(str(self.cid), self.user))["data"]["token"])


class MaskEmailTests(unittest.TestCase):
    def test_masks_the_name_keeps_the_domain(self):
        self.assertEqual(signing.mask_email("ramesh.patel@gmail.com"), "ra•••••••••l@gmail.com")
        self.assertEqual(signing.mask_email("abcd@y.com"), "a••d@y.com")
        self.assertEqual(signing.mask_email("ab@x.in"), "a•@x.in")
        self.assertIsNone(signing.mask_email(None))
        self.assertIsNone(signing.mask_email("not-an-email"))


if __name__ == "__main__":
    unittest.main()
