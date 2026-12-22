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


def _signature():
    """A drawn line on a transparent pad (a blank one is refused)."""
    img = Image.new("RGBA", (400, 200), (0, 0, 0, 0))
    for x in range(50, 350):
        img.putpixel((x, 100), (0, 0, 0, 255))
    buf = io.BytesIO(); img.save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def _all_images():
    return {"signature": _signature(), "aadhar_front": _data_url((800, 500)), "aadhar_back": _data_url((800, 500))}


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

        # "signed" only once the documents carry them (services/signed_docs.py).
        c = run(self.db.customers.find_one({"_id": self.cid}))
        self.assertEqual(c["signing_status"], "finalizing")

    def test_regen_gets_the_submitted_images(self):
        """The signed documents are built from the images just submitted, not
        from a read back from R2 that could fail."""
        tasks = BackgroundTasks()
        with mock.patch.object(signing, "get_db", lambda: self.db), \
                mock.patch.object(storage, "upload_bytes", lambda data, key, mime: None), \
                mock.patch.object(activity, "record", mock.AsyncMock()):
            run(signing.submit_signing("tok", signing.SubmitBody(
                signature=_data_url((400, 200), "PNG", "image/png"),
                aadhar_front=_data_url((800, 500)), aadhar_back=_data_url((800, 500))), tasks))
        task = tasks.tasks[0]
        self.assertIs(task.func, signing._regen_after_signing)
        images = task.args[1]
        self.assertEqual(set(images), {"signature", "aadhar_front", "aadhar_back"})
        self.assertTrue(images["signature"].startswith(b"\x89PNG"))

    def test_generation_uses_given_images_without_r2(self):
        from app.services import doc_generation as dg
        seen = {}
        def fake_fill(doc_type, customer, images, draw_boxes=False):
            seen.update({k: v for k, v in images.items() if v})
            return b"%PDF-1.4", []
        def no_r2(key):
            raise AssertionError(f"read {key} from R2")
        sig = Image.new("RGB", (10, 10)); buf = io.BytesIO(); sig.save(buf, "PNG")
        with mock.patch.object(dg, "use_pdf_engine", lambda t: True), \
                mock.patch.object(dg, "fill_pdf_document", fake_fill), \
                mock.patch.object(dg, "_merge_pdf_files", lambda paths, out: out.write_bytes(b"%PDF")), \
                mock.patch.object(storage, "download_bytes", no_r2), \
                mock.patch.object(storage, "list_objects", lambda prefix: []), \
                mock.patch.object(storage, "upload_file", lambda *a, **k: None):
            run(dg.generate_for_customer(
                {"_id": self.cid, "CONSUMER_NAME": "Ramesh", "signing_status": "signed"},
                {"signature": buf.getvalue(), "aadhar_front": buf.getvalue(), "aadhar_back": buf.getvalue(),
                 "photo": None}, signed=True))   # as the signing submit runs it
        # photo wasn't given -> fetched from R2 (no_r2 raised, so it's simply absent)
        self.assertEqual(set(seen), {"signature", "aadhar_front", "aadhar_back"})

    def test_installation_photo_is_saved_as_the_installation_document(self):
        from app.routers import uploads
        noisy = Image.effect_noise((3000, 2000), 50).convert("RGB")
        buf = io.BytesIO(); noisy.save(buf, "JPEG", quality=95)
        photo = "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()
        with mock.patch.object(uploads, "get_db", lambda: self.db):
            res, _ = self._submit(signing.SubmitBody(installation_photo=photo, **_all_images()))
        self.assertTrue(res["success"])
        pdf = self.uploaded[storage.customer_prefix(str(self.cid)) + uploads.INSTALLATION_UPLOAD_KEY][0]
        self.assertTrue(pdf.startswith(b"%PDF"))
        self.assertLessEqual(len(pdf), 300 * 1024)

    def test_bad_installation_photo_does_not_stop_the_signing(self):
        res, _ = self._submit(signing.SubmitBody(
            installation_photo="data:image/jpeg;base64," + base64.b64encode(b"not an image").decode(),
            **_all_images()))
        self.assertTrue(res["success"])
        self.assertEqual(len(self.uploaded), 3)
        self.assertEqual(run(self.db.customers.find_one({"_id": self.cid}))["signing_status"], "finalizing")

    def test_missing_images_upload_nothing(self):
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as e:
            self._submit(signing.SubmitBody(signature=_data_url((400, 200), "PNG", "image/png")))
        self.assertEqual(e.exception.status_code, 422)
        self.assertEqual(len(self.uploaded), 0)


if __name__ == "__main__":
    unittest.main()
