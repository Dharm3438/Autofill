"""
The signed set built in the office (Customers page -> Documents,
services/office_docs.py). Run from backend/:

    python -m unittest tests.test_office_docs -v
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
from fastapi import BackgroundTasks, HTTPException  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

from app.core import database  # noqa: E402
from app.routers import agreement, customers, documents, office_docs, signing, uploads  # noqa: E402
from app.services import activity, storage  # noqa: E402
from app.services import doc_generation as dg  # noqa: E402
from app.services import workers  # noqa: E402
from app.models.installation import default_installation_steps  # noqa: E402

from docgen_test import SAMPLE_CUSTOMER  # noqa: E402
from test_agreement import Missing, one_page, signature_url  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402


def photo_url(color):
    out = io.BytesIO()
    img = Image.new("RGB", (800, 500), color)
    ImageDraw.Draw(img).rectangle([50, 50, 300, 300], fill="black")
    img.save(out, "JPEG")
    return "data:image/jpeg;base64," + base64.b64encode(out.getvalue()).decode()


class OfficeDocsTest(unittest.TestCase):
    def setUp(self):
        raw = mongomock.MongoClient().db
        self.db = type("DB", (), {n: _Coll(raw[n]) for n in ("customers", "signing_submissions", "catalog_items")})()
        self.raw, self.subs = raw.customers, raw.signing_submissions
        self.db.signing_submissions.insert_one = mock.AsyncMock(side_effect=self.subs.insert_one)
        self.user = make_user("documents")
        self.files = {}
        workers.forget_workers()

        def download(key):
            if key not in self.files:
                raise Missing()
            return self.files[key]

        def upload_file(path, key, *a, **kw):
            with open(path, "rb") as f:
                self.files[key] = f.read()
        self.log = mock.AsyncMock()
        for target, name, new in (
                *((m, "get_db", lambda: self.db) for m in
                  (agreement, documents, office_docs, signing, uploads, database)),
                (activity, "record", self.log),
                (storage, "upload_bytes", lambda d, k, *a, **kw: self.files.__setitem__(k, d)),
                (storage, "upload_file", upload_file),
                (storage, "download_bytes", download),
                (storage, "list_objects", lambda p: [{"key": k, "name": k.rsplit("/", 1)[-1], "size": len(v)}
                                                     for k, v in self.files.items() if k.startswith(p)]),
                (storage, "object_exists", lambda k: k in self.files),
                (storage, "delete_keys", lambda ks: [self.files.pop(k, None) for k in ks]),
                (storage, "presigned_url", lambda key, *a, **kw: key)):
            p = mock.patch.object(target, name, new)
            p.start()
            self.addCleanup(p.stop)
        self.addCleanup(workers.forget_workers)

    def add(self, **over):
        steps = [{**s, "status": "done", "completed_date": SAMPLE_CUSTOMER["INSTALLATION_DATE"]}
                 if s["key"] in ("inverter", "panels") else s for s in default_installation_steps()]
        doc = {**SAMPLE_CUSTOMER, "CONSUMER_PHONE": "9876543210", "installation_steps": steps, **over}
        doc["_id"] = ObjectId()
        self.raw.insert_one(doc)
        return str(doc["_id"])

    def get(self, cid):
        return self.raw.find_one({"_id": ObjectId(cid)})

    def set(self, cid, **values):
        self.raw.update_one({"_id": ObjectId(cid)}, {"$set": values})

    def state(self, cid):
        return run(office_docs.get_office_docs(cid, self.user))["data"]

    def sign(self, cid):
        run(agreement.save_signature(cid, agreement.SignatureBody(image=signature_url()), self.user))

    def stamp(self, cid):
        run(uploads.upload_np_stamp(cid, mock.Mock(read=mock.AsyncMock(return_value=one_page("STAMP PAPER"))), self.user))

    def aadhaar(self, cid, side, color="orange"):
        run(office_docs.save_aadhaar(cid, side, office_docs.PhotoBody(image=photo_url(color)), self.user))

    def fill(self, cid):
        self.sign(cid)
        self.stamp(cid)
        self.aadhaar(cid, "front")
        self.aadhaar(cid, "back", "green")

    def build(self, cid, agreed=True):
        tasks = BackgroundTasks()
        res = run(office_docs.build_documents(cid, office_docs.BuildBody(agreed=agreed), tasks, self.user))
        run(tasks())
        return res

    def generate(self, cid):
        tasks = BackgroundTasks()
        run(documents.generate_documents(cid, tasks, self.user))
        run(tasks())

    def submit_link(self, cid):
        self.subs.insert_one({"token": "tok", "customer_id": cid, "otp_verified": True})
        body = signing.SubmitBody(signature=signature_url(), aadhar_front=photo_url("purple"), aadhar_back=photo_url("pink"))
        tasks = BackgroundTasks()
        run(signing.submit_signing("tok", body, tasks))
        run(tasks())

    def refused(self, coro):
        with self.assertRaises(HTTPException) as e:
            run(coro)
        return e.exception

    def images(self, cid, ending):
        key = next(k for k in self.files if k.endswith(ending) and "/uploads/" not in k)
        doc = fitz.open(stream=self.files[key], filetype="pdf")
        return sum(len(p.get_images()) for p in doc)

    def agreement_file(self, cid):
        data = run(documents.download_links(cid, self.user))["data"]
        return data, [f for f in data["files"] if f["name"].endswith("_NP_Agreement.pdf")]

    def test_what_is_still_needed(self):
        cid = self.add(CONSUMER_APP_NO=None)
        self.assertEqual(self.state(cid)["still_needs"][1:], [
            "Stamped page 1 of the agreement", "Signature", "Aadhaar front photo", "Aadhaar back photo"])
        self.fill(cid)
        self.assertEqual(len(self.state(cid)["still_needs"]), 1)      # the application number
        err = self.refused(office_docs.build_documents(cid, office_docs.BuildBody(agreed=True), BackgroundTasks(), self.user))
        self.assertEqual(err.status_code, 422)
        self.assertNotIn("doc_status", self.get(cid))

    def test_the_customers_agreement_is_asked_once_per_signature(self):
        cid = self.add()
        self.fill(cid)
        err = self.refused(office_docs.build_documents(cid, office_docs.BuildBody(), BackgroundTasks(), self.user))
        self.assertIn("agreed", err.detail)
        self.build(cid)
        self.assertEqual(self.get(cid)["office_signing"]["by"], str(self.user["_id"]))
        self.assertIn("office_signature_agreed", [c.args[0] for c in self.log.await_args_list])
        self.set(cid, SOLAR_CAPACITY=4.4)
        self.build(cid, agreed=False)                                # same signature: not asked again
        self.sign(cid)
        self.refused(office_docs.build_documents(cid, office_docs.BuildBody(), BackgroundTasks(), self.user))

    def test_build_makes_the_whole_signed_set(self):
        cid = self.add()
        self.fill(cid)
        self.build(cid)
        c = self.get(cid)
        self.assertEqual((c["signing_status"], c["signed_by"], c["doc_status"]), ("signed", "office", "complete"))
        self.assertGreaterEqual(self.images(cid, "_WCR_Aadhar.pdf"), 4)
        data, np = self.agreement_file(cid)
        self.assertTrue(data["signed"])
        self.assertEqual(len(np), 1)
        self.assertTrue(np[0]["stamp_url"])                          # stamped page in front of the signed rest
        self.assertEqual(self.images(cid, "_NP_Agreement.pdf"), 2)   # our stamp and the signature
        step = next(s for s in c["installation_steps"] if s["key"] == "document_upload")
        self.assertEqual(step["status"], "done")

    def test_a_change_asks_to_build_again(self):
        cid = self.add()
        self.fill(cid)
        self.build(cid)
        changed = lambda: customers.customer_to_out(self.get(cid), self.user)["docs_changed"]  # noqa: E731
        self.assertEqual(changed(), [])
        self.set(cid, AGREEMENT_SYSTEM_COST=123456)
        self.assertEqual(len(changed()), 1)
        self.build(cid)
        self.assertEqual(changed(), [])
        self.aadhaar(cid, "back", "red")
        self.assertEqual(changed(), ["Aadhaar back photo"])
        self.assertEqual(self.get(cid)["signing_status"], "signed")  # the made set still stands
        self.build(cid)
        self.assertEqual(changed(), [])

    def test_the_signing_link_replaces_what_the_office_added(self):
        cid = self.add()
        self.fill(cid)
        self.build(cid)
        self.submit_link(cid)
        c = self.get(cid)
        self.assertEqual((c["signing_status"], c["signed_by"]), ("signed", "customer"))
        s = self.state(cid)
        prefix = storage.customer_prefix(cid)
        self.assertEqual(s["signature"]["url"], prefix + dg.SIGNATURE_KEY)
        self.assertEqual(s["aadhaar"]["front"]["url"], prefix + dg.AADHAR_FRONT_KEY)
        self.assertTrue(s["signature"]["from_link"] and s["agreed"])
        self.assertEqual(s["row"]["docs_changed"], [])
        state = run(agreement.get_agreement(cid, self.user))["data"]
        self.assertTrue(state["signature"]["from_link"])             # the agreement too
        for coro in (agreement.save_signature(cid, agreement.SignatureBody(image=signature_url()), self.user),
                     office_docs.save_aadhaar(cid, "front", office_docs.PhotoBody(image=photo_url("red")), self.user)):
            self.assertEqual(self.refused(coro).status_code, 409)
        front = self.files[prefix + dg.AADHAR_FRONT_KEY]
        self.set(cid, SOLAR_CAPACITY=5.5)
        self.build(cid, agreed=False)                                # made again with the link's own
        self.assertEqual(self.files[prefix + dg.AADHAR_FRONT_KEY], front)
        self.assertEqual(self.get(cid)["signed_by"], "customer")

    def test_customers_signed_before_this_keep_their_link_signature(self):
        cid = self.add(signing_status="signed", agreement_signature={"at": "2026-12-20"})
        self.assertTrue(self.state(cid)["signature"]["from_link"])

    def test_the_link_waits_while_the_office_builds(self):
        cid = self.add()
        self.fill(cid)
        run(office_docs.build_documents(cid, office_docs.BuildBody(agreed=True), BackgroundTasks(), self.user))
        self.subs.insert_one({"token": "tok", "customer_id": cid, "otp_verified": True})
        body = signing.SubmitBody(signature=signature_url(), aadhar_front=photo_url("red"), aadhar_back=photo_url("red"))
        self.assertEqual(self.refused(signing.submit_signing("tok", body, BackgroundTasks())).status_code, 409)
        self.assertNotIn("submitting_at", self.subs.find_one({"token": "tok"}))   # can be sent again
        self.assertEqual(self.refused(office_docs.build_documents(
            cid, office_docs.BuildBody(agreed=True), BackgroundTasks(), self.user)).status_code, 409)

    def test_the_office_waits_while_the_customer_submits(self):
        from datetime import datetime, timezone
        cid = self.add()
        self.fill(cid)
        self.subs.insert_one({"token": "tok", "customer_id": cid, "submitting_at": datetime.now(timezone.utc).isoformat()})
        err = self.refused(office_docs.build_documents(cid, office_docs.BuildBody(agreed=True), BackgroundTasks(), self.user))
        self.assertIn("signing on the link", err.detail)

    def test_unsigned_documents_are_never_downloaded(self):
        cid = self.add()
        self.aadhaar(cid, "front")
        self.generate(cid)
        self.assertEqual(self.images(cid, "_WCR_Aadhar.pdf"), 2)     # our stamps only: no Aadhaar on unsigned copies
        self.assertEqual(self.refused(documents.download_links(cid, self.user)).status_code, 409)
        self.stamp(cid)
        self.sign(cid)                                               # the agreement alone is ready: still not the set
        self.assertEqual(self.refused(documents.download_links(cid, self.user)).status_code, 409)
        self.assertEqual(self.refused(documents.download_zip(cid, self.user)).status_code, 409)

    def test_signature_of_built_documents_is_replaced_not_removed(self):
        cid = self.add()
        self.fill(cid)
        self.build(cid)
        self.assertEqual(self.refused(agreement.remove_signature(cid, self.user)).status_code, 409)

    def test_a_failed_first_build_is_not_signed(self):
        cid = self.add()
        self.fill(cid)
        with mock.patch.object(dg, "generate_for_customer", mock.AsyncMock(side_effect=RuntimeError("x"))):
            self.build(cid)
        c = customers.customer_to_out(self.get(cid), self.user)
        self.assertEqual((c["signing_status"], c["doc_status"]), ("incomplete", "failed"))
        self.build(cid)
        self.assertEqual(self.get(cid)["signing_status"], "signed")

    def test_link_makes_documents_that_were_never_made(self):
        cid = self.add()
        self.stamp(cid)
        started = []
        with mock.patch.object(signing, "_start_background", started.append):
            err = self.refused(signing.create_signing_link(cid, self.user))
            self.assertTrue(err.detail["refreshing"])
            run(started.pop())
            self.assertTrue(run(signing.create_signing_link(cid, self.user))["data"]["token"])
            self.set(cid, SOLAR_CAPACITY=4.4)                        # changed since: made again first
            self.assertTrue(self.refused(signing.create_signing_link(cid, self.user)).detail["refreshing"])
            with mock.patch.object(dg, "generate_for_customer", mock.AsyncMock(side_effect=RuntimeError("x"))):
                run(started.pop())
            self.assertEqual(self.refused(signing.create_signing_link(cid, self.user)).status_code, 400)
            self.assertEqual(started, [])                            # a failed run isn't repeated by itself

    def test_link_waits_for_missing_details(self):
        cid = self.add(CONSUMER_APP_NO=None)
        self.stamp(cid)
        self.assertEqual(self.refused(signing.create_signing_link(cid, self.user)).status_code, 400)

    def test_commercial_is_built_without_the_agreement(self):
        cid = self.add(INSTALLATION_TYPE="Commercial", AGREEMENT_SYSTEM_COST=None)
        self.sign(cid)
        self.aadhaar(cid, "front")
        self.aadhaar(cid, "back", "green")
        state = self.state(cid)
        self.assertEqual((state["missing_fields"], state["still_needs"]), ([], []))
        self.assertTrue(state["agreement"]["optional"])
        self.build(cid)
        self.assertEqual(self.get(cid)["signing_status"], "signed")
        self.assertFalse([k for k in self.files if "NP_Agreement" in k])
        data, np = self.agreement_file(cid)
        self.assertEqual(np, [])
        self.assertTrue(data["files"])
        self.assertEqual(self.state(cid)["row"]["docs_changed"], [])

        # The stamped page came after all: the agreement joins the set.
        self.stamp(cid)
        self.assertEqual(self.state(cid)["row"]["docs_changed"], ["Agreement"])
        self.assertEqual(run(documents.get_doc_status(cid, self.user))["data"]["docs_changed"], ["Agreement"])
        self.assertEqual(self.state(cid)["still_needs"], ["Agreement System Cost"])
        self.set(cid, AGREEMENT_SYSTEM_COST=200000)
        self.build(cid)
        self.assertEqual(self.state(cid)["row"]["docs_changed"], [])
        self.assertTrue(self.agreement_file(cid)[1][0]["stamp_url"])

        # Removed again: made without it, and the old file goes.
        run(uploads.delete_upload(cid, "np_stamp", self.user))
        self.assertEqual(self.state(cid)["row"]["docs_changed"], ["Agreement"])
        self.build(cid)
        self.assertEqual(self.agreement_file(cid)[1], [])

    def test_commercial_link_needs_no_stamped_page(self):
        cid = self.add(INSTALLATION_TYPE="Commercial", AGREEMENT_SYSTEM_COST=None)
        started = []
        with mock.patch.object(signing, "_start_background", started.append):
            self.assertTrue(self.refused(signing.create_signing_link(cid, self.user)).detail["refreshing"])
            run(started.pop())
            self.assertNotIn("docs_held", self.get(cid))
            self.assertTrue(run(signing.create_signing_link(cid, self.user))["data"]["token"])
        self.submit_link(cid)
        self.assertEqual(self.get(cid)["signing_status"], "signed")
        self.assertEqual(self.agreement_file(cid)[1], [])

    def test_only_commercial_may_leave_the_agreement_out(self):
        for kind in ("Residential", None):
            cid = self.add(INSTALLATION_TYPE=kind)
            self.assertIn("Stamped page 1 of the agreement", self.state(cid)["still_needs"])
            self.assertIn("Stamped", self.refused(signing.create_signing_link(cid, self.user)).detail)

    def test_answers_never_carry_the_internal_fields(self):
        cid = self.add()
        self.fill(cid)
        self.build(cid)
        out = customers.customer_to_out(self.get(cid), self.user)
        for f in ("docs_values", "office_aadhaar", "office_signing", "link_signed_at"):
            self.assertNotIn(f, out)
        self.assertEqual(out["signed_by"], "office")
        self.assertNotIn("docs_changed", customers.customer_to_out(self.get(cid), make_user("data_entry")))
        status = run(documents.get_doc_status(cid, self.user))["data"]
        self.assertEqual((status["docs_changed"], status["signed_by"]), ([], "office"))


if __name__ == "__main__":
    unittest.main()
