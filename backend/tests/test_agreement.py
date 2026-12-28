"""
The NP Agreement on its own (Customers page → Agreement). Run from backend/:

    python -m unittest tests.test_agreement -v
"""
import base64
import io
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

import fitz  # noqa: E402
import mongomock  # noqa: E402
from bson import ObjectId  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

from app.routers import agreement as router  # noqa: E402
from app.routers import customers as customers_router  # noqa: E402
from app.routers import uploads  # noqa: E402
from app.services import activity, storage  # noqa: E402
from app.services import agreement as ag  # noqa: E402
from app.services import doc_generation as dg  # noqa: E402

from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402


class Missing(Exception):
    response = {"Error": {"Code": "NoSuchKey"}}


def signature_url(blank=False):
    img = Image.new("RGB", (300, 120), "white")
    if not blank:
        ImageDraw.Draw(img).line([(20, 90), (90, 20), (160, 100), (280, 30)], fill="navy", width=6)
    out = io.BytesIO()
    img.save(out, "PNG")
    return "data:image/png;base64," + base64.b64encode(out.getvalue()).decode()


def one_page(text):
    doc = fitz.open()
    doc.new_page().insert_text((72, 72), text)
    return doc.tobytes()


# Only what the agreement prints: no app number, email, Aadhaar, address or serial.
CUSTOMER = {
    "CONSUMER_NAME": "Test Customer", "CONSUMER_NO": "111122223333", "CONSUMER_APP_DATE": "2026-12-01",
    "DISCOM_REGISTERED_OFFICE": "Pachora", "AGREEMENT_SYSTEM_COST": 190000, "SOLAR_CAPACITY": 3.3,
    "INVERTER_MAKE": "Growatt", "INVERTER_CAPACITY": 3.0, "PANEL_COMPANY": "Waaree", "PANEL_WATT": 550,
    "NO_OF_PANEL": 6, "SYSTEM_COST": 215000, "SUBSIDY_APP_DATE": "2026-11-20", "INSTALLATION_CITY": "Bhadgaon",
}


class AgreementTest(unittest.TestCase):
    def setUp(self):
        raw = mongomock.MongoClient().db
        self.db = type("DB", (), {"customers": _Coll(raw.customers)})()
        self.raw = raw.customers
        self.user = make_user("documents")
        self.files = {}

        def download(key):
            if key not in self.files:
                raise Missing()
            return self.files[key]
        self.log = mock.AsyncMock()
        for p in (mock.patch.object(router, "get_db", lambda: self.db),
                  mock.patch.object(uploads, "get_db", lambda: self.db),
                  mock.patch.object(activity, "record", self.log),
                  mock.patch.object(storage, "upload_bytes", lambda d, k, *a, **kw: self.files.__setitem__(k, d)),
                  mock.patch.object(storage, "download_bytes", download),
                  mock.patch.object(storage, "delete_keys", lambda ks: [self.files.pop(k, None) for k in ks]),
                  mock.patch.object(storage, "presigned_url", lambda key, *a, **kw: key)):
            p.start()
            self.addCleanup(p.stop)

    def add(self, **over):
        cid = self.raw.insert_one({"_id": ObjectId(), **CUSTOMER, **over}).inserted_id
        return str(cid)

    def make(self, cid, part="complete"):
        data = run(router.make_agreement(cid, router.PdfBody(part=part), self.user))["data"]
        return data, fitz.open(stream=self.files[data["url"]], filetype="pdf")

    def sign(self, cid):
        run(router.save_signature(cid, router.SignatureBody(image=signature_url()), self.user))

    def stamp(self, cid, raw=None):
        async def read():
            return raw or one_page("STAMP PAPER")
        run(uploads.upload_np_stamp(cid, mock.Mock(read=read), self.user))

    def set(self, cid, **values):
        self.raw.update_one({"_id": ObjectId(cid)}, {"$set": values})

    def changed(self, cid):
        return [f["key"] for f in run(router.get_agreement(cid, self.user))["data"]["changed_since_print"]]

    def refused(self, coro):
        with self.assertRaises(HTTPException) as e:
            run(coro)
        return e.exception

    def test_fields_cover_everything_the_templates_print(self):
        need = dg.required_fields_by_document()
        printed = (need[ag.FIRST_PAGE] | need[ag.REST]) - {"TOTAL_PANEL_CAPACITY"}
        self.assertLessEqual(printed, set(ag.AGREEMENT_FIELDS))

    def test_page_1_is_one_page_and_never_waits_for_the_cost(self):
        cid = self.add(AGREEMENT_SYSTEM_COST=None, PANEL_WATT=None)
        data, pdf = self.make(cid, "first_page")
        self.assertEqual(data["name"], "Test Customer_NP_Agreement_Page_1.pdf")
        self.assertEqual(len(pdf), 1)
        text = pdf[0].get_text()
        for value in ("Test Customer", "111122223333", "01-12-2026", "Pachora"):
            self.assertIn(value, text)
        self.assertNotIn("${", text)
        self.assertTrue(data["state"]["printed_at"])

    def test_page_1_waits_for_its_own_details(self):
        err = self.refused(router.make_agreement(
            self.add(CONSUMER_APP_DATE=None, AGREEMENT_SYSTEM_COST=None), router.PdfBody(part="first_page"), self.user))
        self.assertEqual([f["key"] for f in err.detail["missing_fields"]], ["CONSUMER_APP_DATE"])

    def test_blank_details_are_asked_for_never_filled(self):
        cid = self.add(AGREEMENT_SYSTEM_COST=None, CONSUMER_APP_DATE=None, DISCOM_REGISTERED_OFFICE=None)
        state = run(router.get_agreement(cid, self.user))["data"]
        blank = ["CONSUMER_APP_DATE", "DISCOM_REGISTERED_OFFICE", "AGREEMENT_SYSTEM_COST"]
        self.assertEqual([f["key"] for f in state["missing_fields"]], blank)
        self.assertEqual([f["key"] for f in state["fields"] if f["value"] is None], blank)
        self.assertEqual(self.refused(router.make_agreement(cid, router.PdfBody(part="complete"), self.user)).status_code, 422)
        self.assertIsNone(self.raw.find_one({"_id": ObjectId(cid)})["CONSUMER_APP_DATE"])

    def test_complete_needs_the_stamped_page_and_the_signature(self):
        body = router.PdfBody(part="complete")
        cid = self.add()
        err = self.refused(router.make_agreement(cid, body, self.user))
        self.assertEqual((err.status_code, err.detail), (400, "Add the stamped page 1 and the customer's signature first."))
        self.sign(cid)
        self.assertEqual(self.refused(router.make_agreement(cid, body, self.user)).detail, "Add the stamped page 1 first.")
        other = self.add()
        self.stamp(other)
        self.assertEqual(self.refused(router.make_agreement(other, body, self.user)).detail, "Add the customer's signature first.")

    def test_complete_agreement(self):
        cid = self.add()
        self.stamp(cid)
        self.sign(cid)
        data, pdf = self.make(cid)
        self.assertEqual(data["name"], "Test Customer_NP_Agreement_Signed.pdf")
        self.assertEqual(len(pdf), 6)
        self.assertIn("STAMP PAPER", pdf[0].get_text())
        self.assertEqual(len(pdf[-1].get_images()), 2)       # our stamp and the signature
        text = "".join(p.get_text() for p in pdf)
        self.assertIn("1,90,000", text)
        self.assertNotIn("2,15,000", text)   # the real price never prints
        self.assertNotIn("${", text)
        self.assertLessEqual(len(self.files[data["url"]]), 300 * 1024)
        # The customer is not "Signed": the other documents carry no signature.
        self.assertNotIn("signing_status", self.raw.find_one({"_id": ObjectId(cid)}))

    def test_stamped_page_may_be_a_photo(self):
        cid = self.add()
        self.stamp(cid, base64.b64decode(signature_url().split(",")[1]))
        stored = self.files[storage.customer_prefix(cid) + dg.NP_STAMP_UPLOAD_KEY]
        self.assertEqual(len(fitz.open(stream=stored, filetype="pdf")), 1)
        self.assertEqual(self.refused(uploads.upload_np_stamp(
            cid, mock.Mock(read=mock.AsyncMock(return_value=b"hello")), self.user)).status_code, 400)

    def test_only_page_1_of_a_longer_upload_is_kept(self):
        whole = fitz.open()
        for text in ("STAMP PAPER", "OLD PAGE 2", "OLD PAGE 3"):
            whole.new_page().insert_text((72, 72), text)
        whole = whole.tobytes()
        cid = self.add()
        self.sign(cid)
        key = storage.customer_prefix(cid) + dg.NP_STAMP_UPLOAD_KEY
        res = run(uploads.upload_np_stamp(cid, mock.Mock(read=mock.AsyncMock(return_value=whole)), self.user))
        self.assertIn("only page 1 was kept", res["message"])
        self.assertEqual(len(fitz.open(stream=self.files[key], filetype="pdf")), 1)
        self.files[key] = whole          # stored in full before uploads were cut
        _, pdf = self.make(cid)
        self.assertEqual(len(pdf), 6)
        self.assertIn("STAMP PAPER", pdf[0].get_text())
        self.assertNotIn("OLD PAGE", "".join(p.get_text() for p in pdf))
        merged = fitz.open(stream=dg.merge_pdf_front(whole, one_page("REST")), filetype="pdf")
        self.assertEqual([p.get_text().strip() for p in merged], ["STAMP PAPER", "REST"])

    def test_a_locked_or_broken_pdf_is_refused(self):
        doc = fitz.open()
        doc.new_page()
        locked = doc.tobytes(encryption=fitz.PDF_ENCRYPT_AES_256, user_pw="x", owner_pw="y")
        err = self.refused(uploads.upload_np_stamp(
            self.add(), mock.Mock(read=mock.AsyncMock(return_value=locked)), self.user))
        self.assertEqual(err.status_code, 400)
        self.assertIn("password", err.detail)

    def test_a_change_after_printing_asks_for_a_new_page_1(self):
        cid = self.add()
        self.assertEqual(self.changed(cid), [])
        self.make(cid, "first_page")
        self.set(cid, AGREEMENT_SYSTEM_COST=200000)          # not on page 1
        self.assertEqual(self.changed(cid), [])
        self.set(cid, DISCOM_REGISTERED_OFFICE="Chalisgaon")
        self.assertEqual(self.changed(cid), ["DISCOM_REGISTERED_OFFICE"])
        self.stamp(cid)                                      # the old paper comes back
        self.assertEqual(self.changed(cid), ["DISCOM_REGISTERED_OFFICE"])
        self.make(cid, "first_page")                         # printed again, old upload still there
        self.assertEqual(self.changed(cid), ["DISCOM_REGISTERED_OFFICE"])
        self.stamp(cid)
        self.assertEqual(self.changed(cid), [])

    def test_customer_answers_count_blank_details_only(self):
        cid = self.add(AGREEMENT_SYSTEM_COST=None)
        self.make(cid, "first_page")
        c = self.raw.find_one({"_id": ObjectId(cid)})
        out = customers_router.customer_to_out(c, self.user)
        self.assertEqual(out["agreement_missing"], 1)
        self.assertNotIn("agreement_page", out)
        self.assertFalse(out["agreement_reprint"])
        self.assertTrue(customers_router.customer_to_out({**c, "CONSUMER_NO": "1"}, self.user)["agreement_reprint"])
        self.assertNotIn("agreement_page", customers_router._LIST_EXCLUDED)   # the list's badge needs it
        self.assertNotIn("agreement_missing", customers_router.customer_to_out(c, make_user("data_entry")))

    def test_blank_picture_is_refused(self):
        cid = self.add()
        for image in (signature_url(blank=True), "data:image/png;base64,xxxx", ""):
            err = self.refused(router.save_signature(cid, router.SignatureBody(image=image), self.user))
            self.assertEqual(err.status_code, 422)
        self.assertEqual(self.files, {})

    def test_signature_from_the_signing_link_is_used(self):
        cid = self.add(signing_status="signed")
        raw = base64.b64decode(signature_url().split(",")[1])
        self.files[storage.customer_prefix(cid) + dg.SIGNATURE_KEY] = raw
        self.assertTrue(run(router.get_agreement(cid, self.user))["data"]["signature"]["from_link"])
        self.stamp(cid)
        self.assertEqual(len(self.make(cid)[1]), 6)

    def test_remove_signature(self):
        cid = self.add()
        self.sign(cid)
        self.assertIsNone(run(router.remove_signature(cid, self.user))["data"]["signature"])
        self.assertEqual(self.files, {})

    def test_never_part_of_the_bundle(self):
        prefix = "customers/x/"
        objects = [{"key": prefix + k, "name": k.rsplit("/", 1)[-1], "size": 1}
                   for k in (dg.AGREEMENT_SIGNED_KEY, dg.AGREEMENT_PRINT_KEY, dg.AGREEMENT_SIGNATURE_KEY)]
        self.assertEqual(dg.bundle_plan(prefix, objects), ([], None))
        self.assertEqual(dg.generated_pdf_keys(prefix, objects), [])


if __name__ == "__main__":
    unittest.main()
