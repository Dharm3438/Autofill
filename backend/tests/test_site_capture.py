"""Site work link: workers send panel / wiring / inverter work from site; it is
saved at once (serials, steps, installation photo) and only the sender may
change it. Run: python -m unittest tests.test_site_capture (needs mongomock).
"""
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
from app.routers import site  # noqa: E402
from app.services import activity, storage  # noqa: E402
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
        self.assertEqual(shape["prefix"], "WS")
        self.assertIsNone(sc.shape_warning("WS10269079601599", shape))
        self.assertTrue(sc.shape_warning("A09A520EAFE7", shape))
        self.assertIsNone(sc.serial_shape(["A", "B"]))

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


@unittest.skipIf(mongomock is None, "pip install mongomock")
class SiteLinkTest(unittest.TestCase):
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
            mock.patch.object(storage, "presigned_put_url", lambda key, s, ct: f"put:{key}"),
            mock.patch.object(storage, "presigned_url", lambda key, s: f"get:{key}"),
            mock.patch.object(storage, "download_bytes", lambda key: b"jpg"),
            mock.patch.object(site, "store_installation_photo", self.photo),
            mock.patch.object(activity, "record", self.recorded),
        ]
        for p in self.patches:
            p.start()
        workers_service.forget_workers()
        self.token = self.link()["url"].rsplit("/", 1)[-1]

    def tearDown(self):
        for p in self.patches:
            p.stop()
        workers_service.forget_workers()

    # helpers
    def link(self, **kw):
        return run(site.make_site_link(self.id, user=self.admin, **{"renew": False, **kw}))["data"]

    def upload(self, part, *slots):
        for s in slots:
            self.uploaded[sc.photo_key(self.id, part, s)] = 150 * 1024

    def send(self, part, worker="Ramesh", device=PHONE_A, **body):
        return run(site.site_send(self.token, part, site.SendIn(device_key=device, worker=worker, **body)))

    def send_panels(self, serials=("41434022", "41434319"), **kw):
        self.upload("panels", "installation")
        return self.send("panels", serials=[{"how": "scan", "value": v} for v in serials],
                         photos={"installation": True}, **kw)

    def stored(self):
        return self.raw.customers.find_one({"_id": self.oid})

    def steps_done(self):
        return {s["key"]: s for s in self.stored().get("installation_steps") or [] if s["status"] == "done"}

    # tests
    def test_link_is_reused_until_renewed(self):
        self.assertEqual(self.link()["url"].rsplit("/", 1)[-1], self.token)
        new = self.link(renew=True)["url"].rsplit("/", 1)[-1]
        self.assertNotEqual(new, self.token)
        with self.assertRaises(HTTPException) as e:
            run(site.open_site_link(self.token))
        self.assertEqual(e.exception.status_code, 404)

    def test_expired_and_cancelled_links_refused(self):
        run(site.cancel_site_link(self.id, user=self.admin))
        with self.assertRaises(HTTPException) as e:
            run(site.open_site_link(self.token))
        self.assertEqual(e.exception.status_code, 410)
        token = self.link()["url"].rsplit("/", 1)[-1]
        past = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"site.link.expires_at": past}})
        with self.assertRaises(HTTPException) as e:
            run(site.open_site_link(token))
        self.assertEqual(e.exception.status_code, 410)

    def test_open_shows_customer_and_workers(self):
        data = run(site.open_site_link(self.token))["data"]
        self.assertEqual(data["customer"]["name"], "Amit Patil")
        self.assertEqual(data["customer"]["panels"], 2)
        self.assertEqual(data["workers"], ["Ramesh", "Sunil"])
        self.assertIsNone(data["parts"]["panels"])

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
        with self.assertRaises(HTTPException):               # same name, other phone
            self.send_panels(device=PHONE_B)
        self.send_panels(serials=("41434022", "41446001"))   # the sender may change it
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

    def test_done_step_keeps_its_date_and_worker(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"installation_steps": [
            {"key": "panels", "status": "done", "completed_date": "2026-11-01", "performed_by": "Sunil"}]}})
        self.send_panels()
        self.assertEqual(self.steps_done()["panels"]["completed_date"], "2026-11-01")
        self.assertEqual(self.steps_done()["panels"]["performed_by"], "Sunil")

    def test_inverter_serial_saved_and_step_ticked(self):
        self.send("inverter", worker="Sunil", device=PHONE_B, serial={"how": "scan", "value": "OXUS13626ALJ208"})
        self.assertEqual(self.stored()["INVERTER_SR_NO"], "OXUS13626ALJ208")
        self.assertEqual(self.steps_done()["inverter"]["performed_by"], "Sunil")

    def test_inverter_label_photo_waits_for_the_office(self):
        self.upload("inverter", "label")
        self.send("inverter", serial={"how": "photo"}, photos={"label": True})
        self.assertNotIn("inverter", self.steps_done())
        self.assertIn("Inverter serial to read from photo", run(site.list_site_work(self.admin))["data"]["rows"][0]["attention"])
        run(site.edit_inverter_serial(self.id, site.InverterSerialEdit(value="oxus13626alj208", base=None), user=self.admin))
        self.assertEqual(self.stored()["INVERTER_SR_NO"], "OXUS13626ALJ208")
        self.assertEqual(self.steps_done()["inverter"]["performed_by"], "Ramesh")

    def test_inverter_serial_never_overwrites_a_different_saved_one(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"INVERTER_SR_NO": "OFFICE123"}})
        self.send("inverter", serial={"how": "scan", "value": "OXUS13626ALJ208"})
        c = self.stored()
        self.assertEqual(c["INVERTER_SR_NO"], "OFFICE123")
        self.assertEqual(c["site"]["inverter"]["conflict"], "OFFICE123")
        # The worker's own earlier value may be replaced by their resend.
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"INVERTER_SR_NO": ""}})
        self.send("inverter", serial={"how": "scan", "value": "OXUS13626ALJ208"})
        self.send("inverter", serial={"how": "scan", "value": "OXUS13626ALJ209"})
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
            device_key=PHONE_A, worker="Ramesh", part="panels", slots=["installation", "label_1"])))["data"]["urls"]
        self.assertEqual(urls["installation"], "put:" + sc.photo_key(self.id, "panels", "installation"))
        with self.assertRaises(HTTPException):
            run(site.site_upload_urls(self.token, site.UploadUrlsIn(
                device_key=PHONE_A, part="panels", slots=["../../x"])))
        self.send_panels()
        with self.assertRaises(HTTPException) as e:
            run(site.site_upload_urls(self.token, site.UploadUrlsIn(
                device_key=PHONE_B, worker="Sunil", part="panels", slots=["installation"])))
        self.assertEqual(e.exception.status_code, 403)

    def test_review_list_and_learned_warning(self):
        for i, v in enumerate(("WS10269079601510", "WS10269079621342", "WS10269079590316")):
            self.raw.customers.insert_one({"CONSUMER_NAME": f"Old {i}", "PANEL_COMPANY": "Waaree",
                                           "site_panel_serials": [v + "X"[:0]]})
        self.send_panels()
        rows = run(site.list_site_work(self.admin))["data"]["rows"]
        self.assertEqual(rows[0]["workers"], ["Ramesh"])
        self.assertEqual(rows[0]["parts"]["panels"]["serials"], 2)
        review = run(site.get_site_work(self.id, self.admin))["data"]
        self.assertTrue(review["panel_rows"][0]["warnings"])   # 8 digits, others are WS + 14


if __name__ == "__main__":
    unittest.main()
