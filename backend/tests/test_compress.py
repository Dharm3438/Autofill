"""
Every customer document stays under 300 KB (services/compress.py): generated
PDFs, the installation photo, the DCR and the stamped NP page. Run from backend/:

    python -m unittest discover -s tests -v
"""
import io
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

import fitz  # noqa: E402
from bson import ObjectId  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from PIL import Image  # noqa: E402

from app.services import activity, compress, storage  # noqa: E402
from app.routers import uploads  # noqa: E402

from test_permissions import FakeDB, make_user, run  # noqa: E402

LIMIT = compress.DOC_MAX_BYTES


def _noisy_jpeg(w, h, quality=95) -> bytes:
    """A photo that compresses badly (fine noise), the worst case for size."""
    img = Image.effect_noise((w, h), 50).convert("RGB")
    out = io.BytesIO()
    img.save(out, "JPEG", quality=quality)
    return out.getvalue()


def _scanned_pdf(pages=2, px=2400) -> bytes:
    """Like a phone-scanned document: text plus a big photo on each page."""
    doc = fitz.open()
    for i in range(pages):
        page = doc.new_page()
        page.insert_text((72, 60), f"DCR certificate page {i + 1}", fontsize=14)
        page.insert_image(fitz.Rect(36, 80, 559, 800), stream=_noisy_jpeg(px, int(px * 1.3)))
    data = doc.tobytes()
    doc.close()
    return data


class FitPdfTests(unittest.TestCase):
    def test_small_pdf_is_returned_untouched(self):
        doc = fitz.open()
        doc.new_page().insert_text((72, 72), "hello")
        data = doc.tobytes()
        self.assertIs(compress.fit_pdf_under(data), data)

    def test_big_scanned_pdf_fits_and_keeps_pages_and_text(self):
        data = _scanned_pdf()
        self.assertGreater(len(data), 2 * LIMIT)
        out = compress.fit_pdf_under(data)
        self.assertLessEqual(len(out), LIMIT)
        doc = fitz.open(stream=out, filetype="pdf")
        self.assertEqual(doc.page_count, 2)
        self.assertIn("DCR certificate page 2", doc[1].get_text())
        self.assertEqual(len(doc[0].get_image_info()), 1)   # the photo is still drawn once

    def test_tighter_budget_for_the_np_stamp_page(self):
        out = compress.fit_pdf_under(_scanned_pdf(pages=1), compress.NP_STAMP_MAX_BYTES)
        self.assertLessEqual(len(out), compress.NP_STAMP_MAX_BYTES)

    def test_not_a_pdf_is_left_alone(self):
        junk = b"x" * (LIMIT + 10)
        self.assertEqual(compress.fit_pdf_under(junk), junk)

    def test_jpeg_under_respects_the_budget(self):
        img = Image.open(io.BytesIO(_noisy_jpeg(2000, 1500)))
        data = compress.jpeg_under(img, 150 * 1024)
        self.assertLessEqual(len(data), 150 * 1024)
        self.assertEqual(Image.open(io.BytesIO(data)).format, "JPEG")


class _File:
    """Just what the upload endpoints read from an UploadFile."""
    def __init__(self, data):
        self.data = data

    async def read(self):
        return self.data


class UploadEndpointTests(unittest.TestCase):
    def setUp(self):
        self.db = FakeDB()
        self.cid = ObjectId()
        run(self.db.customers.insert_one({"_id": self.cid, "CONSUMER_NAME": "Ramesh"}))
        self.stored = {}
        self.patches = [
            mock.patch.object(uploads, "get_db", lambda: self.db),
            mock.patch.object(storage, "upload_bytes", lambda data, key, mime: self.stored.__setitem__(key, data)),
            mock.patch.object(activity, "record", mock.AsyncMock()),
        ]
        for p in self.patches:
            p.start()
        self.user = make_user("admin")

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def _stored(self, suffix):
        return self.stored[storage.customer_prefix(str(self.cid)) + suffix]

    def test_dcr_upload_is_stored_under_300_kb(self):
        res = run(uploads.upload_dcr(str(self.cid), _File(_scanned_pdf()), self.user))
        data = self._stored(uploads.DCR_UPLOAD_KEY)
        self.assertLessEqual(len(data), LIMIT)
        self.assertEqual(res["data"]["size"], len(data))
        self.assertIn("KB", res["message"])

    def test_np_stamp_upload_leaves_room_for_the_agreement(self):
        run(uploads.upload_np_stamp(str(self.cid), _File(_scanned_pdf(pages=1)), self.user))
        self.assertLessEqual(len(self._stored(uploads.NP_STAMP_UPLOAD_KEY)), compress.NP_STAMP_MAX_BYTES)

    def test_installation_photo_upload_is_a_pdf_under_300_kb(self):
        run(uploads.upload_installation(str(self.cid), _File(_noisy_jpeg(4000, 3000)), self.user))
        data = self._stored(uploads.INSTALLATION_UPLOAD_KEY)
        self.assertTrue(data.startswith(b"%PDF"))
        self.assertLessEqual(len(data), LIMIT)
        c = run(self.db.customers.find_one({"_id": self.cid}))
        self.assertTrue(c.get("uploads", {}).get("installation") or c.get("uploads.installation"))

    def test_dcr_must_be_a_pdf(self):
        with self.assertRaises(HTTPException) as e:
            run(uploads.upload_dcr(str(self.cid), _File(b"not a pdf"), self.user))
        self.assertEqual(e.exception.status_code, 400)


class GeneratedDocumentTests(unittest.TestCase):
    def test_aadhaar_document_with_full_size_photos_fits(self):
        """Even a full phone photo embedded as it is (e.g. by the Word engine)
        comes out under 300 KB, still one page with the photos on it."""
        from app.services import doc_generation as dg
        from docgen_test import SAMPLE_CUSTOMER
        import tempfile
        from pathlib import Path
        tmp = Path(tempfile.mkdtemp())
        photo = tmp / "a.jpg"
        photo.write_bytes(_noisy_jpeg(3000, 2000))
        data, _ = dg.fill_pdf_document("Aadhar", SAMPLE_CUSTOMER, {"aadhar_front": photo, "aadhar_back": photo})
        self.assertGreater(len(data), LIMIT)
        out = compress.fit_pdf_under(data)
        self.assertLessEqual(len(out), LIMIT)
        doc = fitz.open(stream=out, filetype="pdf")
        self.assertEqual(len(doc[0].get_image_info()), 2 + 1)   # both photos + the vendor stamp


if __name__ == "__main__":
    unittest.main()
