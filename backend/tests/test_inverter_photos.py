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
P1, P2 = "a" * 16, "b" * 16


def sent(pid, geo=GEO, serial_geo=None):
    return r.PhotoIn(id=pid, front={"geo": geo}, serial={"geo": serial_geo or geo})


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

    def put_files(self, pid, raw=500_000, joined=280_000):
        self.files.update({ip.photo_key(self.id, pid, p): raw for p in ip.PARTS})
        self.files[ip.photo_key(self.id, pid)] = joined

    def customer_sends(self, pid=P1, geo=GEO):
        self.put_files(pid)
        return run(r.customer_send(self.token(), sent(pid, geo)))

    def listed(self, **kw):
        return run(r.list_inverter_photos(self.admin, **{"state": "all", "search": "", "dealer": "", "city": "",
                                                          "period": "", "inverter": "", "portal": "", "page": 1, "limit": 50, **kw}))["data"]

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
        self.assertEqual(set(self.deleted), {ip.photo_key(self.id, P1, k) for k in ("front", "serial", "")})
        self.refused(409, self.check, P1)                      # the old photo can't be accepted now

    def test_photo_without_location_is_kept(self):
        self.customer_sends(geo={"missing": True, "reason": "Location permission refused"})
        photo = self.stored()["inverter_photo"]["photo"]
        self.assertFalse(ip.has_location(photo))
        files = self.listed()["rows"][0]["photo"]["files"]
        self.assertEqual([f["key"] for f in files], ["joined", "front", "serial"])
        self.assertTrue(files[0]["url"].endswith(f"/{P1}.jpg"))          # one file for the portal

    def test_both_photos_need_the_location(self):
        self.put_files(P1)
        run(r.customer_send(self.token(), sent(P1, GEO, {"missing": True})))
        self.assertFalse(self.listed()["rows"][0]["photo"]["has_location"])

    def test_send_needs_the_files_in_storage(self):
        t = self.token()
        self.refused(422, lambda: run(r.customer_send(t, sent(P1))))
        self.put_files(P1, raw=5_000_000)
        self.refused(422, lambda: run(r.customer_send(t, sent(P1))))
        self.put_files(P1, joined=400_000)
        self.refused(422, lambda: run(r.customer_send(t, sent(P1))))
        self.put_files(P1)
        del self.files[ip.photo_key(self.id, P1, "serial")]    # one of the two is missing
        self.refused(422, lambda: run(r.customer_send(t, sent(P1))))

    def test_repeated_send_is_one_photo(self):
        self.customer_sends()
        at = self.stored()["inverter_photo"]["photo"]["sent_at"]
        self.customer_sends()
        self.assertEqual(self.stored()["inverter_photo"]["photo"]["sent_at"], at)

    def test_office_adds_both_photos(self):
        self.put_files(P2)
        run(r.office_photo(self.id, sent(P2, {**GEO, "source": "gallery"}), self.admin))
        photo = self.stored()["inverter_photo"]["photo"]
        self.assertEqual((photo["source"], photo["parts"]["front"]["geo"]["source"]), ("office", "gallery"))

    def test_starting_fresh_older_photos_do_not_count(self):
        copied = {"lat": 20.4, "lng": 75.0, "source": "site"}   # stamped later by a script
        for photos in ({"inverter": {"geo": copied}, "label": {"geo": copied}}, {"label": True},
                       {"inverter": {"geo": {**GEO, "badge": True}}}):
            self.assertIsNone(ip.worker_photo({"site": {"inverter": {"photos": photos, "sent_at": "x"}}}))
        from bson import ObjectId
        self.token()
        self.raw.customers.update_one({"_id": ObjectId(self.id)}, {"$set": {
            "inverter_photo.photo": {"id": P1, "stamped": True, "source": "customer", "geo": GEO},
            "inverter_photo.sent_at": "2026-12-27", "inverter_photo.retake": {"photo_id": P1, "reason": "far"}}})
        self.assertEqual(ip.state(self.stored()), "sent")        # one photo, from before there were two
        self.assertIsNone(self.listed()["rows"][0]["photo"])
        self.customer_sends(P2)
        self.assertEqual(ip.state(self.stored()), "received")
        self.assertIn(ip.photo_key(self.id, P1, "raw"), self.deleted)

    def test_file_name(self):
        c = {"CONSUMER_NAME": "Ramdas  Pawar", "CONSUMER_NO": "119760207621"}
        self.assertEqual(ip.file_name(c), "Ramdas Pawar install inverter photo.jpg")
        self.assertEqual(ip.file_name(c, namesake=True), "Ramdas Pawar 7621 install inverter photo.jpg")
        self.assertEqual(ip.file_name({**c, "INSTALLATION_TYPE": "Commercial"}, namesake=True),
                         "Ramdas Pawar 7621 commercial install inverter photo.jpg")
        self.assertEqual(ip.file_name({"CONSUMER_NAME": "A/B: C."}), "A B C install inverter photo.jpg")
        self.assertEqual(ip.file_name({"CONSUMER_NAME": "रामदास पवार"}), "रामदास पवार install inverter photo.jpg")

    def test_worker_photo_already_joined_comes_first_and_namesakes_differ(self):
        badge = {**GEO, "badge": True}
        site = {"inverter": {"photos": {"inverter": {"geo": badge}, "label": {"geo": badge}, "joined": {"bytes": 1}},
                             "sent_at": "2026-12-28", "worker": "Ramesh"}}
        self.add("Ramdas Pawar", "9876543214", steps("inverter"), site=site, CONSUMER_NO="119760201234")
        photo = self.listed(state="received")["rows"][0]["photo"]
        self.assertEqual([f["key"] for f in photo["files"]], ["joined", "front", "serial"])
        self.assertEqual(photo["file_name"], "Ramdas Pawar 1234 install inverter photo.jpg")

    def test_older_worker_photos_are_shown_but_never_count(self):
        site = {"inverter": {"photos": {"inverter": {"geo": {"lat": 20.4, "lng": 75.0, "source": "site"}}, "label": True},
                             "sent_at": "2026-12-01", "worker": "Ramesh"},
                "wiring": {"photos": {"gen_meter": {"bytes": 1}}, "sent_at": "2026-12-01"}}
        cid = self.add("Older Photos", "9876543215", steps("inverter"), site=site)
        self.add("Wiring Photos Only", "9876543216", steps("wiring"), site={"wiring": site["wiring"]})
        rows = {x["name"]: x for x in self.listed(state="pending")["rows"]}
        row = rows["Older Photos"]
        self.assertIsNone(row["photo"])
        self.assertEqual([f["key"] for f in row["older_photo"]["files"]], ["inverter", "label"])
        self.assertIsNone(rows["Wiring Photos Only"]["older_photo"])
        self.refused(409, lambda: run(r.check_photo(cid, r.CheckIn(photo_id="site:2026-12-01", ok=True), self.admin)))

    def test_collect_again_keeps_the_worker_photo_until_a_new_one(self):
        from bson import ObjectId
        badge = {**GEO, "badge": True}
        site = {"inverter": {"photos": {"inverter": {"geo": badge}, "label": {"geo": badge}},
                             "sent_at": "2026-12-28", "worker": "Ramesh"}}
        self.raw.customers.update_one({"_id": ObjectId(self.id)}, {"$set": {"site": site}})
        self.check("site:2026-12-28")
        self.assertEqual(ip.state(self.stored()), "checked")
        self.check("site:2026-12-28", ok=False, reason="again")
        row = self.listed(state="pending")["rows"][0]
        self.assertEqual((row["state"], row["reason"], row["photo"]["source"]), ("retake", "again", "worker"))
        self.assertEqual(run(r.open_photo_link(self.token()))["data"]["state"], "retake")
        self.customer_sends()
        self.assertEqual(self.listed(state="received")["rows"][0]["photo"]["source"], "customer")
        self.assertEqual(self.stored()["site"], site)

    def test_copied_message_counts_as_sent(self):
        self.token()
        run(r.mark_link_sent(self.id, r.SentIn(via="copy"), self.admin))
        self.assertEqual(ip.state(self.stored()), "sent")
        self.assertEqual(len(self.send()["skipped"]), 1)

    def test_list_everyone_and_filters(self):
        badge = {**GEO, "badge": True}
        wiring = ("wiring", "earthing_la", "acdb", "dcdb", "generation_meter")
        not_yet = self.add("Not Yet", "9876543211", steps(*wiring), portal_found=True, REGISTERED_DATE="2025-01-01")
        self.assertTrue(self.token(not_yet))                   # they get a link too
        proven = self.add("Net Meter Done", "9876543212", steps("net_meter"), DEALER_NAME=None,
                          REGISTERED_DATE="2025-06-01")
        worker = self.add("Worker Sent", "9876543213", steps("inverter"), site={"inverter": {
            "photos": {"inverter": {"geo": badge}, "label": {"geo": badge}}, "sent_at": "2026-12-20", "worker": "Ramesh"}})
        data = self.listed()
        self.assertEqual(data["counts"]["all"], 4)
        self.assertEqual((data["counts"]["pending"], data["counts"]["received"]), (3, 1))
        rows = self.listed(inverter="not_ticked")["rows"]
        self.assertEqual([(x["id"], x["inverter_ticked"], x["wiring_ticked"]) for x in rows], [(not_yet, False, True)])
        self.assertEqual(self.listed(inverter="ticked")["total"], 3)
        self.assertEqual([x["id"] for x in self.listed(portal="found")["rows"]], [not_yet])
        self.assertEqual(self.listed(portal="missing")["total"], 3)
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
