"""Site work link: each worker gets their own link and sends panel / wiring /
inverter work from site; it is saved at once (serials, steps, installation
photo) and only the sender may change it. Run: python -m unittest tests.test_site_capture (needs mongomock).
"""
import asyncio
import os
import sys
import unittest
from datetime import datetime, timedelta, timezone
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
from app.core.localtime import local_today  # noqa: E402
from app.routers import site  # noqa: E402
from app.services import activity, storage, work_steps  # noqa: E402
from app.services.doc_generation import INSTALLATION_UPLOAD_KEY  # noqa: E402
from app.services import site_capture as sc  # noqa: E402
from app.services import workers as workers_service  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402

PHONE_A = "a" * 24
PHONE_B = "b" * 24


class ShapeTest(unittest.TestCase):
    def test_clean_strips_line_breaks_and_spaces(self):
        self.assertEqual(sc.clean_serial("WS10269079601510\r"), "WS10269079601510")
        self.assertEqual(sc.clean_serial(" oxus 13626alj208 "), "OXUS13626ALJ208")

    def test_problem(self):
        self.assertIsNone(sc.serial_problem("41434022"))
        self.assertTrue(sc.serial_problem("Utl_solar"))
        self.assertTrue(sc.serial_problem("AB1"))

    def test_shape_learned_from_other_customers(self):
        shape = sc.serial_shape(["WS10269079601510", "WS10269079621342", "WS10269079590316"])
        self.assertEqual(shape["length"], 16)
        self.assertEqual(shape["prefix"], "WS102690")
        self.assertIsNone(sc.shape_warning("WS10269079601599", shape))
        self.assertTrue(sc.shape_warning("A09A520EAFE7", shape))
        self.assertIsNone(sc.serial_shape(["A", "B"]))

    def test_shape_prefix_is_longest_common_start_with_digits(self):
        vals = ["TP1234567A0001", "TP1234567A0950", "TP1234567B0420", "TP1234567C0007"]
        shape = sc.serial_shape(vals)
        self.assertEqual(shape["length"], 14)
        self.assertEqual(shape["prefix"], "TP123456")   # capped at 8 characters
        self.assertIsNone(sc.shape_warning("TP1234567D1111", shape))
        self.assertTrue(sc.shape_warning("TP9999999A0001", shape))   # same length, other start
        self.assertTrue(sc.shape_warning("TP1234567A001", shape))    # shorter

    def test_one_odd_stored_serial_does_not_spoil_the_shape(self):
        vals = ["WS10269079601510"] * 1 + ["WS10269079621342", "WS10269079590316", "WS10269079611111",
                                           "WS10269079622222", "XX10269079633333"]
        shape = sc.serial_shape(vals, share=0.8)
        self.assertEqual(shape["prefix"], "WS102690")

    def test_odd_serials_within_one_customer(self):
        same = ["WS10269079601510", "WS10269079621342", "WS10269079590316", "WS10269079611111"]
        self.assertEqual(sc.odd_serials(same), [])
        self.assertEqual(sc.odd_serials(same + ["AB10269079999999"]), ["AB10269079999999"])
        self.assertEqual(sc.odd_serials(same[:3]), [])   # too few to judge
        site = {"panels": {"serials": [{"value": v} for v in same + ["WS102690796"]]}}
        self.assertTrue(any("look different" in t for t in sc.needs_attention(site, {})))

    def test_panel_count_note_goes_when_record_is_corrected(self):
        site = {"panels": {"panel_count": 6, "serials": []}}
        self.assertTrue(any("Site says 6" in t for t in sc.needs_attention(site, {"NO_OF_PANEL": 4})))
        self.assertFalse(any("Site says" in t for t in sc.needs_attention(site, {"NO_OF_PANEL": 6})))

    def test_looking_at_the_photo_clears_notes_until_it_changes(self):
        gallery = {"source": "gallery", "taken_at": "2026-12-01T10:00:00Z", "postcode": "424101"}
        panels = {"serials": [], "geo": gallery}
        self.assertTrue(sc.needs_attention({"panels": panels}, {"PIN_CODE": "424101"}))
        panels["looked"] = {"sig": sc.look_sig(panels)}
        self.assertEqual(sc.needs_attention({"panels": panels}, {"PIN_CODE": "424101"}), [])
        panels["geo"] = {**gallery, "taken_at": "2026-12-02T10:00:00Z"}   # a new photo comes in
        self.assertTrue(sc.needs_attention({"panels": panels}, {"PIN_CODE": "424101"}))

    def test_inverter_scan_keeps_its_label_picture(self):
        out = sc.clean_inverter({"serial": {"how": "scan", "value": "A09A520EAFE7", "format": "code_128"},
                                 "photos": {"label": True, "inverter": True}})
        self.assertEqual(out["serial"]["photo"], "label")
        self.assertEqual(set(out["photos"]), {"label", "inverter"})

    def test_panels_send_rules(self):
        ok = {"serials": [{"how": "scan", "value": "41434022\r"}, {"how": "photo"}],
              "photos": {"installation": True, "label_2": True}}
        out = sc.clean_panels(ok, 2)
        self.assertEqual(out["serials"][0]["value"], "41434022")
        self.assertEqual(out["serials"][1], {"value": None, "how": "photo", "photo": "label_2"})
        with self.assertRaisesRegex(sc.SiteError, "installation photo"):
            sc.clean_panels({**ok, "photos": {"label_2": True}}, 2)
        with self.assertRaisesRegex(sc.SiteError, "2 serials for 3 panels"):
            sc.clean_panels(ok, 3)
        self.assertEqual(sc.clean_panels({**ok, "panel_count": 2}, 3)["panel_count"], 2)
        with self.assertRaisesRegex(sc.SiteError, "same as panel 1"):
            sc.clean_panels({**ok, "serials": [{"how": "scan", "value": "41434022"}] * 2}, 2)
        with self.assertRaisesRegex(sc.SiteError, "photo of the label"):
            sc.clean_panels({**ok, "photos": {"installation": True}}, 2)

    def test_inverter_needs_both_photos(self):
        scan = {"how": "scan", "value": "OXUS13626ALJ208"}
        for photos, missing in (({}, "photo 1 .* and photo 2"), ({"label": True}, "photo 1"), ({"inverter": True}, "photo 2")):
            with self.assertRaisesRegex(sc.SiteError, missing):
                sc.clean_inverter({"serial": scan, "photos": photos})
        both = {"inverter": True, "label": True}
        self.assertEqual(sc.clean_inverter({"serial": scan, "photos": both})["serial"]["value"], "OXUS13626ALJ208")
        self.assertIsNone(sc.clean_inverter({"photos": both})["serial"])      # the office reads it from photo 2
        self.assertIn("joined", sc.clean_inverter({"photos": {**both, "joined": True}})["photos"])

    def test_the_joined_photo_counts_as_one(self):
        two = {"inverter": {}, "label": {}}
        self.assertEqual(sc.photo_count({"photos": two}), 2)
        self.assertEqual(sc.photo_count({"photos": {**two, "joined": {}}}), 1)
        self.assertEqual(sc.photo_count({}), 0)

    def test_wiring_slots(self):
        out = sc.clean_wiring({"photos": {"gen_meter": True, "acdb_dcdb": True, "earthing": True, "other_2": True},
                               "labels": {"other_2": "Pit 2"}})
        self.assertEqual(set(out["photos"]), {"gen_meter", "acdb_dcdb", "earthing", "other_2"})
        self.assertTrue(sc.slot_allowed("wiring", "acdb"))      # a draft from the first version
        self.assertFalse(sc.slot_allowed("wiring", "other_9"))

    def test_geo_is_cleaned_and_checked(self):
        geo = sc.clean_geo({"lat": "20.4527011", "lng": 75.010418, "accuracy": 12.4, "place": " Kodgaon,  Maharashtra ",
                            "postcode": "424101", "source": "camera", "taken_at": "2026-12-12T16:10:00+05:30", "x": 1})
        self.assertEqual((geo["lat"], geo["lng"], geo["accuracy"], geo["place"]), (20.452701, 75.010418, 12, "Kodgaon, Maharashtra"))
        self.assertNotIn("x", geo)
        self.assertEqual(sc.geo_warnings(geo, "424101"), [])
        self.assertEqual(sc.geo_warnings(geo, "411001"), ["Installation photo taken at PIN 424101 (customer: 411001)"])
        self.assertEqual(sc.geo_warnings(geo, "424201"), [])     # a neighbouring PIN is fine
        missing = sc.clean_geo({"lat": None, "reason": "Location is off"})
        self.assertTrue(missing["missing"])
        self.assertIn("no GPS", sc.geo_warnings(missing, "424101")[0])
        self.assertIn("old photo", sc.geo_warnings({**geo, "fresh": False}, None)[0])
        self.assertIsNone(sc.clean_geo(None))
        picked = sc.clean_geo({"lat": None, "reason": "No GPS data in the picked photo", "source": "gallery"})
        self.assertEqual(picked["source"], "gallery")
        self.assertEqual(len(sc.geo_warnings(picked, "424101")), 1)
        self.assertIn("gallery", sc.geo_warnings(picked, "424101")[0])
        with_gps = sc.clean_geo({"lat": 20.45, "lng": 75.01, "source": "gallery", "postcode": "424101"})
        self.assertEqual(len(sc.geo_warnings(with_gps, "424101")), 1)
        self.assertTrue(sc.clean_geo({"lat": 120, "lng": 75})["missing"])


class _SiteBase(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        for name in ("Ramesh", "Sunil"):
            self.raw.catalog_items.insert_one({"type": "worker", "value": name, "active": True, "phone": "9876500000"})
        self.oid = self.raw.customers.insert_one({
            "CONSUMER_NAME": "Amit Patil", "NO_OF_PANEL": 2, "PANEL_COMPANY": "Waaree",
            "INVERTER_MAKE": "UTL", "INSTALLATION_CITY": "Jalna"}).inserted_id
        self.id = str(self.oid)
        self.admin = make_user("admin")
        self.uploaded = {}   # R2 key -> size
        self.recorded = mock.AsyncMock()
        self.photo = mock.AsyncMock(return_value=1000)
        self.patches = [
            mock.patch.object(site, "get_db", lambda: self.db),
            mock.patch.object(rate_limit, "enforce", mock.AsyncMock()),
            mock.patch.object(storage, "object_size", lambda key: self.uploaded.get(key)),
            mock.patch.object(storage, "list_objects", lambda prefix: [
                {"key": k, "name": k.rsplit("/", 1)[-1], "size": v}
                for k, v in self.uploaded.items() if k.startswith(prefix)]),
            mock.patch.object(storage, "presigned_put_url", lambda key, s, ct: f"put:{key}"),
            mock.patch.object(storage, "presigned_url", lambda key, s: f"get:{key}"),
            mock.patch.object(storage, "download_bytes", lambda key: b"jpg"),
            mock.patch.object(site, "store_installation_photo", self.photo),
            mock.patch.object(activity, "record", self.recorded),
        ]
        for p in self.patches:
            p.start()
        workers_service.forget_workers()
        self.token = self.token_for("Ramesh")

    def tearDown(self):
        for p in self.patches:
            p.stop()
        workers_service.forget_workers()

    # helpers
    def token_for(self, worker):
        """The worker's open link as Installations → Manage made them before
        links came from the Today page (shows every part)."""
        for x in (self.stored().get("site") or {}).get("links") or []:
            if x["worker"] == worker and site._live(x) and not x.get("scoped"):
                return x["token"]
        now = datetime.now(timezone.utc)
        token = f"tok-{worker}-{len(self.raw.customers.find_one({'_id': self.oid}).get('site', {}).get('links', []))}"
        self.raw.customers.update_one({"_id": self.oid}, {"$push": {"site.links": {
            "token": token, "worker": worker, "issued_at": now.isoformat(),
            "expires_at": (now + timedelta(days=7)).isoformat()}}})
        return token

    def assign(self, job, worker):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {f"today_assign.{job}": {"name": worker}}}
                                      if worker else {"$unset": {f"today_assign.{job}": ""}})

    def send_links(self, worker, ids=None):
        return run(site.send_site_links(site.SiteLinksIn(worker=worker, customer_ids=ids or [self.id]),
                                        user=self.admin))["data"]["links"]

    def upload(self, part, *slots):
        for s in slots:
            self.uploaded[sc.photo_key(self.id, part, s)] = 150 * 1024

    @staticmethod
    def with_geo(part, body):
        """Location is compulsory: every send carries it unless the test says otherwise."""
        geo = {"lat": 20.45, "lng": 75.01, "accuracy": 9, "source": "camera"}
        if part == "panels":
            body.setdefault("geo", geo)
        if part == "inverter":
            body.setdefault("photo_geo", {"inverter": geo, "label": geo})
        return body

    def send(self, part, worker="Ramesh", device=PHONE_A, **body):
        body = self.with_geo(part, body)
        token = self.token if worker == "Ramesh" else self.token_for(worker)

        async def go():
            out = await site.site_send(token, part, site.SendIn(device_key=device, **body))
            while site._background:   # the installation photo is applied after answering
                await asyncio.gather(*list(site._background))
            return out
        return run(go())

    def send_inverter(self, value="OXUS13626ALJ208", **kw):
        self.upload("inverter", "inverter", "label", "joined")
        return self.send("inverter", serial={"how": "scan", "value": value},
                         photos={"inverter": True, "label": True, "joined": True}, **kw)

    def send_panels(self, serials=("41434022", "41434319"), **kw):
        self.upload("panels", "installation")
        return self.send("panels", serials=[{"how": "scan", "value": v} for v in serials],
                         photos={"installation": True}, **kw)

    def stored(self):
        return self.raw.customers.find_one({"_id": self.oid})

    def steps_done(self):
        return {s["key"]: s for s in self.stored().get("installation_steps") or [] if s["status"] == "done"}



@unittest.skipIf(mongomock is None, "pip install mongomock")
class TodayLinkTest(_SiteBase):
    """Links made by the Today page's Send: one per worker, showing only the
    parts assigned to that worker."""

    def token_of(self, link):
        return link["url"].rsplit("/", 1)[-1]

    def scope(self, token):
        return run(site.open_site_link(token))["data"]["scope"]

    def send_photos(self, token, part, slots, device=PHONE_A, **body):
        self.upload(part, *slots)
        return run(site.site_send(token, part, site.SendIn(device_key=device, photos={x: True for x in slots},
                                                           **self.with_geo(part, body))))

    def test_no_link_until_send_and_none_without_site_work(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assertIsNone(self.send_links("Sunil")[self.id])          # nothing assigned to Sunil
        self.assertFalse((self.stored().get("site") or {}).get("links"))
        self.assign("net_meter", "Sunil")                              # not site-link work
        self.assertIsNone(self.send_links("Sunil")[self.id])

    def test_each_worker_sees_only_their_parts(self):
        for job in ("structure", "grouting", "painting"):
            self.assign(job, "Ramesh")
        self.assign("wiring", "Sunil")
        ramesh = self.token_of(self.send_links("Ramesh")[self.id])
        sunil = self.token_of(self.send_links("Sunil")[self.id])
        self.assertNotEqual(ramesh, sunil)
        self.assertEqual(self.scope(ramesh), ["structure", "grouting", "painting"])
        self.assertEqual(self.scope(sunil), ["wiring", "inverter"])     # wiring brings the inverter
        data = run(site.open_site_link(sunil))["data"]
        self.assertEqual(list(data["parts"]), ["wiring", "inverter"])
        self.assertEqual(data["locked"], {})
        self.assertEqual(run(site.open_site_link(ramesh))["data"]["locked"], {})
        with self.assertRaises(HTTPException) as e:                    # not his part
            self.send_photos(sunil, "structure", ["photo_1", "photo_2"])
        self.assertEqual(e.exception.status_code, 403)
        self.assign("panels", "Sunil")                                 # given later: same link shows it
        self.assertEqual(self.scope(sunil), ["panels", "wiring", "inverter"])

    def test_send_again_keeps_the_link_and_renews_it(self):
        self.assign("structure", "Ramesh")
        first = self.send_links("Ramesh")[self.id]
        self.assign("painting", "Ramesh")
        again = self.send_links("Ramesh")[self.id]
        self.assertEqual(first["url"], again["url"])
        self.assertGreaterEqual(again["expires_at"], first["expires_at"])
        self.assertEqual(again["jobs"], ["structure", "painting"])
        self.assertIsNone(again["opened_at"])
        run(site.open_site_link(self.token_of(again)))
        link = next(x for x in self.stored()["site"]["links"] if x.get("scoped"))
        self.assertTrue(link["opened_at"])

    def test_old_manage_link_is_cancelled_by_a_today_link(self):
        self.assign("panels", "Ramesh")
        new = self.token_of(self.send_links("Ramesh")[self.id])
        with self.assertRaises(HTTPException) as e:
            run(site.open_site_link(self.token))                       # the old all-parts link
        self.assertEqual(e.exception.status_code, 410)
        self.assertEqual(self.scope(new), ["panels", "wiring", "inverter"])   # panels bring wiring & inverter

    def test_reassigning_moves_the_part_between_links(self):
        self.assign("structure", "Ramesh")
        ramesh = self.token_of(self.send_links("Ramesh")[self.id])
        self.assign("structure", "Sunil")
        self.assertEqual(self.scope(ramesh), [])
        with self.assertRaises(HTTPException) as e:
            self.send_photos(ramesh, "structure", ["photo_1", "photo_2"])
        self.assertIn("Sunil", e.exception.detail)
        self.assign("structure", "Ramesh")                             # given back: shown again
        self.assertEqual(self.scope(ramesh), ["structure"])

    def test_structure_photos_tick_the_step_and_stay_on_the_link(self):
        self.assign("structure", "Ramesh")
        token = self.token_of(self.send_links("Ramesh")[self.id])
        with self.assertRaises(HTTPException) as e:                    # two photos needed
            self.send_photos(token, "structure", ["photo_1"])
        self.assertEqual(e.exception.status_code, 422)
        self.send_photos(token, "structure", ["photo_1", "photo_2", "extra_1"])
        step = self.steps_done()["structure"]
        self.assertEqual((step["performed_by"], step["source"]), ("Ramesh", "site"))
        c = self.stored()
        self.assertNotIn("structure", c.get("today_assign") or {})    # the job is finished
        self.assertEqual(self.scope(token), ["structure"])             # still shown: he sent it
        self.assertEqual(set(c["site"]["structure"]["photos"]), {"photo_1", "photo_2", "extra_1"})

    def test_grouting_and_colour_tick_their_steps(self):
        self.assign("grouting", "Ramesh")
        self.assign("painting", "Ramesh")
        token = self.token_of(self.send_links("Ramesh")[self.id])
        self.send_photos(token, "grouting", ["photo_1"])
        self.send_photos(token, "painting", ["photo_1", "extra_2"])
        done = self.steps_done()
        self.assertEqual(done["cement_grouting"]["performed_by"], "Ramesh")
        self.assertEqual(done["painting"]["performed_by"], "Ramesh")
        with self.assertRaises(HTTPException):                         # not a slot of colour
            self.send_photos(token, "painting", ["photo_2"])

    def test_site_work_lists_each_customer_with_a_line_per_job(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("structure", "Ramesh")
        self.assign("wiring", "Sunil")
        self.assign("panels", "Sunil")
        ramesh = self.token_of(self.send_links("Ramesh")[self.id])
        self.send_links("Sunil")
        run(site.open_site_link(ramesh))
        self.send_photos(ramesh, "structure", ["photo_1", "photo_2"])
        rows = run(site.list_site_work(self.admin))["data"]["rows"]
        self.assertEqual(len(rows), 1)
        jobs = {j["part"]: j for j in rows[0]["jobs"]}
        self.assertEqual(list(jobs), list(sc.PARTS))
        self.assertEqual((jobs["structure"]["status"], jobs["structure"]["worker"]), ("sent", "Ramesh"))
        self.assertEqual(jobs["structure"]["step"]["by"], "Ramesh")
        self.assertEqual((jobs["wiring"]["status"], jobs["wiring"]["worker"]), ("link_sent", "Sunil"))
        self.assertEqual(jobs["grouting"]["status"], "none")
        self.assertEqual(rows[0]["waiting"], ["panels", "wiring", "inverter"])
        self.assertEqual(rows[0]["sent"], 1)
        self.assertIsNone(rows[0]["dcr"])                               # DCR still pending

    def test_site_work_row_says_whether_the_dcr_is_done(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"site.last_sent_at": "2026-12-10T10:00:00+05:30",
                                                                    "site.structure": {"worker": "Ramesh", "sent_at": "2026-12-10T10:00:00+05:30"}}})
        self.assertIsNone(run(site.list_site_work(self.admin))["data"]["rows"][0]["dcr"])
        self.raw.customers.update_one({"_id": self.oid}, {"$push": {"installation_steps": {
            "key": "dcr_ready", "status": "done", "completed_date": "2026-12-12", "performed_by": "Office", "source": "dcr"}}})
        dcr = run(site.list_site_work(self.admin))["data"]["rows"][0]["dcr"]
        self.assertEqual(dcr, {"date": "2026-12-12", "by": "Office", "source": "dcr"})
        self.assertIsNone(run(site.list_site_work(self.admin))["data"]["rows"][0]["rts"])
        self.raw.customers.update_one({"_id": self.oid}, {"$push": {"installation_steps": {
            "key": "rts_upload", "status": "done", "completed_date": "2026-12-13", "performed_by": "Kiran"}}})
        rts = run(site.list_site_work(self.admin))["data"]["rows"][0]["rts"]
        self.assertEqual((rts["date"], rts["by"]), ("2026-12-13", "Kiran"))

    def locked(self, token):
        return run(site.open_site_link(token))["data"]["locked"]

    def test_part_ticked_in_manage_stays_on_the_link_and_the_send_takes_over(self):
        from app.services import work_steps
        self.assign("painting", "Ramesh")
        token = self.token_of(self.send_links("Ramesh")[self.id])
        with mock.patch.object(work_steps.activity, "record", mock.AsyncMock()):
            run(work_steps.set_step(self.db, self.id, "painting", status="done", completed_date="2026-12-01",
                                    performed_by="Sunil", user=self.admin))
        self.assertNotIn("painting", self.stored().get("today_assign") or {})
        self.assertEqual(self.scope(token), ["painting"])            # the link was sent for it: still his
        self.assertEqual(self.locked(token), {})
        day = (local_today() - timedelta(days=2)).isoformat()
        self.send_photos(token, "painting", ["photo_1"],
                         taken={"photo_1": {"at": f"{day}T10:30:00+05:30", "how": "camera"}})
        step = self.steps_done()["painting"]                          # the photos are the proof
        self.assertEqual((step["completed_date"], step["performed_by"], step["source"]), (day, "Ramesh", "site"))
        self.assertEqual(self.stored()["site"]["painting"]["ticked"], ["painting"])
        self.assertEqual(self.locked(token), {})                      # his own send: he may still correct it

    def tick_in_manage(self, key, by=None):
        run(work_steps.set_step(self.db, self.id, key, status="done", completed_date="2026-12-01",
                                performed_by=by, user=self.admin))

    def waiting(self):
        rows = run(site.list_site_work(self.admin, view="waiting"))["data"]["rows"]
        return [(r["job"], r["worker"], r["ticked"]) for r in rows]

    def test_a_job_ticked_after_its_link_went_out_stays_waiting(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("painting", "Ramesh")
        token = self.token_of(self.send_links("Ramesh")[self.id])
        self.assertEqual(self.waiting(), [("painting", "Ramesh", False)])
        self.tick_in_manage("painting")
        self.assertEqual(self.waiting(), [("painting", "Ramesh", True)])
        line = next(j for j in site._review_jobs(self.stored()) if j["part"] == "painting")
        self.assertEqual((line["worker"], line["status"], line["step"]["all"]), ("Ramesh", "link_sent", True))
        self.assign("painting", "Sunil")                               # given to someone else: off Ramesh's
        self.assertEqual(self.waiting(), [])
        self.assign("painting", None)
        self.send_photos(token, "painting", ["photo_1"])               # photos in: came back
        self.assertEqual(self.waiting(), [])
        self.assertEqual(len(run(site.list_site_work(self.admin))["data"]["rows"]), 1)

    def test_a_ticked_job_leaves_waiting_when_its_link_is_cancelled(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("painting", "Ramesh")
        self.send_links("Ramesh")
        self.tick_in_manage("painting")
        run(site.cancel_site_link(self.id, worker="Ramesh", user=self.admin))
        self.assertEqual(self.waiting(), [])

    def test_a_ticked_job_waits_only_under_a_link_sent_for_it(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("panels", "Ramesh")                                # his link shows wiring & inverter too
        self.send_links("Ramesh")
        self.tick_in_manage("panels")
        self.assertEqual(self.waiting(), [("panels", "Ramesh", True)])

    def test_two_links_sent_for_a_ticked_job_wait_under_the_one_who_did_it(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        for who in ("Sunil", "Ramesh"):
            self.assign("painting", who)
            self.send_links(who)
        self.tick_in_manage("painting", by="Sunil")
        self.assertEqual(self.waiting(), [("painting", "Sunil", True)])

    def test_no_link_is_sent_for_a_ticked_job(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.tick_in_manage("painting")
        self.assign("painting", "Ramesh")                              # from a page opened before the tick
        self.assertIsNone(self.send_links("Ramesh")[self.id])
        self.assign("structure", "Ramesh")                             # other work of his is no reason either
        body = site.SiteLinksIn(worker="Ramesh", customer_ids=[self.id], job="painting")
        self.assertIsNone(run(site.send_site_links(body, user=self.admin))["data"]["links"][self.id])
        body.job = "structure"
        link = run(site.send_site_links(body, user=self.admin))["data"]["links"][self.id]
        self.assertEqual(link["jobs"], ["structure"])

    def test_part_ticked_in_manage_and_given_to_someone_else_leaves_the_link(self):
        from app.services import work_steps
        self.assign("painting", "Ramesh")
        token = self.token_of(self.send_links("Ramesh")[self.id])
        with mock.patch.object(work_steps.activity, "record", mock.AsyncMock()):
            run(work_steps.set_step(self.db, self.id, "painting", status="done", completed_date="2026-12-01",
                                    user=self.admin))
        self.assign("painting", "Sunil")
        self.assertEqual(self.scope(token), [])
        with self.assertRaises(HTTPException) as e:
            self.send_photos(token, "painting", ["photo_1"])
        self.assertEqual(e.exception.status_code, 403)

    def test_a_sent_part_stays_editable_by_its_worker(self):
        self.assign("grouting", "Ramesh")
        token = self.token_of(self.send_links("Ramesh")[self.id])
        self.send_photos(token, "grouting", ["photo_1"])               # ticks the step: no longer assigned
        self.assertEqual(self.scope(token), ["grouting"])
        self.assertEqual(self.locked(token), {})                       # still his to correct
        self.send_photos(token, "grouting", ["photo_1", "extra_1"])    # a resend replaces it
        part = self.stored()["site"]["grouting"]
        self.assertEqual((part["send_count"], set(part["photos"])), (2, {"photo_1", "extra_1"}))
        self.assertIn("cement_grouting", self.steps_done())

    def test_a_part_sent_by_someone_else_is_look_only(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("panels", "Ramesh")
        self.assign("wiring", "Sunil")
        ramesh = self.token_of(self.send_links("Ramesh")[self.id])
        sunil = self.token_of(self.send_links("Sunil")[self.id])
        self.send_photos(sunil, "wiring", ["acdb_dcdb"])
        self.assertEqual(self.locked(ramesh), {"wiring": {"why": "sent", "by": "Sunil"}})
        with self.assertRaises(HTTPException) as e:
            self.send_photos(ramesh, "wiring", ["earthing"])
        self.assertEqual(e.exception.status_code, 403)

    def test_a_sent_part_unticked_in_manage_leaves_the_link(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        for job in ("structure", "grouting"):
            self.assign(job, "Ramesh")
        token = self.token_of(self.send_links("Ramesh")[self.id])
        self.send_photos(token, "structure", ["photo_1", "photo_2"])
        self.send_photos(token, "grouting", ["photo_1"])
        self.assertEqual(self.scope(token), ["structure", "grouting"])  # both sent and done: look only
        with mock.patch.object(work_steps.activity, "record", mock.AsyncMock()):
            with self.assertRaises(HTTPException) as e:                 # Manage can't untick a step with photos…
                run(work_steps.set_step(self.db, self.id, "structure", status="pending", completed_date=None,
                                        user=self.admin))
            self.assertEqual(e.exception.status_code, 409)
            self.assertIn("Site work → Reset", e.exception.detail)
            # …only the reset can (it unticks the site's ticks).
            run(work_steps.untick(self.db, self.id, ["structure", "cement_grouting"], source="manage", user=self.admin))
        self.assertEqual(self.scope(token), [])                         # un-ticked, not assigned: gone
        self.assign("structure", "Ramesh")                              # given again: his to send again
        self.assertEqual(self.scope(token), ["structure"])
        self.assertEqual(self.locked(token), {})
        self.send_photos(token, "structure", ["photo_1", "photo_2"])
        self.assertIn("structure", self.steps_done())

    # ── Wiring & inverter: one job; the panels worker may send it too ──

    def test_wiring_and_inverter_are_one_job_both_stay_until_both_are_sent(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("wiring", "Sunil")
        sunil = self.token_of(self.send_links("Sunil")[self.id])
        self.assertEqual(self.scope(sunil), ["wiring", "inverter"])
        self.send_photos(sunil, "wiring", ["acdb_dcdb"])                # wiring first…
        self.assertIn("wiring", self.stored()["today_assign"])         # …the job is still his (inverter left)
        self.assertEqual(self.scope(sunil), ["wiring", "inverter"])
        self.assertEqual(self.locked(sunil), {})
        self.send_photos(sunil, "inverter", ["inverter", "label"])               # …then the inverter: not refused
        done = self.steps_done()
        self.assertEqual(done["inverter"]["performed_by"], "Sunil")
        self.assertTrue(all(k in done for k in site.PART_STEPS["wiring"]))
        self.assertNotIn("wiring", self.stored().get("today_assign") or {})   # both in: job finished
        self.assertEqual(self.scope(sunil), ["wiring", "inverter"])     # still shown, his to correct
        self.assertEqual(self.locked(sunil), {})
        self.send_photos(sunil, "inverter", ["inverter", "label"])      # a correction goes through

    def test_inverter_first_then_wiring_is_not_refused(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("wiring", "Sunil")
        sunil = self.token_of(self.send_links("Sunil")[self.id])
        self.send_photos(sunil, "inverter", ["inverter", "label"])
        self.assertNotIn("wiring", self.steps_done())                  # each send ticks only its own steps
        self.send_photos(sunil, "wiring", ["earthing"])
        self.assertIn("wiring", self.steps_done())

    def test_wiring_ticked_in_manage_can_still_be_sent(self):
        from app.services import work_steps
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("wiring", "Ramesh")
        ramesh = self.token_of(self.send_links("Ramesh")[self.id])
        with mock.patch.object(work_steps.activity, "record", mock.AsyncMock()):
            run(installations_group_done(self, "2026-12-01"))
        self.assertEqual(self.scope(ramesh), ["wiring", "inverter"])    # inverter still open: job still his
        self.assertEqual(self.locked(ramesh), {})                       # done by hand, no photos: open
        self.send_photos(ramesh, "inverter", ["inverter", "label"])              # inverter in: job finished
        self.assertEqual(self.locked(ramesh), {})                       # his own send stays editable
        self.send_photos(ramesh, "wiring", ["earthing"])                # the Manage tick is taken over
        done = self.steps_done()
        self.assertTrue(all(done[k]["source"] == "site" and done[k]["performed_by"] == "Ramesh"
                            for k in site.PART_STEPS["wiring"]))
        self.assertEqual(set(self.stored()["site"]["wiring"]["ticked"]), set(site.PART_STEPS["wiring"]))

    def test_panels_worker_may_send_wiring_and_inverter(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("panels", "Ramesh")
        self.assign("wiring", "Sunil")                                  # given to Sunil, nothing sent yet
        ramesh = self.token_of(self.send_links("Ramesh")[self.id])
        sunil = self.token_of(self.send_links("Sunil")[self.id])
        self.assertEqual(self.scope(ramesh), ["panels", "wiring", "inverter"])
        self.assertEqual(self.locked(ramesh), {})
        self.send_photos(ramesh, "inverter", ["inverter", "label"])              # Ramesh had it: he sends it
        self.assertEqual(self.steps_done()["inverter"]["performed_by"], "Ramesh")
        self.assertEqual(self.locked(sunil), {"inverter": {"why": "sent", "by": "Ramesh"}})
        with self.assertRaises(HTTPException) as e:                    # Sunil can only look at it now
            self.send_photos(sunil, "inverter", ["inverter", "label"])
        self.assertIn("Ramesh", e.exception.detail)
        self.send_photos(sunil, "wiring", ["acdb_dcdb"])                # the wiring is still Sunil's to send
        self.assertEqual(self.locked(ramesh), {"wiring": {"why": "sent", "by": "Sunil"}})

    def test_panels_worker_keeps_wiring_after_the_panels_are_done(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("panels", "Ramesh")
        ramesh = self.token_of(self.send_links("Ramesh")[self.id])
        self.upload("panels", "installation")
        with mock.patch.object(site, "_later"):
            run(site.site_send(ramesh, "panels", site.SendIn(geo={"lat": 20.45, "lng": 75.01},
                device_key=PHONE_A, serials=[{"how": "scan", "value": v} for v in ("41434022", "41434319")],
                photos={"installation": True})))
        self.assertNotIn("panels", self.stored().get("today_assign") or {})   # panels job finished
        self.assertEqual(self.scope(ramesh), ["panels", "wiring", "inverter"])
        self.assertEqual(self.locked(ramesh), {})                       # his panels: still his to correct
        self.send_photos(ramesh, "wiring", ["acdb_dcdb"])               # same visit, sent afterwards
        self.assertEqual(self.steps_done()["wiring"]["performed_by"], "Ramesh")
        self.assign("wiring", "Sunil")                                  # given to Sunil later: the panels
        self.assertEqual(self.scope(ramesh), ["panels", "wiring", "inverter"])   # worker still sees both,
        self.assertEqual(self.locked(ramesh), {})                       # his own sends stay his
        self.assertEqual(self.locked(self.token_of(self.send_links("Sunil")[self.id])),
                         {"wiring": {"why": "sent", "by": "Ramesh"}})   # Sunil only looks at Ramesh's wiring

    def test_panels_sent_keeps_wiring_even_if_the_link_was_sent_for_something_else(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("structure", "Ramesh")
        ramesh = self.token_of(self.send_links("Ramesh")[self.id])     # link sent for the structure only
        self.assign("panels", "Ramesh")                                 # panels given later, not sent again
        self.upload("panels", "installation")
        with mock.patch.object(site, "_later"):
            run(site.site_send(ramesh, "panels", site.SendIn(geo={"lat": 20.45, "lng": 75.01},
                device_key=PHONE_A, serials=[{"how": "scan", "value": v} for v in ("41434022", "41434319")],
                photos={"installation": True})))
        self.assertIn("wiring", self.scope(ramesh))                     # he sent the panels: still his to send
        self.send_photos(ramesh, "inverter", ["inverter", "label"])

    def test_old_link_jobs_naming_the_inverter_still_work(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}})
        self.assign("wiring", "Sunil")
        link = self.send_links("Sunil")[self.id]
        self.raw.customers.update_one({"_id": self.oid, "site.links.worker": "Sunil"},
                                      {"$set": {"site.links.$.jobs": ["inverter"]}})
        again = self.send_links("Sunil")[self.id]
        self.assertEqual(again["url"], link["url"])
        self.assertEqual(again["jobs"], ["wiring"])


async def installations_group_done(test, day):
    from app.services import work_steps
    keys = list(site.PART_STEPS["wiring"])
    await work_steps.tick(test.db, test.id, keys, source="manage", user=test.admin, completed_date=day)


@unittest.skipIf(mongomock is None, "pip install mongomock")
class SiteLinkTest(_SiteBase):
    def test_expired_and_cancelled_links_refused(self):
        sunil = self.token_for("Sunil")
        run(site.cancel_site_link(self.id, worker="Ramesh", user=self.admin))
        with self.assertRaises(HTTPException) as e:
            run(site.open_site_link(self.token))
        self.assertEqual(e.exception.status_code, 410)
        run(site.open_site_link(sunil))
        run(site.cancel_site_link(self.id, worker=None, user=self.admin))
        with self.assertRaises(HTTPException):
            run(site.open_site_link(sunil))
        token = self.token_for("Ramesh")
        past = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
        links = self.stored()["site"]["links"]
        links[-1]["expires_at"] = past
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"site.links": links}})
        with self.assertRaises(HTTPException) as e:
            run(site.open_site_link(token))
        self.assertEqual(e.exception.status_code, 410)
        with self.assertRaises(HTTPException) as e:
            run(site.open_site_link("nope"))
        self.assertEqual(e.exception.status_code, 404)

    def test_open_shows_the_link_worker_fixed(self):
        data = run(site.open_site_link(self.token))["data"]
        self.assertEqual(data["customer"]["name"], "Amit Patil")
        self.assertEqual(data["customer"]["panels"], 2)
        # The page's "Share on WhatsApp" repeats the Today message's details.
        self.assertIn("pin", data["customer"])
        self.assertIn("dealer", data["customer"])
        self.assertEqual(data["worker"], "Ramesh")
        self.assertNotIn("workers", data)
        self.assertIsNone(data["parts"]["panels"])

    def test_old_shared_link_is_refused_but_its_work_stays(self):
        future = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"site.link": {"token": "shared-1", "expires_at": future}}})
        with self.assertRaises(HTTPException) as e:
            run(site.open_site_link("shared-1"))
        self.assertEqual(e.exception.status_code, 410)
        self.assertIn("your own link", e.exception.detail)
        body = dict(serials=[{"how": "scan", "value": "41434022"}], photos={"installation": True})
        with self.assertRaises(HTTPException) as e:
            run(site.site_send("shared-1", "panels", site.SendIn(device_key=PHONE_A, **body)))
        self.assertEqual(e.exception.status_code, 410)
        # A part sent from a shared link before (no `owner`, a device) belongs to
        # its worker: their own link may change it, nobody else's.
        self.send_panels(worker="Sunil", device=PHONE_B)
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site.panels.owner": ""}})
        with self.assertRaises(HTTPException):
            self.send_panels()
        self.send_panels(worker="Sunil", device=PHONE_A)

    def test_panels_send_saves_serials_ticks_step_and_uses_photo(self):
        self.send_panels()
        c = self.stored()
        self.assertEqual(c["site_panel_serials"], ["41434022", "41434319"])
        self.assertEqual(c["site"]["panels"]["worker"], "Ramesh")
        done = self.steps_done()
        self.assertEqual(set(done), {"panels"})
        self.assertEqual(done["panels"]["performed_by"], "Ramesh")
        self.photo.assert_awaited_once()
        self.assertTrue(c["site"]["panels"]["photo_applied"] or self.stored()["site"]["panels"]["photo_applied"])
        self.assertEqual(self.recorded.await_args_list[-1].args[0], "site_part_sent")

    def test_scanned_panels_keep_the_label_photo_they_were_read_from(self):
        self.upload("panels", "installation", "label_1", "label_2")
        heads = []
        with mock.patch.object(storage, "object_size", lambda key: heads.append(key) or self.uploaded.get(key)):
            self.send("panels", serials=[{"how": "scan", "value": "41434022"}, {"how": "photo"}],
                      photos={"installation": True, "label_1": True, "label_2": True})
        self.assertEqual(heads, [])   # one LIST of the folder, no HEAD per photo
        rows = self.stored()["site"]["panels"]["serials"]
        self.assertEqual(rows[0], {"value": "41434022", "how": "scan", "format": None, "photo": "label_1"})
        self.assertEqual(rows[1]["photo"], "label_2")
        review = run(site.get_site_work(self.id, self.admin))["data"]
        self.assertEqual([r["photo"] for r in review["panel_rows"]], ["label_1", "label_2"])
        self.assertEqual(set(review["parts"]["panels"]["photos"]), {"installation", "label_1", "label_2"})
        # A scan sent without its picture (older page) is still fine.
        self.send_panels()
        self.assertNotIn("photo", self.stored()["site"]["panels"]["serials"][0])

    def test_office_rotation_is_remembered(self):
        self.send_panels()
        rotate = lambda deg, slot="installation", part="panels": run(site.rotate_site_photo(
            self.id, part, site.RotateIn(slot=slot, degrees=deg), user=self.admin))
        rotate(90)
        review = run(site.get_site_work(self.id, self.admin))["data"]
        self.assertEqual(review["parts"]["panels"]["rotations"], {"installation": 90})
        self.assertEqual(self.recorded.await_args_list[-1].args[0], "site_photo_rotated")
        for bad in ((45, "installation", "panels"), (90, "label_9", "panels"), (90, "installation", "roof")):
            with self.assertRaises(HTTPException):
                rotate(*bad)
        # Sent again with the same photo: still turned. A retaken one starts upright.
        self.send_panels()
        self.assertEqual(self.stored()["site"]["panels"]["photos"]["installation"]["rotate"], 90)
        self.uploaded[sc.photo_key(self.id, "panels", "installation")] = 120 * 1024
        self.send("panels", serials=[{"how": "scan", "value": "41434022"}, {"how": "scan", "value": "41434319"}],
                  photos={"installation": True})
        self.assertEqual(run(site.get_site_work(self.id, self.admin))["data"]["parts"]["panels"]["rotations"], {})
        rotate(270)
        rotate(0)
        self.assertEqual(run(site.get_site_work(self.id, self.admin))["data"]["parts"]["panels"]["rotations"], {})

    def test_photo_must_be_uploaded_and_small(self):
        with self.assertRaises(HTTPException) as e:
            self.send("panels", serials=[{"how": "scan", "value": "41434022"}, {"how": "scan", "value": "41434319"}],
                      photos={"installation": True})
        self.assertIn("hasn't finished uploading", e.exception.detail)
        self.uploaded[sc.photo_key(self.id, "panels", "installation")] = 900 * 1024
        with self.assertRaises(HTTPException) as e:
            self.send("panels", serials=[{"how": "scan", "value": "41434022"}, {"how": "scan", "value": "41434319"}],
                      photos={"installation": True})
        self.assertIn("too large", e.exception.detail)

    def test_only_the_sender_may_change_a_part(self):
        self.send_panels()
        with self.assertRaises(HTTPException) as e:          # another worker
            self.send_panels(worker="Sunil", device=PHONE_B)
        self.assertEqual(e.exception.status_code, 403)
        self.assertIn("Ramesh", e.exception.detail)
        self.assertTrue(run(site.open_site_link(self.token))["data"]["parts"]["panels"]["mine"])
        self.assertFalse(run(site.open_site_link(self.token_for("Sunil")))["data"]["parts"]["panels"]["mine"])
        self.send_panels(serials=("41434022", "41446001"), device=PHONE_B)   # the sender, from any phone
        self.assertEqual(self.stored()["site_panel_serials"], ["41434022", "41446001"])
        self.assertEqual(self.stored()["site"]["panels"]["send_count"], 2)
        # The admin lets someone else send it.
        run(site.clear_part_owner(self.id, "panels", user=self.admin))
        self.send_panels(worker="Sunil", device=PHONE_B)
        self.assertEqual(self.stored()["site"]["panels"]["worker"], "Sunil")

    def test_a_panel_on_another_customer_is_refused(self):
        self.raw.customers.insert_one({"CONSUMER_NAME": "Other", "site_panel_serials": ["41434319"]})
        with self.assertRaises(HTTPException) as e:
            self.send_panels()
        self.assertEqual(e.exception.status_code, 409)
        self.assertIn("Other", e.exception.detail)
        self.raw.customers.delete_many({"CONSUMER_NAME": "Other"})  # raw mongomock (sync)
        self.raw.customers.insert_one({"CONSUMER_NAME": "Other", "dcr": {"serials": ["41434022"]}})
        with self.assertRaises(HTTPException):
            self.send_panels()

    def test_office_photo_is_kept_until_admin_picks_the_site_one(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"uploads": {"installation": True}}})
        self.send_panels()
        self.photo.assert_not_awaited()
        self.assertTrue(self.stored()["site"]["panels"]["photo_waiting"])
        run(site.use_site_photo(self.id, user=self.admin))
        self.photo.assert_awaited_once()
        self.assertFalse(self.stored()["site"]["panels"]["photo_waiting"])

    def test_wiring_ticks_the_whole_group_without_photos(self):
        self.send("wiring")
        self.assertEqual(set(self.steps_done()), {"wiring", "earthing_la", "acdb", "dcdb", "generation_meter"})

    def test_a_send_takes_over_a_manage_tick(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"installation_steps": [
            {"key": "panels", "status": "done", "completed_date": "2026-11-01", "performed_by": "Sunil",
             "source": "manage"}]}})
        day = (local_today() - timedelta(days=1)).isoformat()
        self.send_panels(taken={"installation": {"at": f"{day}T17:05:00+05:30", "how": "camera"}})
        step = self.steps_done()["panels"]
        self.assertEqual((step["completed_date"], step["performed_by"], step["source"]), (day, "Ramesh", "site"))
        self.assertEqual(self.stored()["site"]["panels"]["ticked"], ["panels"])
        self.assertEqual(self.stored()["site"]["panels"]["work_day"], day)

    def test_the_photos_day_is_the_work_day(self):
        day = (local_today() - timedelta(days=3)).isoformat()
        self.upload("structure", "photo_1", "photo_2")
        self.send("structure", photos={"photo_1": True, "photo_2": True},
                  taken={"photo_1": {"at": f"{day}T09:00:00+05:30", "how": "camera"},
                         "photo_2": {"at": f"{day}T23:50:00Z", "how": "exif"}})   # the next day in India
        nxt = (local_today() - timedelta(days=2)).isoformat()
        self.assertEqual(self.steps_done()["structure"]["completed_date"], nxt)
        part = self.stored()["site"]["structure"]
        self.assertEqual(part["photos"]["photo_1"]["taken_how"], "camera")
        self.assertTrue(any("different days" in n for n in part["day_notes"]))
        self.send("structure", photos={"photo_1": True, "photo_2": True})       # resent unchanged: times kept
        self.assertEqual(self.stored()["site"]["structure"]["work_day"], nxt)

    def test_no_capture_time_uses_the_send_day(self):
        self.upload("structure", "photo_1", "photo_2")
        self.send("structure", photos={"photo_1": True, "photo_2": True},
                  taken={"photo_1": {"at": "2031-01-01T10:00:00+05:30", "how": "camera"}})   # in the future
        self.assertEqual(self.steps_done()["structure"]["completed_date"], local_today().isoformat())
        notes = self.stored()["site"]["structure"]["day_notes"]
        self.assertTrue(any("impossible" in n for n in notes) and any("unknown" in n for n in notes))
        attention = run(site.list_site_work(self.admin))["data"]["rows"][0]["attention"]
        self.assertTrue(any(a.startswith("Structure: Capture date unknown") for a in attention))

    def test_installation_date_moved_after_documents_asks_to_remake_them(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {
            "doc_started_at": "2026-01-01T00:00:00+00:00",
            "installation_steps": [{"key": "panels", "status": "done", "completed_date": "2026-11-01",
                                    "performed_by": "Sunil", "source": "manage"}]}})
        day = (local_today() - timedelta(days=1)).isoformat()
        self.send_panels(taken={"installation": {"at": f"{day}T12:00:00+05:30", "how": "camera"}})
        moved = self.stored()["site"]["panels"]["install_date_changed"]
        self.assertEqual((moved["from"], moved["to"]), ("2026-11-01", day))
        attention = run(site.list_site_work(self.admin))["data"]["rows"][0]["attention"]
        self.assertTrue(any("make the documents again" in a for a in attention))
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"doc_started_at": "2099-01-01T00:00:00+00:00"}})
        attention = run(site.list_site_work(self.admin))["data"]["rows"][0]["attention"]
        self.assertFalse(any("make the documents again" in a for a in attention))   # made again since

    def test_photos_without_location_are_refused(self):
        self.upload("panels", "installation")
        self.upload("inverter", "inverter", "label")
        for bad in (None, {"lat": None, "reason": "Location permission refused"}):
            with self.assertRaises(HTTPException) as e:
                self.send_panels(geo=bad)
            self.assertEqual(e.exception.status_code, 422)
            self.assertIn("turn on Location", e.exception.detail)
        with self.assertRaises(HTTPException) as e:
            self.send("inverter", photos={"inverter": True, "label": True},
                      photo_geo={"inverter": {"lat": 20.45, "lng": 75.01}})
        self.assertIn("Serial number sticker", e.exception.detail)
        self.assertNotIn("inverter", self.steps_done())

    def test_inverter_photo_location_is_kept(self):
        self.send_inverter()
        stored = lambda: self.stored()["site"]["inverter"]["photos"]["inverter"]
        self.assertEqual((stored()["geo"]["lat"], stored()["geo"]["source"]), (20.45, "camera"))
        self.send_inverter(photo_geo={})                                   # the same photo again: kept
        self.assertEqual(stored()["geo"]["lat"], 20.45)
        self.uploaded[sc.photo_key(self.id, "inverter", "inverter")] = 99   # a retaken one needs its own
        with self.assertRaises(HTTPException):
            self.send("inverter", photos={"inverter": True, "label": True}, photo_geo={})

    def test_badge_photos_of_every_part_keep_their_location(self):
        geo = {"lat": 20.45, "lng": 75.01, "accuracy": 9, "source": "camera", "badge": True, "address": "Chalisgaon"}
        self.upload("wiring", "earthing", "gen_meter")
        self.send("wiring", photos={"earthing": True, "gen_meter": True}, photo_geo={"earthing": geo, "acdb": geo})
        photos = self.stored()["site"]["wiring"]["photos"]
        self.assertTrue(photos["earthing"]["geo"]["badge"])
        self.assertEqual(photos["earthing"]["geo"]["address"], "Chalisgaon")
        self.assertNotIn("geo", photos["gen_meter"])                       # from the gallery: not refused

    def test_site_location_is_stored_on_the_customer(self):
        loc = lambda: self.stored().get("site_location")
        self.upload("wiring", "earthing")
        self.send("wiring", photos={"earthing": True})                     # no location: nothing stored, not refused
        self.assertIsNone(loc())
        self.send("wiring", photos={"earthing": True}, location={"lat": 20.41, "lng": 75.0, "accuracy": 12})
        self.assertEqual((loc()["lat"], loc()["part"]), (20.41, "wiring"))
        self.send_inverter()
        self.assertEqual((loc()["lat"], loc()["part"]), (20.45, "inverter"))
        self.send_panels(geo={"lat": 20.46, "lng": 75.02, "accuracy": 8, "source": "camera"})
        self.assertEqual((loc()["lat"], loc()["part"]), (20.46, "panels"))
        self.send("wiring", photos={"earthing": True}, location={"lat": 20.42, "lng": 75.0, "accuracy": 5})
        self.assertEqual(loc()["part"], "panels")                          # the installation photo's stays
        out = run(site.get_site_work(self.id, self.admin))["data"]
        self.assertEqual(out["location"]["lat"], 20.46)

    def test_rough_location_never_replaces_a_good_one(self):
        self.send_inverter()
        self.send_panels(geo={"lat": 21.0, "lng": 76.0, "accuracy": 2000, "source": "camera"})
        self.assertEqual(self.stored()["site_location"]["part"], "inverter")

    def test_a_copied_location_does_not_hide_a_rough_one(self):
        from app.services.site_location import location_from
        got = location_from({"panels": {"geo": {"lat": 21.0, "lng": 76.0, "accuracy": 2000, "source": "camera"}},
                             "inverter": {"photos": {"inverter": {"geo": {"lat": 21.0, "lng": 76.0, "source": "site"}}}}})
        self.assertEqual((got["part"], got["accuracy"]), ("panels", 2000))

    def test_reset_falls_back_to_the_next_location(self):
        self.send_inverter()
        self.send_panels()
        for part, left in (("panels", "inverter"), ("inverter", None)):
            base = {part: self.stored()["site"][part]["sent_at"]}
            run(site.reset_site_work(self.id, site.ResetIn(parts=[part], untick=[], base=base), user=self.admin))
            self.assertEqual((self.stored().get("site_location") or {}).get("part"), left)

    def test_older_customers_get_their_location_once(self):
        from app.services.site_location import fill_locations
        self.send_panels()
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site_location": ""}})
        self.assertEqual(run(fill_locations(site.get_db())), 1)
        self.assertEqual(self.stored()["site_location"]["lat"], 20.45)
        self.assertEqual(run(fill_locations(site.get_db())), 0)

    def test_geo_is_kept_and_checked(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"PIN_CODE": "411001"}})
        self.send_panels(geo={"lat": 20.45, "lng": 75.01, "accuracy": 9, "postcode": "424101", "source": "camera"})
        self.assertEqual(self.stored()["site"]["panels"]["geo"]["postcode"], "424101")
        rows = run(site.list_site_work(self.admin))["data"]["rows"]
        self.assertIn("Installation photo taken at PIN 424101 (customer: 411001)", rows[0]["attention"])
        self.send_panels(serials=("41434022", "41446001"), geo=None)   # resent without a new photo: geo kept
        self.assertEqual(self.stored()["site"]["panels"]["geo"]["lat"], 20.45)
        review = run(site.get_site_work(self.id, self.admin))["data"]
        self.assertEqual(review["parts"]["panels"]["geo"]["accuracy"], 9)

    def test_inverter_serial_saved_and_step_ticked(self):
        with self.assertRaises(HTTPException) as e:
            self.send("inverter")
        self.assertIn("photo 1", e.exception.detail)
        self.send_inverter(worker="Sunil", device=PHONE_B)
        self.assertEqual(self.stored()["INVERTER_SR_NO"], "OXUS13626ALJ208")
        self.assertEqual(self.steps_done()["inverter"]["performed_by"], "Sunil")

    def test_inverter_serial_without_photos_is_refused(self):
        with self.assertRaises(HTTPException):
            self.send("inverter", serial={"how": "scan", "value": "OXUS13626ALJ208"})
        self.assertNotIn("inverter", self.steps_done())

    def test_joined_inverter_photo_reaches_the_office(self):
        self.raw.customers.insert_one({"CONSUMER_NAME": self.stored()["CONSUMER_NAME"], "CONSUMER_NO": "1"})
        self.send_inverter()
        out = run(site.get_site_work(self.id, self.admin))["data"]
        self.assertEqual(set(out["parts"]["inverter"]["photos"]), {"inverter", "label", "joined"})
        self.assertTrue(out["inverter_file_name"].endswith(" install inverter photo.jpg"))
        self.assertTrue(out["inverter_file_name"].startswith(self.stored()["CONSUMER_NAME"]))
        self.send("inverter", photos={"inverter": True, "label": True})     # couldn't be joined: the old one goes
        self.assertNotIn("joined", self.stored()["site"]["inverter"]["photos"])

    def test_inverter_photo_without_serial_ticks_the_step(self):
        self.upload("inverter", "inverter", "label")
        self.send("inverter", photos={"inverter": True, "label": True})
        # Like the panels: the step is done at once, the serial comes later.
        step = self.steps_done()["inverter"]
        self.assertEqual((step["performed_by"], step["source"]), ("Ramesh", "site"))
        self.assertIsNone(self.stored().get("INVERTER_SR_NO"))
        self.assertIn("Inverter serial not sent", run(site.list_site_work(self.admin))["data"]["rows"][0]["attention"])
        # The office types it from the inverter photo: saved; the tick stays the worker's.
        run(site.edit_inverter_serial(self.id, site.InverterSerialEdit(value="oxus13626alj208", base=None), user=self.admin))
        self.assertEqual(self.stored()["INVERTER_SR_NO"], "OXUS13626ALJ208")
        self.assertEqual(self.steps_done()["inverter"]["tick_id"], step["tick_id"])
        self.assertNotIn("Inverter serial", " ".join(run(site.list_site_work(self.admin))["data"]["rows"][0]["attention"]))

    def test_office_serial_ticks_a_step_unticked_since(self):
        self.upload("inverter", "inverter", "label")
        self.send("inverter", photos={"inverter": True, "label": True})
        run(work_steps.untick(self.db, self.id, ["inverter"], source="manage", user=self.admin))
        run(site.edit_inverter_serial(self.id, site.InverterSerialEdit(value="oxus13626alj208", base=None), user=self.admin))
        step = next(x for x in self.stored()["installation_steps"] if x["key"] == "inverter")
        self.assertEqual((step["status"], step["performed_by"], step["ticked_by"]), ("done", "Ramesh", self.admin["name"]))

    def test_inverter_label_photo_ticks_the_step(self):
        self.upload("inverter", "label", "inverter")
        self.send("inverter", serial={"how": "photo"}, photos={"label": True, "inverter": True})
        self.assertIn("inverter", self.steps_done())
        self.assertIn("Inverter serial to read from photo", run(site.list_site_work(self.admin))["data"]["rows"][0]["attention"])
        run(site.edit_inverter_serial(self.id, site.InverterSerialEdit(value="oxus13626alj208", base=None), user=self.admin))
        self.assertEqual(self.stored()["INVERTER_SR_NO"], "OXUS13626ALJ208")
        self.assertEqual(self.steps_done()["inverter"]["performed_by"], "Ramesh")

    def test_inverter_serial_never_overwrites_a_different_saved_one(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"INVERTER_SR_NO": "OFFICE123"}})
        self.send_inverter()
        c = self.stored()
        self.assertEqual(c["INVERTER_SR_NO"], "OFFICE123")
        self.assertEqual(c["site"]["inverter"]["conflict"], "OFFICE123")
        # The worker's own earlier value may be replaced by their resend.
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"INVERTER_SR_NO": ""}})
        self.send_inverter()
        self.send_inverter("OXUS13626ALJ209")
        self.assertEqual(self.stored()["INVERTER_SR_NO"], "OXUS13626ALJ209")

    def test_admin_reads_a_label_photo_and_it_survives_a_resend(self):
        self.upload("panels", "installation", "label_2")
        self.send("panels", serials=[{"how": "scan", "value": "41434022"}, {"how": "photo"}],
                  photos={"installation": True, "label_2": True})
        review = run(site.get_site_work(self.id, self.admin))["data"]
        self.assertEqual([r["value"] for r in review["panel_rows"]], ["41434022", None])
        run(site.edit_panel_serials(self.id, site.PanelSerialsEdit(
            serials=["41434022", "41446001"], base=["41434022", None]), user=self.admin))
        self.assertEqual(self.stored()["site_panel_serials"], ["41434022", "41446001"])
        # A stale page can't overwrite it.
        with self.assertRaises(HTTPException) as e:
            run(site.edit_panel_serials(self.id, site.PanelSerialsEdit(
                serials=["41434022", "X1234567"], base=["41434022", None]), user=self.admin))
        self.assertEqual(e.exception.status_code, 409)
        self.send("panels", serials=[{"how": "scan", "value": "41434022"}, {"how": "photo"}],
                  photos={"installation": True, "label_2": True})
        self.assertEqual(self.stored()["site_panel_serials"], ["41434022", "41446001"])

    def test_upload_urls_only_for_the_owner_and_known_slots(self):
        urls = run(site.site_upload_urls(self.token, site.UploadUrlsIn(
            device_key=PHONE_A, part="panels", slots=["installation", "label_1"])))["data"]["urls"]
        self.assertEqual(urls["installation"], "put:" + sc.photo_key(self.id, "panels", "installation"))
        with self.assertRaises(HTTPException):
            run(site.site_upload_urls(self.token, site.UploadUrlsIn(
                device_key=PHONE_A, part="panels", slots=["../../x"])))
        self.send_panels()
        with self.assertRaises(HTTPException) as e:
            run(site.site_upload_urls(self.token_for("Sunil"), site.UploadUrlsIn(
                device_key=PHONE_B, part="panels", slots=["installation"])))
        self.assertEqual(e.exception.status_code, 403)

    def test_opened_is_per_person_and_new_again_after_a_send(self):
        def row(user, **kw):
            data = run(site.list_site_work(user, **kw))["data"]
            return (data["rows"] or [None])[0], data["counts"]["unopened"]

        def open_it(user):
            parts = run(site.get_site_work(self.id, user))["data"]["parts"]
            seen = {p: x["sent_at"] for p, x in parts.items() if x}
            run(site.mark_opened(self.id, site.OpenedIn(seen=seen), user=user))

        other = make_user("admin")
        self.assertNotEqual(other["_id"], self.admin["_id"])
        self.send_panels()
        self.assertEqual((row(self.admin)[0]["opened"]["state"], row(self.admin)[1]), ("new", 1))
        open_it(self.admin)
        self.assertEqual((row(self.admin)[0]["opened"]["state"], row(self.admin)[1]), ("opened", 0))
        self.assertIsNone(row(self.admin, unopened=True)[0])
        self.assertEqual(row(other)[0]["opened"]["state"], "new")        # their own mark only
        self.send_inverter()                                            # something else came in
        r, n = row(self.admin, unopened=True)
        self.assertEqual((r["opened"]["state"], r["opened"]["parts"], n), ("updated", ["inverter"], 1))
        open_it(self.admin)
        self.send_panels()                                              # the same part sent again
        self.assertEqual(row(self.admin)[0]["opened"]["parts"], ["panels"])
        open_it(self.admin)
        run(site.mark_not_opened(self.id, user=self.admin))
        self.assertEqual(row(self.admin)[0]["opened"]["state"], "new")
        with self.assertRaises(HTTPException):
            run(site.mark_opened(self.id, site.OpenedIn(seen={"roof": "x"}), user=self.admin))

    def test_review_list_and_learned_warning(self):
        for i, v in enumerate(("WS10269079601510", "WS10269079621342", "WS10269079590316")):
            self.raw.customers.insert_one({"CONSUMER_NAME": f"Old {i}", "PANEL_COMPANY": "Waaree",
                                           "site_panel_serials": [v + "X"[:0]]})
        self.send_panels()
        rows = run(site.list_site_work(self.admin))["data"]["rows"]
        self.assertEqual(rows[0]["workers"], ["Ramesh"])
        panels = next(j for j in rows[0]["jobs"] if j["part"] == "panels")
        self.assertEqual((panels["status"], panels["sent"]["serials"]), ("sent", 2))
        review = run(site.get_site_work(self.id, self.admin))["data"]
        self.assertTrue(review["panel_rows"][0]["warnings"])   # 8 digits, others are WS + 14


if __name__ == "__main__":
    unittest.main()


@unittest.skipIf(mongomock is None, "pip install mongomock")
class SiteResetTest(_SiteBase):
    """Resetting site work undoes only what the site link did."""

    def setUp(self):
        super().setUp()
        self.deleted = []
        for p in (mock.patch.object(storage, "list_objects",
                                    lambda prefix: [{"key": k} for k in self.uploaded if k.startswith(prefix)]),
                  mock.patch.object(storage, "delete_keys", lambda keys: self.deleted.extend(keys))):
            p.start()
            self.patches.append(p)

    def plan(self):
        return run(site.site_reset_plan(self.id, self.admin))["data"]

    def reset(self, parts, untick=None, cancel_links=False, base=None):
        plan = self.plan()
        if base is None:
            base = {p: (plan["parts"][p] or {}).get("sent_at") for p in parts}
        if untick is None:
            untick = [s["key"] for p in parts for s in (plan["parts"][p] or {}).get("steps") or [] if s["checked"]]
        return run(site.reset_site_work(self.id, site.ResetIn(parts=parts, untick=untick, base=base,
                                                                cancel_links=cancel_links), user=self.admin))

    def test_send_records_the_steps_it_ticked(self):
        self.send_panels()
        self.send("wiring")
        site_doc = self.stored()["site"]
        self.assertEqual(site_doc["panels"]["ticked"], ["panels"])
        self.assertEqual(set(site_doc["wiring"]["ticked"]), set(site.PART_STEPS["wiring"]))
        self.send_panels()                                   # a resend keeps the record
        self.assertEqual(self.stored()["site"]["panels"]["ticked"], ["panels"])

    def test_full_reset_clears_everything_the_site_did(self):
        self.send_panels()
        self.send("wiring")
        self.send_inverter()
        self.assertEqual(self.stored()["INVERTER_SR_NO"], "OXUS13626ALJ208")
        sunil = self.token_for("Sunil")
        out = self.reset(list(sc.PARTS), cancel_links=True)["data"]
        c = self.stored()
        self.assertFalse(out["anything_left"])
        for p in sc.PARTS:
            self.assertNotIn(p, c["site"])
        self.assertNotIn("last_sent_at", c["site"])
        self.assertNotIn("site_panel_serials", c)
        self.assertIsNone(c["INVERTER_SR_NO"])
        self.assertEqual(self.steps_done(), {})
        self.assertFalse(c["uploads"]["installation"])
        self.assertIn(sc.photo_key(self.id, "panels", "installation"), self.deleted)
        for token in (self.token, sunil):
            with self.assertRaises(HTTPException) as e:
                run(site.open_site_link(token))
            self.assertEqual(e.exception.status_code, 410)
        self.assertEqual(self.recorded.await_args_list[-1].args[0], "site_reset")
        self.send_panels(worker="Sunil")                     # a new link starts afresh
        self.assertEqual(self.stored()["site"]["panels"]["worker"], "Sunil")

    def test_office_work_is_kept(self):
        # The office typed its own inverter serial first, and ticked Net Meter.
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"INVERTER_SR_NO": "OFFICE1",
            "installation_steps": [{"key": "net_meter", "status": "done", "completed_date": "2026-12-01"}]}})
        self.send_panels()
        self.send_inverter()
        self.assertEqual(self.stored()["site"]["inverter"]["conflict"], "OFFICE1")
        plan = self.plan()
        self.assertIsNone(plan["parts"]["inverter"]["clears_serial"])
        self.reset(["panels", "inverter"])
        c = self.stored()
        self.assertEqual(c["INVERTER_SR_NO"], "OFFICE1")
        self.assertEqual(set(self.steps_done()), {"net_meter"})  # the site's ticks only

    def test_a_part_alone_and_an_office_photo_kept(self):
        self.send_panels()
        self.send("wiring")
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"site.panels.photo_applied": False}})  # office upload since
        self.reset(["wiring"])
        c = self.stored()
        self.assertIn("panels", c["site"])
        self.assertNotIn("wiring", c["site"])
        self.assertEqual(c["site"]["last_sent_at"], c["site"]["panels"]["sent_at"])
        self.assertEqual(set(self.steps_done()), {"panels"})
        run(site.open_site_link(self.token))                    # links stay
        self.reset(["panels"])
        self.assertNotIn("uploads", self.stored())               # office photo untouched
        self.assertNotIn(storage.customer_prefix(self.id) + INSTALLATION_UPLOAD_KEY, self.deleted)
        self.assertIn(sc.photo_key(self.id, "panels", "installation"), self.deleted)

    def test_parts_sent_before_ticks_were_recorded_are_guessed(self):
        self.send_panels()
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site.panels.ticked": ""}})
        steps = self.plan()["parts"]["panels"]["steps"]
        self.assertEqual([(s["key"], s["sure"], s["checked"]) for s in steps], [("panels", False, True)])
        self.send_panels()                                       # a resend keeps it "unknown"
        self.assertTrue(self.stored()["site"]["panels"]["ticks_unknown"])
        self.reset(["panels"], untick=[])                        # the admin un-checked it
        self.assertIn("panels", self.steps_done())

    def test_a_step_the_office_ticked_again_stays(self):
        self.send_panels()
        plan = self.plan()                                       # the popup offers Panels (the site's tick)
        # The office corrects the Panels date in Manage meanwhile (an untick
        # is refused: the photos came in).
        run(work_steps.set_step(self.db, self.id, "panels", status="done", completed_date="2026-12-01",
                                user=self.admin))
        run(site.reset_site_work(self.id, site.ResetIn(parts=["panels"], untick=["panels"],
                                                       base={"panels": plan["parts"]["panels"]["sent_at"]}),
                                 user=self.admin))
        self.assertEqual(self.steps_done()["panels"]["completed_date"], "2026-12-01")
        self.send_panels()                                       # sent again: the site's tick again
        self.assertEqual([s["key"] for s in self.plan()["parts"]["panels"]["steps"]], ["panels"])

    def test_stale_or_wrong_requests_refused(self):
        self.send_panels()
        with self.assertRaises(HTTPException) as e:
            self.reset(["panels"], base={"panels": "2020-01-01"})
        self.assertEqual(e.exception.status_code, 409)
        with self.assertRaises(HTTPException) as e:
            self.reset(["panels"], untick=["net_meter"])
        self.assertEqual(e.exception.status_code, 422)
        with self.assertRaises(HTTPException) as e:
            self.reset(["wiring"])
        self.assertEqual(e.exception.status_code, 404)
        self.assertIn("panels", self.stored()["site"])


class WorkDayTest(unittest.TestCase):
    """sc.work_day: the day a part's work was done = when its photos were taken."""
    today = datetime(2026, 12, 15).date()

    def test_latest_photo_day_in_india(self):
        day, notes = sc.work_day({"a": {"at": "2026-12-10T09:00:00+05:30", "how": "camera"},
                                  "b": {"at": "2026-12-12T20:00:00Z", "how": "camera"}}, self.today)
        self.assertEqual(day, "2026-12-13")            # 20:00 UTC = 01:30 the next day in India
        self.assertEqual(len(notes), 1)
        self.assertIn("different days", notes[0])

    def test_a_time_without_zone_is_india_time(self):
        self.assertEqual(sc.work_day({"a": {"at": "2026-12-14T23:30:00", "how": "exif"}}, self.today),
                         ("2026-12-14", []))

    def test_guessed_and_impossible_and_missing(self):
        day, notes = sc.work_day({"a": {"at": "2026-12-01T10:00:00+05:30", "how": "file"}}, self.today)
        self.assertEqual(day, "2026-12-01")
        self.assertTrue(any("guessed" in n for n in notes))
        day, notes = sc.work_day({"a": {"at": "2019-05-01T10:00:00+05:30", "how": "exif"}}, self.today)
        self.assertEqual(day, "2026-12-15")
        self.assertEqual(len(notes), 2)                 # impossible + unknown
        self.assertEqual(sc.work_day({}, self.today)[0], "2026-12-15")

    def test_clean_taken_keeps_only_this_sends_photos(self):
        out = sc.clean_taken({"photo_1": {"at": "2026-12-01T10:00:00+05:30", "how": "camera"},
                              "photo_9": {"at": "2026-12-01T10:00:00+05:30", "how": "camera"},
                              "serial": {"at": "2026-12-01T10:00:00+05:30", "how": "weird"},
                              "photo_2": {"at": "not a date"}}, {"photo_1", "photo_2"})
        self.assertEqual(out, {"photo_1": {"at": "2026-12-01T10:00:00+05:30", "how": "camera"},
                               "serial": {"at": "2026-12-01T10:00:00+05:30", "how": "file"}})


@unittest.skipIf(mongomock is None, "pip install mongomock")
class ManageUntickLockTest(_SiteBase):
    """A step whose site photos came in can't be un-ticked in Manage; its
    date and "Done by" can still be corrected."""

    def test_group_untick_refused_date_edit_allowed(self):
        self.send("wiring")
        keys = list(site.PART_STEPS["wiring"])
        with self.assertRaises(HTTPException) as e:
            run(work_steps.set_group(self.db, self.id, "wiring", done_keys=keys[1:], completed_date=None,
                                     performed_by="Ramesh", user=self.admin))
        self.assertEqual(e.exception.status_code, 409)
        self.assertIn("Ramesh's site link", e.exception.detail)
        out = run(work_steps.set_group(self.db, self.id, "wiring", done_keys=keys, completed_date="2026-12-01",
                                       performed_by="Ramesh", user=self.admin))
        self.assertEqual({s["completed_date"] for s in out["steps"] if s["key"] in keys}, {"2026-12-01"})
        self.assertEqual(set(out["locks"]), set(keys))

    def test_manage_shows_which_steps_are_locked(self):
        from app.routers import installations
        self.send("wiring")
        with mock.patch.object(installations, "get_db", lambda: self.db):
            data = run(installations.get_installation(self.id, user=self.admin))["data"]
        locked = {s["key"]: s["site_lock"] for s in data["steps"] if s.get("site_lock")}
        self.assertEqual(locked, {k: "Ramesh" for k in site.PART_STEPS["wiring"]})

    def test_other_steps_still_untick(self):
        self.send("wiring")
        run(work_steps.set_step(self.db, self.id, "painting", status="done", completed_date="2026-12-01",
                                user=self.admin))
        run(work_steps.set_step(self.db, self.id, "painting", status="pending", completed_date=None,
                                user=self.admin))
        self.assertNotIn("painting", self.steps_done())
