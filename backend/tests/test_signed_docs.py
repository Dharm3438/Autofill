"""
"Signed" only when the documents really carry the customer's signature and
both Aadhaar photos (services/signed_docs.py), Documents Ready ticked when they
do, DCR Ready ticked when the DCR is uploaded. Run from backend/:

    python -m unittest tests.test_signed_docs     (needs mongomock)
"""
import base64
import io
import os
import sys
import unittest
from datetime import datetime, timedelta, timezone
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from bson import ObjectId  # noqa: E402
from fastapi import BackgroundTasks, HTTPException  # noqa: E402
from PIL import Image  # noqa: E402

from app.core.localtime import local_today  # noqa: E402
from app.routers import signing  # noqa: E402
from app.services import activity, signed_docs, storage  # noqa: E402
from app.services import doc_generation as dg  # noqa: E402
from app.services import workers as workers_service  # noqa: E402
from app.services.work_steps import auto_tick  # noqa: E402
from test_permissions import run  # noqa: E402
from test_receipts import _Coll  # noqa: E402


def _png(color=(0, 0, 0, 255), size=(300, 120), stroke=True):
    img = Image.new("RGBA", size, (0, 0, 0, 0))
    if stroke:
        for x in range(40, 260):
            img.putpixel((x, 60), color)
    buf = io.BytesIO(); img.save(buf, "PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()


def _jpeg():
    buf = io.BytesIO(); Image.new("RGB", (800, 500), (200, 120, 40)).save(buf, "JPEG")
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def _step(steps, key):
    return next(s for s in steps if s["key"] == key)


@unittest.skipIf(mongomock is None, "pip install mongomock")
class MakeDocumentsTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.db = type("DB", (), {"customers": _Coll(self.raw.customers),
                                  "catalog_items": _Coll(self.raw.catalog_items)})()
        for name, tasks in (("Ramesh", None), ("Ayush", ["documents"]), ("Sunil", ["dcr_rts"])):
            self.raw.catalog_items.insert_one({"type": "worker", "value": name, "active": True, "tasks": tasks})
        workers_service.forget_workers()
        self.oid = self.raw.customers.insert_one({
            "CONSUMER_NAME": "Ramesh Patil", "signing_status": "finalizing",
            "doc_status": "generating", "doc_started_at": datetime.now(timezone.utc).isoformat(),
            "r2_prefix": "customers/x/",
        }).inserted_id
        self.record = mock.AsyncMock()
        self.patches = [
            mock.patch.object(activity, "record", self.record),
            mock.patch.object(dg, "manifest_refresh", mock.AsyncMock(return_value={})),
            mock.patch.object(dg, "validate_customer_for_generation", lambda c, **kw: None),
            mock.patch.object(dg, "documents_on_hold", lambda c: {}),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        workers_service.forget_workers()

    def customer(self):
        return self.raw.customers.find_one({"_id": self.oid})

    def make(self, generate=None, image_bytes=None, customer=None):
        async def ok(customer, image_bytes=None, *, signed=False, report=None):
            report["missing_images"] = []
            return "customers/x/"
        with mock.patch.object(dg, "generate_for_customer", generate or ok):
            return run(signed_docs.make_documents(self.db, customer or self.customer(), image_bytes))

    def test_signed_only_after_the_documents_carry_the_images(self):
        seen = {}

        async def gen(customer, image_bytes=None, *, signed=False, report=None):
            seen["signed"] = signed
            report["missing_images"] = []
            return "customers/x/"
        self.assertEqual(self.make(gen, {"signature": b"s"}), "signed")
        self.assertTrue(seen["signed"])
        c = self.customer()
        self.assertEqual((c["signing_status"], c["doc_status"]), ("signed", "complete"))
        self.assertTrue(c["signed_docs_at"])
        # Documents Ready ticked today, Done by = the one Documents worker.
        s = _step(c["installation_steps"], "document_upload")
        self.assertEqual((s["status"], s["completed_date"], s["performed_by"]),
                         ("done", local_today().isoformat(), "Ayush"))
        self.assertEqual(_step(c["installation_steps"], "dcr_ready")["status"], "pending")

    def test_missing_images_in_storage_mean_not_signed(self):
        async def gen(customer, image_bytes=None, *, signed=False, report=None):
            report["missing_images"] = ["aadhar_front", "aadhar_back"]
            return "customers/x/"
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"signing_status": "signed"}})
        self.assertEqual(self.make(gen), "incomplete")
        c = self.customer()
        self.assertEqual(c["signing_status"], "incomplete")
        self.assertIn("Aadhaar front photo and Aadhaar back photo", c["signing_problem"])
        self.assertNotIn("installation_steps", c)   # nothing ticked
        self.assertEqual(self.record.call_args.args[0], "signing_incomplete")

    def test_a_failed_signed_generation_is_never_signed(self):
        async def gen(customer, image_bytes=None, *, signed=False, report=None):
            raise dg.SignedDocsNotMade("WCR: CUSTOMER_SIGN: image not embedded")
        self.assertEqual(self.make(gen, {}), "incomplete")
        c = self.customer()
        self.assertEqual((c["signing_status"], c["doc_status"]), ("incomplete", "failed"))
        self.assertIn("CUSTOMER_SIGN", c["signing_problem"])

    def test_a_failed_regenerate_keeps_a_signed_customer_signed(self):
        """The failed run touched nothing in R2: the signed files are still there."""
        async def gen(customer, image_bytes=None, *, signed=False, report=None):
            raise dg.SignedDocsNotMade("couldn't read signature from storage")
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"signing_status": "signed"}})
        self.assertEqual(self.make(gen), "signed")
        c = self.customer()
        self.assertEqual((c["signing_status"], c["doc_status"]), ("signed", "failed"))

    def test_missing_details_stop_the_signed_documents(self):
        called = []

        async def gen(*a, **k):
            called.append(1)
        with mock.patch.object(dg, "validate_customer_for_generation",
                               lambda c, **kw: {"missing_fields": [{"key": "PIN_CODE", "label": "PIN Code"}]}):
            self.assertEqual(self.make(gen, {}), "incomplete")
        self.assertFalse(called)
        c = self.customer()
        self.assertIn("PIN Code", c["signing_problem"])
        self.assertEqual(c["doc_status"], "complete")   # the earlier documents are still there

    def test_unsigned_customers_are_generated_as_before(self):
        seen = {}

        async def gen(customer, image_bytes=None, *, signed=False, report=None):
            seen["signed"] = signed
            return "customers/x/"
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"signing_status": "sent"}})
        self.assertEqual(self.make(gen), "sent")
        self.assertFalse(seen["signed"])
        c = self.customer()
        self.assertEqual((c["signing_status"], c["doc_status"]), ("sent", "complete"))
        self.assertNotIn("installation_steps", c)

    def test_done_by_is_blank_with_two_documents_workers(self):
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Priya", "active": True, "tasks": ["documents"]})
        workers_service.forget_workers()
        self.make(image_bytes={})
        self.assertIsNone(_step(self.customer()["installation_steps"], "document_upload")["performed_by"])

    def test_a_step_already_done_is_left_alone(self):
        from app.models.installation import default_installation_steps
        steps = default_installation_steps()
        _step(steps, "document_upload").update(status="done", completed_date="2026-11-02", performed_by="Ramesh")
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"installation_steps": steps}})
        self.make(image_bytes={})
        s = _step(self.customer()["installation_steps"], "document_upload")
        self.assertEqual((s["completed_date"], s["performed_by"]), ("2026-11-02", "Ramesh"))

    def test_dcr_upload_ticks_dcr_ready_with_the_dcr_worker(self):
        self.assertTrue(run(auto_tick(self.db, str(self.oid), "dcr_ready", source="dcr", user={"name": "Admin"})))
        s = _step(self.customer()["installation_steps"], "dcr_ready")
        self.assertEqual((s["status"], s["performed_by"]), ("done", "Sunil"))
        self.assertEqual(_step(self.customer()["installation_steps"], "rts_upload")["status"], "pending")
        self.assertFalse(run(auto_tick(self.db, str(self.oid), "dcr_ready", source="dcr", user={"name": "Admin"})))


class EffectiveStatusTest(unittest.TestCase):
    def test_finalizing_cut_off_reads_incomplete(self):
        now = datetime.now(timezone.utc)
        running = {"signing_status": "finalizing", "doc_status": "generating", "doc_started_at": now.isoformat()}
        self.assertEqual(signed_docs.effective_signing_status(running), "finalizing")
        self.assertIsNone(signed_docs.signing_problem(running))
        stuck = {**running, "doc_started_at": (now - timedelta(hours=1)).isoformat()}
        self.assertEqual(signed_docs.effective_signing_status(stuck), "incomplete")
        self.assertEqual(signed_docs.signing_problem(stuck), signed_docs.INTERRUPTED)
        self.assertEqual(signed_docs.effective_signing_status({}), "none")
        self.assertEqual(signed_docs.effective_signing_status({"signing_status": "signed"}), "signed")


class StrictGenerationTest(unittest.TestCase):
    """generate_for_customer(signed=True) refuses to upload documents that
    don't carry the signature and Aadhaar photos."""

    def gen(self, fill_warnings=(), download=None, given=None):
        uploads = []

        def fake_fill(doc_type, customer, images, draw_boxes=False):
            return b"%PDF-1.4", list(fill_warnings)

        def r2_download(key):
            if download:
                return download(key)
            return b"\x89PNG"
        report = {}
        with mock.patch.object(dg, "use_pdf_engine", lambda t: True), \
                mock.patch.object(dg, "templates_not_ready", lambda: []), \
                mock.patch.object(dg, "fill_pdf_document", fake_fill), \
                mock.patch.object(dg, "_merge_pdf_files", lambda paths, out: out.write_bytes(b"%PDF")), \
                mock.patch.object(dg, "fit_pdf_under", lambda data, budget: data), \
                mock.patch.object(storage, "download_bytes", r2_download), \
                mock.patch.object(storage, "list_objects", lambda prefix: []), \
                mock.patch.object(storage, "upload_file", lambda path, key, ct=None: uploads.append(key)):
            run(dg.generate_for_customer({"_id": ObjectId(), "CONSUMER_NAME": "Ramesh"}, given,
                                         signed=True, report=report))
        return uploads, report

    def test_all_images_embedded(self):
        uploads, report = self.gen()
        self.assertTrue(uploads)
        self.assertEqual(report["missing_images"], [])

    def test_an_image_that_wont_draw_stops_the_upload(self):
        with self.assertRaises(dg.SignedDocsNotMade):
            self.gen(fill_warnings=["CUSTOMER_SIGN: image not embedded (bad image)"])

    def test_a_storage_error_stops_the_upload(self):
        def broken(key):
            raise RuntimeError("R2 down")
        with self.assertRaises(dg.SignedDocsNotMade):
            self.gen(download=broken)

    def test_images_not_in_storage_are_reported(self):
        class NoKey(Exception):
            response = {"Error": {"Code": "NoSuchKey"}}

        def missing(key):
            if key.endswith(dg.SIGNATURE_KEY):
                return b"\x89PNG"
            raise NoKey()
        uploads, report = self.gen(download=missing)
        self.assertTrue(uploads)   # made, without them, so the caller can say why
        self.assertEqual(report["missing_images"], ["aadhar_front", "aadhar_back"])


@unittest.skipIf(mongomock is None, "pip install mongomock")
class SubmitNeedsEverythingTest(unittest.TestCase):
    def setUp(self):
        raw = mongomock.MongoClient().db
        self.db = type("DB", (), {"customers": _Coll(raw.customers),
                                  "signing_submissions": _Coll(raw.signing_submissions)})()
        self.cid = ObjectId()
        raw.customers.insert_one({"_id": self.cid, "CONSUMER_NAME": "Ramesh", "signing_status": "sent"})
        raw.signing_submissions.insert_one({"token": "tok", "customer_id": str(self.cid), "otp_verified": True})
        self.uploaded = []

    def submit(self, **images):
        with mock.patch.object(signing, "get_db", lambda: self.db), \
                mock.patch.object(storage, "upload_bytes", lambda data, key, mime: self.uploaded.append(key)), \
                mock.patch.object(activity, "record", mock.AsyncMock()):
            return run(signing.submit_signing("tok", signing.SubmitBody(**images), BackgroundTasks()))

    def assert_refused(self, **images):
        with self.assertRaises(HTTPException) as e:
            self.submit(**images)
        self.assertEqual(e.exception.status_code, 422)
        self.assertEqual(self.uploaded, [])
        self.assertEqual(run(self.db.customers.find_one({"_id": self.cid}))["signing_status"], "sent")
        sub = run(self.db.signing_submissions.find_one({"token": "tok"}))
        self.assertFalse(sub.get("submitted"))
        self.assertFalse(sub.get("submitting_at"))   # the claim is released: they can try again
        return e.exception.detail

    def test_without_aadhaar(self):
        self.assertIn("Aadhaar front photo and Aadhaar back photo", self.assert_refused(signature=_png()))

    def test_without_signature(self):
        self.assertIn("signature", self.assert_refused(aadhar_front=_jpeg(), aadhar_back=_jpeg()))

    def test_blank_signature(self):
        self.assert_refused(signature=_png(stroke=False), aadhar_front=_jpeg(), aadhar_back=_jpeg())

    def test_not_a_picture(self):
        self.assert_refused(signature="data:image/png;base64," + base64.b64encode(b"nope").decode(),
                            aadhar_front=_jpeg(), aadhar_back=_jpeg())

    def test_everything_is_finalizing_not_signed(self):
        self.submit(signature=_png(), aadhar_front=_jpeg(), aadhar_back=_jpeg())
        self.assertEqual(len(self.uploaded), 3)
        self.assertEqual(run(self.db.customers.find_one({"_id": self.cid}))["signing_status"], "finalizing")


if __name__ == "__main__":
    unittest.main()
