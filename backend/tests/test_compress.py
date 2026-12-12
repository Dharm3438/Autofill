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


def _portal_dcr(pages=3) -> bytes:
    """Like the government portal's DCR: text, a big transparent logo shown
    small, and a transparent watermark tiled down every page."""
    logo = Image.effect_noise((2400, 2400), 60).convert("RGBA")
    logo.putalpha(Image.effect_noise((2400, 2400), 90).convert("L"))
    wm = Image.effect_noise((320, 2400), 80).convert("RGBA")
    wm.putalpha(Image.effect_noise((320, 2400), 40).convert("L"))
    streams = []
    for img in (logo, wm):
        buf = io.BytesIO()
        img.save(buf, "PNG")
        streams.append(buf.getvalue())
    doc = fitz.open()
    for i in range(pages):
        page = doc.new_page()
        page.insert_image(fitz.Rect(0, 0, 100, 792), stream=streams[1])
        page.insert_image(fitz.Rect(500, 36, 572, 108), stream=streams[0])
        page.insert_text((72, 200), f"DCR certificate page {i + 1}", fontsize=14)
    data = doc.tobytes(garbage=4, deflate=True)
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

    def test_portal_dcr_with_transparent_images_fits(self):
        # The portal's DCR: a huge logo shown an inch wide and a page-tall
        # digit watermark, both with a transparency mask. These used to be
        # skipped, so the DCR stayed 600 KB - 1 MB.
        data = _portal_dcr()
        self.assertGreater(len(data), LIMIT)
        out = compress.fit_pdf_under(data)
        self.assertLessEqual(len(out), LIMIT)
        before, after = fitz.open(stream=data), fitz.open(stream=out)
        self.assertEqual(len(after), len(before))
        for a, b in zip(before, after):
            self.assertEqual(a.get_text(), b.get_text())
            for info in b.get_images(full=True):
                self.assertTrue(info[1], "the image lost its transparency mask")
        # Still drawn where it was, and the see-through background kept.
        page = after[0]
        self.assertEqual(len(page.get_images()), 2)
        pix = page.get_pixmap(clip=fitz.Rect(300, 300, 310, 310))
        self.assertEqual(pix.pixel(5, 5), (255, 255, 255))

    def test_grey_image_is_stored_as_one_channel(self):
        doc = fitz.open()
        grey = Image.effect_noise((1500, 1500), 60).convert("RGB")
        buf = io.BytesIO()
        grey.save(buf, "PNG")
        doc.new_page().insert_image(fitz.Rect(36, 36, 300, 300), stream=buf.getvalue())
        data = doc.tobytes()
        doc.close()
        out = compress.fit_pdf_under(data, 200 * 1024)
        self.assertLessEqual(len(out), 200 * 1024)
        after = fitz.open(stream=out)
        xref = after[0].get_images()[0][0]
        self.assertIn("/DeviceGray", after.xref_object(xref))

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


class BudgetTests(unittest.TestCase):
    def test_stamp_and_agreement_together_fit_300_kb(self):
        from app.services.doc_generation import pdf_budget
        self.assertEqual(pdf_budget("RAM_NP_Agreement.pdf") + pdf_budget("np_first_page_stamped.pdf"), LIMIT)
        self.assertEqual(pdf_budget("RAM_NP_Agreement.pdf") + pdf_budget("RAM_NP_Agreement_First_Page.pdf"), LIMIT)
        self.assertEqual(pdf_budget("dcr.pdf"), LIMIT)
        self.assertEqual(pdf_budget("RAM_WCR_Aadhar.pdf"), LIMIT)

    def test_shrink_script_picks_only_pdfs_over_their_budget(self):
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
        from shrink_stored_docs import over_budget
        from app.services.doc_generation import pdf_budget
        objs = [
            {"key": "customers/a/uploads/dcr.pdf", "name": "dcr.pdf", "size": 700 * 1024},
            {"key": "customers/a/uploads/installation.pdf", "name": "installation.pdf", "size": 120 * 1024},
            {"key": "customers/a/RAM_NP_Agreement.pdf", "name": "RAM_NP_Agreement.pdf", "size": 250 * 1024},
            {"key": "customers/a/aadhar_back.jpg", "name": "aadhar_back.jpg", "size": 900 * 1024},
        ]
        self.assertEqual([o["key"] for o in over_budget(objs, pdf_budget)],
                         ["customers/a/uploads/dcr.pdf", "customers/a/RAM_NP_Agreement.pdf"])
