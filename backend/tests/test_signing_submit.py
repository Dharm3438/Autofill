"""
Signing submit: the images are decoded and shrunk off the event loop (Render's
free plan has a tenth of a CPU, so CPU work on the loop holds up every other
request) and uploaded to R2. Run from backend/:

    python -m unittest discover -s tests -v
"""
import asyncio
import base64
import io
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

from bson import ObjectId  # noqa: E402
from fastapi import BackgroundTasks  # noqa: E402
from PIL import Image  # noqa: E402

from app.routers import signing  # noqa: E402
from app.services import activity, storage  # noqa: E402

from test_permissions import FakeCollection, FakeDB, run  # noqa: E402


def _data_url(size, fmt="JPEG", mime="image/jpeg"):
    buf = io.BytesIO()
    Image.new("RGB", size, (200, 120, 40)).save(buf, fmt)
    return f"data:{mime};base64," + base64.b64encode(buf.getvalue()).decode()


class SubmitTests(unittest.TestCase):
    def setUp(self):
        self.db = FakeDB()
        self.db.signing_submissions = FakeCollection()
        self.cid = ObjectId()
        run(self.db.customers.insert_one({"_id": self.cid, "CONSUMER_NAME": "Ramesh"}))
        run(self.db.signing_submissions.insert_one(
            {"token": "tok", "customer_id": str(self.cid), "otp_verified": True}))
        self.uploaded = {}

    def _submit(self, body):
        threaded = []
        real_to_thread = asyncio.to_thread

        async def spy_to_thread(fn, *args, **kwargs):
            threaded.append(fn.__name__)
            return await real_to_thread(fn, *args, **kwargs)

        with mock.patch.object(signing, "get_db", lambda: self.db), \
                mock.patch.object(storage, "upload_bytes",
                                  lambda data, key, mime: self.uploaded.__setitem__(key, (data, mime))), \
                mock.patch.object(signing.asyncio, "to_thread", spy_to_thread), \
                mock.patch.object(activity, "record", mock.AsyncMock()):
            res = run(signing.submit_signing("tok", body, BackgroundTasks()))
        return res, threaded

    def test_images_are_shrunk_in_a_thread_and_uploaded(self):
        body = signing.SubmitBody(
            signature=_data_url((1600, 800), "PNG", "image/png"),
            aadhar_front=_data_url((3000, 2000)),
            aadhar_back=_data_url((3000, 2000)),
        )
        res, threaded = self._submit(body)
        self.assertTrue(res["success"])
        # The CPU work ran in a worker thread, not on the event loop.
        self.assertIn("_prepare_signing_images", threaded)

        prefix = storage.customer_prefix(str(self.cid))
        self.assertEqual(set(self.uploaded), {
            prefix + signing.SIGNATURE_KEY, prefix + signing.AADHAR_FRONT_KEY, prefix + signing.AADHAR_BACK_KEY,
        })
        sig, sig_mime = self.uploaded[prefix + signing.SIGNATURE_KEY]
        self.assertEqual(sig_mime, "image/png")
        self.assertLessEqual(max(Image.open(io.BytesIO(sig)).size), 800)
        front, front_mime = self.uploaded[prefix + signing.AADHAR_FRONT_KEY]
        self.assertEqual(front_mime, "image/jpeg")
        self.assertEqual(max(Image.open(io.BytesIO(front)).size), signing.AADHAAR_PHOTO_MAX_PX)

        c = run(self.db.customers.find_one({"_id": self.cid}))
        self.assertEqual(c["signing_status"], "signed")

    def test_missing_images_upload_nothing(self):
        res, _ = self._submit(signing.SubmitBody(signature=_data_url((400, 200), "PNG", "image/png")))
        self.assertTrue(res["success"])
        self.assertEqual(len(self.uploaded), 1)


if __name__ == "__main__":
    unittest.main()
