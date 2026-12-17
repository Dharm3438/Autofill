"""Signing-page OTP: stored only as a hash, 5 wrong guesses, 60 s between sends;
switched off with SIGNING_OTP_REQUIRED=false.

Run: python -m unittest discover -s tests -p "test_signing_otp.py" (needs mongomock).
"""
import os
import sys
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.routers import signing  # noqa: E402
from app.services import signing as signing_service  # noqa: E402
from test_permissions import run  # noqa: E402


class _Cursor:
    def __init__(self, cur):
        self.items = list(cur)

    def __aiter__(self):
        self._it = iter(self.items)
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration

    def sort(self, *a, **k):
        return self


class _Async:
    """Any mongomock collection, with awaitable methods."""

    def __init__(self, coll):
        self.c = coll

    def find(self, *a, **k):
        return _Cursor(self.c.find(*a, **k))

    def __getattr__(self, name):
        fn = getattr(self.c, name)

        async def call(*a, **k):
            return fn(*a, **k)
        return call


@unittest.skipIf(mongomock is None, "pip install mongomock")
class OtpTest(unittest.TestCase):
    def setUp(self):
        raw = mongomock.MongoClient().db
        self.raw = raw
        self.db = type("DB", (), {n: _Async(raw[n]) for n in ("signing_submissions", "customers", "auth_attempts")})()
        cid = raw.customers.insert_one({"CONSUMER_NAME": "Amit", "CONSUMER_EMAIL": "a@x.in"}).inserted_id
        run(signing_service.create_signing_token(self.db, str(cid)))
        self.token = raw.signing_submissions.find_one()["token"]
        self.sent = []
        patches = [
            mock.patch.object(signing, "get_db", lambda: self.db),
            mock.patch.object(signing_service, "send_otp_email", lambda c, otp: self.sent.append(otp)),
            # OTP on for these tests (the default is off for now).
            mock.patch.object(signing.settings, "SIGNING_OTP_REQUIRED", True),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)

    def sub(self):
        return self.raw.signing_submissions.find_one({"token": self.token})

    def send(self, force=False):
        return run(signing.send_otp(self.token, force=force))

    def verify(self, otp):
        return run(signing.verify_otp(self.token, signing.OTPBody(otp=otp)))

    def wrong(self, otp):
        with self.assertRaises(HTTPException) as ctx:
            self.verify(otp)
        return ctx.exception.detail

    def back_date_send(self):
        old = (datetime.now(timezone.utc) - timedelta(minutes=2)).isoformat()
        self.raw.signing_submissions.update_one({"token": self.token}, {"$set": {"otp_sent_at": old}})

    def test_only_a_hash_is_stored(self):
        self.send()
        otp = self.sent[-1]
        self.assertEqual(len(otp), 6)
        self.assertNotIn(otp, str(self.sub()))
        self.assertIsNone(self.sub().get("otp"))

    def test_right_code_verifies(self):
        self.send()
        self.verify(self.sent[-1])
        self.assertTrue(self.sub()["otp_verified"])

    def test_five_wrong_guesses_throw_the_code_away(self):
        self.send()
        otp = self.sent[-1]
        bad = "000000" if otp != "000000" else "111111"
        for left in (4, 3, 2, 1):
            self.assertIn(f"{left} attempt", self.wrong(bad))
        self.assertIn("Too many wrong codes", self.wrong(bad))
        # Even the right code no longer works.
        self.assertIn("request a new code", self.wrong(otp))
        self.assertFalse(self.sub()["otp_verified"])

    def test_reload_does_not_email_again(self):
        self.send()
        self.send()
        self.assertEqual(len(self.sent), 1)

    def test_resend_waits_a_minute_then_sends_a_new_code(self):
        self.send()
        with self.assertRaises(HTTPException) as ctx:
            self.send(force=True)
        self.assertEqual(ctx.exception.status_code, 429)
        self.back_date_send()
        self.send(force=True)
        self.assertEqual(len(self.sent), 2)
        if self.sent[0] != self.sent[1]:
            self.wrong(self.sent[0])        # the old code stopped working
        self.verify(self.sent[1])

    def test_new_code_resets_the_guesses(self):
        self.send()
        bad = "000000" if self.sent[-1] != "000000" else "111111"
        for _ in range(5):
            self.wrong(bad)
        self.back_date_send()
        self.send(force=True)
        self.verify(self.sent[-1])

    def test_sends_per_link_are_capped(self):
        for _ in range(signing.OTP_SENDS_PER_LINK[0]):
            self.send(force=True)
            self.back_date_send()
        with self.assertRaises(HTTPException) as ctx:
            self.send(force=True)
        self.assertEqual(ctx.exception.status_code, 429)



@unittest.skipIf(mongomock is None, "pip install mongomock")
class OtpSwitchedOffTest(OtpTest):
    """SIGNING_OTP_REQUIRED=false: the link opens straight away, no code is emailed."""

    def setUp(self):
        super().setUp()
        p = mock.patch.object(signing.settings, "SIGNING_OTP_REQUIRED", False)
        p.start()
        self.addCleanup(p.stop)
        self.raw.customers.update_one({}, {"$set": {"signing_manifest": []}})

    def submit(self):
        reached = mock.AsyncMock(return_value={"success": True})
        with mock.patch.object(signing, "_submit", reached):
            run(signing.submit_signing(self.token, signing.SubmitBody(), None))
        return reached

    def test_page_is_told_no_code_is_needed(self):
        data = run(signing.verify_token(self.token))["data"]
        self.assertFalse(data["otp_required"])
        self.assertTrue(data["otp_verified"])

    def test_no_code_is_emailed(self):
        self.send()
        self.send(force=True)
        self.assertEqual(self.sent, [])
        self.assertIsNone(self.sub().get("otp_hash"))

    def test_verify_answers_ok_without_a_code(self):
        self.assertTrue(run(signing.verify_otp(self.token, signing.OTPBody(otp="")))["success"])
        with self.assertRaises(HTTPException) as ctx:
            run(signing.verify_otp("nope", signing.OTPBody(otp="")))
        self.assertEqual(ctx.exception.status_code, 404)

    def test_submit_goes_through_without_a_code(self):
        self.submit().assert_awaited_once()

    # The OtpTest cases below test the code itself, which is off here.
    test_only_a_hash_is_stored = test_right_code_verifies = None
    test_five_wrong_guesses_throw_the_code_away = test_reload_does_not_email_again = None
    test_resend_waits_a_minute_then_sends_a_new_code = test_new_code_resets_the_guesses = None
    test_sends_per_link_are_capped = None


@unittest.skipIf(mongomock is None, "pip install mongomock")
class OtpSwitchedOnTest(OtpTest):
    def test_page_is_told_a_code_is_needed(self):
        self.raw.customers.update_one({}, {"$set": {"signing_manifest": []}})
        data = run(signing.verify_token(self.token))["data"]
        self.assertTrue(data["otp_required"])
        self.assertFalse(data["otp_verified"])

    def test_submit_needs_the_code(self):
        with self.assertRaises(HTTPException) as ctx:
            run(signing.submit_signing(self.token, signing.SubmitBody(), None))
        self.assertEqual(ctx.exception.status_code, 403)

    test_only_a_hash_is_stored = test_right_code_verifies = None
    test_five_wrong_guesses_throw_the_code_away = test_reload_does_not_email_again = None
    test_resend_waits_a_minute_then_sends_a_new_code = test_new_code_resets_the_guesses = None
    test_sends_per_link_are_capped = None


if __name__ == "__main__":
    unittest.main()
