"""
Release order (Customers page) and the zones filled from the portal's
subdivision. Run from backend/:

    python -m unittest tests.test_release_order -v
"""
import io
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

import mongomock  # noqa: E402
from bson import ObjectId  # noqa: E402
from fastapi import HTTPException, UploadFile  # noqa: E402
from PIL import Image  # noqa: E402

from app.core.localtime import local_today  # noqa: E402
from app.core.permissions import P, ROLE_PERMISSIONS  # noqa: E402
from app.routers import release_order as router  # noqa: E402
from app.routers.customers import customer_to_out  # noqa: E402
from app.services import activity, storage  # noqa: E402
from app.services import release_order as ro  # noqa: E402
from app.services.workers import forget_workers  # noqa: E402
from app.services.zones import fill_zones, subdivision_text  # noqa: E402

from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll as _Base  # noqa: E402

CUSTOMER = {
    "CONSUMER_NAME": "TEST CUSTOMER", "CONSUMER_NO": "111122223333", "CONSUMER_ADDRESS": "HIRAPUR ROAD, CHALISGAON -424101",
    "CONSUMER_APP_NO": "87654321", "SOLAR_CAPACITY": 3.6, "INSTALLATION_CITY": "Chalisgaon", "ZONE": "U2",
    "portal": {"sub_division": "Chalisgaon U"},
}


class _Coll(_Base):
    async def update_many(self, q, u):
        return self.c.update_many(q, u)


class MessageTest(unittest.TestCase):
    def test_lines(self):
        self.assertEqual(ro.message(CUSTOMER).split("\n"), [
            "*RELEASE ORDER*", "", "*Consumer No:* 111122223333", "*Subdivision:* Chalisgaon-U", "*Name:* TEST CUSTOMER",
            "*Address:* HIRAPUR ROAD, CHALISGAON", "*Application No:* 87654321", "*Solar Capacity:* 3 KW"])
        self.assertEqual(ro.missing(CUSTOMER), [])

    def test_blank_values_are_left_out_and_named(self):
        c = {**CUSTOMER, "CONSUMER_APP_NO": None}
        self.assertNotIn("None", ro.message(c))
        self.assertEqual(ro.missing(c), ["Application No"])

    def test_capacity_is_never_rounded_up(self):
        for kw, text in ((3, "3 KW"), (3.99, "3 KW"), (10.0, "10 KW"), (0.5, "0.5 KW")):
            self.assertEqual(ro.message({"SOLAR_CAPACITY": kw}).split("\n")[-1], f"*Solar Capacity:* {text}")

    def test_only_a_pin_at_the_end_is_dropped(self):
        for address, text in (("MAIN ROAD PIN CODE: 424 101.", "MAIN ROAD"), ("GAT NO 123456 PACHORA", "GAT NO 123456 PACHORA"),
                              ("PLOT 12", "PLOT 12")):
            self.assertEqual(ro.message({"CONSUMER_ADDRESS": address}).split("\n")[-1], f"*Address:* {text}")

    def test_subdivision(self):
        for customer, text in (
            ({"portal": {"sub_division": "Chalisgaon R-III"}, "INSTALLATION_CITY": "Bhadgaon"}, "Chalisgaon-R3"),
            ({"portal": {"sub_division": "Bhadgaon"}, "INSTALLATION_CITY": "Chalisgaon"}, "Bhadgaon"),
            ({"INSTALLATION_CITY": "Chalisgaon", "ZONE": "R1"}, "Chalisgaon-R1"),
            ({"INSTALLATION_CITY": "Parola", "portal": None}, "Parola"),
        ):
            self.assertEqual(subdivision_text(customer), text)


class RouteTest(unittest.TestCase):
    def setUp(self):
        db = mongomock.MongoClient().db
        self.raw, self.catalog = db.customers, db.catalog_items
        self.db = type("DB", (), {"customers": _Coll(self.raw), "catalog_items": _Coll(self.catalog)})()
        self.user = make_user("admin")
        self.files, self.log = {}, []
        forget_workers()   # kept in memory between tests
        self.addCleanup(forget_workers)

        async def record(action, *_a, **_k):
            self.log.append(action)
        for p in (mock.patch.object(router, "get_db", lambda: self.db),
                  mock.patch.object(activity, "record", record),
                  mock.patch.object(storage, "upload_bytes", lambda data, key, ct=None: self.files.update({key: data})),
                  mock.patch.object(storage, "presigned_url", lambda key, *_a, **_k: "https://r2/" + key)):
            p.start()
            self.addCleanup(p.stop)

    def add(self, **fields):
        return str(self.raw.insert_one({**CUSTOMER, **fields}).inserted_id)

    def get(self, cid):
        return run(router.get_release_order(cid, self.user))["data"]

    def test_photo_none_then_site_then_upload(self):
        cid = self.add()
        self.assertIsNone(self.get(cid)["photo"])
        self.raw.update_one({"_id": ObjectId(cid)}, {"$set": {"site.wiring.photos.gen_meter": {"bytes": 9}}})
        self.assertEqual(self.get(cid)["photo"]["source"], "site")
        out = io.BytesIO()
        Image.new("RGB", (3000, 2000), "grey").save(out, "PNG")
        out.seek(0)
        data = run(router.upload_photo(cid, UploadFile(file=out, filename="m.png"), self.user))["data"]
        self.assertEqual(data["photo"]["source"], "upload")
        stored = self.files[f"customers/{cid}/{router.PHOTO_KEY}"]
        self.assertEqual(max(Image.open(io.BytesIO(stored)).size), 1600)

    def test_photo_through_the_server(self):
        cid = self.add()
        with self.assertRaises(HTTPException) as e:
            run(router.get_photo(cid, self.user))
        self.assertEqual(e.exception.status_code, 404)
        self.raw.update_one({"_id": ObjectId(cid)}, {"$set": {"site.wiring.photos.gen_meter": {"bytes": 9}}})
        with mock.patch.object(storage, "download_bytes", lambda key: key.encode()):
            res = run(router.get_photo(cid, self.user))
        self.assertEqual((res.media_type, res.body), ("image/jpeg", f"customers/{cid}/site/wiring/gen_meter.jpg".encode()))

    def test_recipients_take_their_mobile_from_the_dealer_list(self):
        self.catalog.insert_many([
            {"type": "dealer", "key": "santosh gadia", "phone": "9000000001"},
            {"type": "worker", "key": "somnath chaudhary", "phone": "9000000002"}])
        self.assertEqual(self.get(self.add())["recipients"], [
            {"name": "Santosh Gadia", "phone": "9000000001"}, {"name": "Somnath Chaudhary", "phone": None},
            {"name": "Office", "phone": "9975701977"}])

    def test_sent_keeps_the_number(self):
        cid = self.add()
        run(router.mark_sent(cid, router.SentIn(what="both", phone="9000000001"), self.user))
        self.assertEqual(self.raw.find_one({"_id": ObjectId(cid)})["release_order"]["sent_to"], "9000000001")
        for bad in ("12345", "1234567890", "90000000011"):
            with self.assertRaises(ValueError):
                router.SentIn(what="both", phone=bad)

    def test_not_a_photo(self):
        cid = self.add()
        with self.assertRaises(HTTPException) as e:
            run(router.upload_photo(cid, UploadFile(file=io.BytesIO(b"hello"), filename="m.jpg"), self.user))
        self.assertEqual(e.exception.status_code, 400)
        self.assertEqual(self.files, {})

    def test_sent_without_a_photo(self):
        cid = self.add()
        run(router.mark_sent(cid, router.SentIn(what="message"), self.user))
        saved = self.raw.find_one({"_id": ObjectId(cid)})["release_order"]
        self.assertEqual(saved["sent_by"], str(self.user["_id"]))
        self.assertNotIn("photo_sent_at", saved)
        self.assertEqual(self.log[0], "release_order_sent")

    def rts(self, cid):
        steps = self.raw.find_one({"_id": ObjectId(cid)}).get("installation_steps") or []
        return next((s for s in steps if s["key"] == "rts_upload" and s["status"] == "done"), None)

    def test_sending_the_message_ticks_rts(self):
        self.catalog.insert_one({"type": "worker", "value": "Kiran", "key": "kiran", "tasks": ["dcr_rts"], "active": True})
        for what in ("message", "both"):   # without a photo, with one
            cid = self.add()
            self.assertTrue(run(router.mark_sent(cid, router.SentIn(what=what), self.user))["data"]["rts_ticked"])
            step = self.rts(cid)
            self.assertEqual((step["source"], step["completed_date"], step["performed_by"]),
                             ("release_order", local_today().isoformat(), "Kiran"))

    def test_the_photo_alone_does_not_tick_rts(self):
        cid = self.add()
        self.assertFalse(run(router.mark_sent(cid, router.SentIn(what="photo"), self.user))["data"]["rts_ticked"])
        self.assertIsNone(self.rts(cid))

    def test_rts_already_ticked_stays_as_it_is(self):
        cid = self.add(installation_steps=[{"key": "rts_upload", "status": "done", "completed_date": "2026-12-01",
                                            "performed_by": "Asha", "source": "manage"}])
        self.assertFalse(run(router.mark_sent(cid, router.SentIn(what="message"), self.user))["data"]["rts_ticked"])
        step = self.rts(cid)
        self.assertEqual((step["completed_date"], step["performed_by"], step["source"]), ("2026-12-01", "Asha", "manage"))

    def test_photo_and_message_together(self):
        cid = self.add()
        run(router.mark_sent(cid, router.SentIn(what="both"), self.user))
        saved = self.raw.find_one({"_id": ObjectId(cid)})["release_order"]
        self.assertEqual(saved["photo_sent_at"], saved["sent_at"])

    def test_admin_only(self):
        self.assertEqual([r for r, p in ROLE_PERMISSIONS.items() if P.RELEASE_ORDER_SEND in p], ["admin"])
        c = {**CUSTOMER, "_id": ObjectId(), "release_order": {"sent_at": "x"}}
        self.assertIn("release_order", customer_to_out(c, self.user))
        self.assertNotIn("release_order", customer_to_out(c, make_user("documents")))

    def test_fill_zones_only_where_blank(self):
        typed = self.add()
        blank = self.add(ZONE=None, portal={"sub_division": "Chalisgaon R-II"})
        other = self.add(ZONE=None, portal={"sub_division": "Bhadgaon"})
        self.assertEqual(run(fill_zones(self.db, [ObjectId(typed)])), 0)
        self.assertEqual(run(fill_zones(self.db)), 1)
        zone = lambda cid: self.raw.find_one({"_id": ObjectId(cid)})["ZONE"]  # noqa: E731
        self.assertEqual([zone(typed), zone(blank), zone(other)], ["U2", "R2", None])


if __name__ == "__main__":
    unittest.main()
