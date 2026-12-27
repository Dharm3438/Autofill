"""Inverter photos: the customer's link, the office's check, WhatsApp sends.
Run: python -m unittest tests.test_inverter_photos (needs mongomock)."""
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import rate_limit  # noqa: E402
from app.core.config import settings  # noqa: E402
from app.routers import inverter_photos as r  # noqa: E402
from app.routers.customers import _INTERNAL_FIELDS  # noqa: E402
from app.services import activity, storage  # noqa: E402
from app.services import inverter_photo as ip  # noqa: E402
from app.services import whatsapp as wa  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402

GEO = {"lat": 20.46, "lng": 75.01, "accuracy": 12, "taken_at": "2026-12-28T10:00:00Z"}
P1, P2, P3 = "a" * 16, "b" * 16, "c" * 16


def steps(*keys):
    return [{"key": k, "status": "done"} for k in keys]


@unittest.skipIf(mongomock is None, "pip install mongomock")
class InverterPhotoTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.db = type("DB", (), {"customers": _Coll(self.raw.customers)})()
        self.admin = make_user("admin")
        self.id = self.add("Ramdas Pawar", "9876543210", steps("inverter"))
        self.files, self.deleted = {}, []
        self.send_template = mock.Mock(return_value={"request_id": "r1"})
        self.patches = [
            mock.patch.object(r, "get_db", lambda: self.db),
            mock.patch.object(rate_limit, "enforce", mock.AsyncMock()),
            mock.patch.object(activity, "record", mock.AsyncMock()),
            mock.patch.object(storage, "object_size", lambda key: self.files.get(key)),
            mock.patch.object(storage, "delete_keys", self.deleted.extend),
            mock.patch.object(storage, "presigned_put_url", lambda key, s, ct: f"put:{key}"),
            mock.patch.object(storage, "presigned_url", lambda key, *a: f"get:{key}"),
            mock.patch.object(wa, "send_template", self.send_template),
            mock.patch.object(settings, "MSG91_AUTHKEY", "k"),
            mock.patch.object(settings, "MSG91_WHATSAPP_NUMBER", "9000000000"),
        ]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def add(self, name, phone, st, **more):
        return str(self.raw.customers.insert_one({
            "CONSUMER_NAME": name, "CONSUMER_PHONE": phone, "CONSUMER_NO": "119760207621", "DEALER_NAME": "Yug",
            "INSTALLATION_CITY": "Chalisgaon", "REGISTERED_DATE": "2026-04-04", "installation_steps": st, **more}).inserted_id)

    def stored(self, cid=None):
        from bson import ObjectId
        return self.raw.customers.find_one({"_id": ObjectId(cid or self.id)})

    def token(self, cid=None):
        cid = cid or self.id
        return run(r.make_links(r.IdsIn(customer_ids=[cid]), self.admin))["data"][cid].rsplit("/", 1)[-1]

    def put_files(self, pid, raw=500_000, stamped=200_000, cid=None):
        self.files[ip.photo_key(cid or self.id, pid, True)] = raw
        self.files[ip.photo_key(cid or self.id, pid)] = stamped

    def customer_sends(self, pid=P1, geo=GEO):
        self.put_files(pid)
        return run(r.customer_send(self.token(), r.PhotoIn(id=pid, stamped=bool(geo), geo=geo)))

    def listed(self, **kw):
        return run(r.list_inverter_photos(self.admin, **{"state": "all", "search": "", "dealer": "", "city": "",
                                                          "period": "", "page": 1, "limit": 50, **kw}))["data"]

    def check(self, pid, ok=True, reason=None):
        return run(r.check_photo(self.id, r.CheckIn(photo_id=pid, ok=ok, reason=reason), self.admin))

    def refused(self, status, fn, *a, **kw):
        with self.assertRaises(HTTPException) as e:
            fn(*a, **kw)
        self.assertEqual(e.exception.status_code, status)

    def test_link_is_one_per_customer_and_shows_little(self):
        t = self.token()
        self.assertEqual(t, self.token())
        data = run(r.open_photo_link(t))["data"]
        self.assertEqual(set(data), {"name", "city", "make", "state", "reason"})
        self.assertEqual(data["state"], "open")
        self.assertEqual(ip.state(self.stored()), "opened")
        self.refused(404, lambda: run(r.open_photo_link("x" * 22)))
        self.assertIn("inverter_photo", _INTERNAL_FIELDS)

    def test_send_check_upload(self):
        self.customer_sends()
        self.assertEqual(ip.state(self.stored()), "received")
        self.check(P1)
        self.assertEqual(ip.state(self.stored()), "checked")
        self.assertEqual(run(r.open_photo_link(self.token()))["data"]["state"], "closed")
        self.refused(409, self.customer_sends, P2)             # accepted: the link takes no more
        self.assertEqual(run(r.mark_uploaded(r.UploadedIn(customer_ids=[self.id]), self.admin))["data"]["done"], 1)
        self.assertEqual(ip.state(self.stored()), "uploaded")
        run(r.mark_uploaded(r.UploadedIn(customer_ids=[self.id], on=False), self.admin))
        self.assertEqual(ip.state(self.stored()), "checked")

    def test_steps_and_worker_photos_are_never_touched(self):
        before = self.stored()
        self.customer_sends()
        after = self.stored()
        self.assertEqual({k: v for k, v in after.items() if k != "inverter_photo"}, before)

    def test_retake_opens_the_link_again_and_a_new_photo_is_looked_at_again(self):
        self.customer_sends()
        self.refused(422, self.check, P1, ok=False)
        self.check(P1, ok=False, reason="serial")
        data = run(r.open_photo_link(self.token()))["data"]
        self.assertEqual((data["state"], data["reason"]), ("retake", "serial"))
        self.customer_sends(P2)
        self.assertEqual(ip.state(self.stored()), "received")
        self.assertIn(ip.photo_key(self.id, P1, True), self.deleted)
        self.refused(409, self.check, P1)                      # the old photo can't be accepted now

    def test_photo_without_location_is_kept(self):
        self.customer_sends(geo={"missing": True, "reason": "Location permission refused"})
        photo = self.stored()["inverter_photo"]["photo"]
        self.assertFalse(photo["stamped"])
        self.assertFalse(ip.has_location(photo))
        self.assertTrue(self.listed()["rows"][0]["photo"]["files"][0]["url"].endswith("_raw.jpg"))

    def test_send_needs_the_files_in_storage(self):
        t = self.token()
        self.refused(422, lambda: run(r.customer_send(t, r.PhotoIn(id=P1))))
        self.put_files(P1, raw=5_000_000)
        self.refused(422, lambda: run(r.customer_send(t, r.PhotoIn(id=P1))))

    def test_repeated_send_is_one_photo(self):
        self.customer_sends()
        at = self.stored()["inverter_photo"]["photo"]["sent_at"]
        self.customer_sends()
        self.assertEqual(self.stored()["inverter_photo"]["photo"]["sent_at"], at)

    def test_office_adds_a_location_to_the_same_photo(self):
        self.customer_sends(geo=None)
        self.put_files(P2)
        body = r.OfficePhotoIn(id=P2, stamped=True, geo={"lat": 20.1, "lng": 75.2, "source": "office"}, same_as=P1)
        run(r.office_photo(self.id, body, self.admin))
        photo = self.stored()["inverter_photo"]["photo"]
        self.assertEqual((photo["source"], photo["geo"]["source"]), ("customer", "office"))
        self.assertIsNone(photo["taken_at"])                   # no photo time is made up
        self.refused(409, lambda: run(r.office_photo(self.id, body, self.admin)))

    def test_list_only_installed_and_filters(self):
        self.add("Not Yet", "9876543211", steps("structure"))
        proven = self.add("Net Meter Done", "9876543212", steps("net_meter"), DEALER_NAME=None,
                          REGISTERED_DATE="2025-06-01")
        worker = self.add("Worker Sent", "9876543213", steps("inverter"), site={"inverter": {
            "photos": {"inverter": {"bytes": 1}}, "sent_at": "2026-12-20", "worker": "Ramesh"}})
        data = self.listed()
        self.assertEqual(data["counts"]["all"], 3)
        self.assertEqual((data["counts"]["pending"], data["counts"]["received"]), (2, 1))
        self.assertEqual([x["id"] for x in self.listed(state="received")["rows"]], [worker])
        self.assertEqual([x["id"] for x in self.listed(dealer="none")["rows"]], [proven])
        self.assertEqual(self.listed(period="fy2026")["total"], 2)
        self.assertEqual(self.listed(period="2025-06")["total"], 1)
        self.assertEqual(self.listed(search="pawar")["total"], 1)

    def send(self, *ids):
        return run(r.send_links(r.SendIn(customer_ids=list(ids or [self.id])), self.admin))["data"]

    def test_whatsapp_send_once(self):
        self.assertEqual(len(self.send()["sent"]), 1)
        name, link = self.send_template.call_args.kwargs["body"]
        self.assertEqual(name, "Ramdas Pawar")
        self.assertTrue(link.endswith("/photo/" + self.token()))
        self.assertEqual(ip.state(self.stored()), "sent")
        self.assertEqual(len(self.send()["skipped"]), 1)       # not twice in 12 hours
        self.assertEqual(self.send_template.call_count, 1)

    def test_whatsapp_failure_is_kept_and_can_be_tried_again(self):
        self.send_template.side_effect = wa.WhatsAppError("template not approved")
        self.assertEqual(len(self.send()["failed"]), 1)
        self.assertEqual(ip.state(self.stored()), "not_sent")
        self.assertEqual(self.listed()["rows"][0]["wa"]["status"], "failed")
        self.send_template.side_effect = None
        self.assertEqual(len(self.send()["sent"]), 1)

    def test_whatsapp_skips_bad_numbers_and_received_photos(self):
        bad = self.add("No Phone", "12345", steps("inverter"))
        self.customer_sends()
        self.assertEqual(len(self.send(self.id, bad)["skipped"]), 2)
        self.send_template.assert_not_called()

    def test_delivery_report(self):
        self.send()
        with mock.patch.object(wa, "delivery_logs", lambda a, b: {"data": [
                {"requestId": "r1", "status": "failed", "failureReason": "not on WhatsApp"}]}):
            run(r.refresh_delivery(self.admin))
        self.assertEqual(self.listed()["rows"][0]["wa"], {"status": "failed", "error": "not on WhatsApp"})


if __name__ == "__main__":
    unittest.main()
