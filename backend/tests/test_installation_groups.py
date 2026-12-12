"""Step-group tests (shared date / done-by). Run from backend/:

    python -m unittest discover -s tests
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

from app.models.installation import (  # noqa: E402
    INSTALLATION_STEPS,
    InstallationGroupUpdate,
    group_step_keys,
    merge_steps,
)

WIRING = ["wiring", "earthing_la", "acdb", "dcdb", "generation_meter"]


class GroupTest(unittest.TestCase):
    def test_wiring_group_members_are_adjacent(self):
        keys = [s["key"] for s in INSTALLATION_STEPS]
        self.assertEqual(group_step_keys("wiring"), WIRING)
        start = keys.index(WIRING[0])
        self.assertEqual(keys[start:start + len(WIRING)], WIRING)

    def _group(self, stored, **body):
        import asyncio
        from bson import ObjectId
        from app.core import database
        from app.routers.installations import update_installation_group
        from test_auth import FakeDB, FakeCollection
        db = FakeDB()
        db.customers = FakeCollection()
        db.catalog_items = FakeCollection()
        db.catalog_items.docs.append({"_id": ObjectId(), "type": "worker", "value": "Pranav", "active": True})
        database.db = db
        cid = ObjectId()
        db.customers.docs.append({"_id": cid, "installation_steps": stored})
        asyncio.run(update_installation_group(str(cid), "wiring", InstallationGroupUpdate(**body)))
        return {s["key"]: s for s in merge_steps(db.customers.docs[0]["installation_steps"])}

    def test_done_members_share_date_and_person(self):
        by = self._group([], done_keys=["wiring", "acdb", "inverter"],  # inverter isn't a member: ignored
                         completed_date="2026-11-20", performed_by="Pranav")
        for k in ("wiring", "acdb"):
            self.assertEqual((by[k]["status"], by[k]["completed_date"], by[k]["performed_by"]),
                             ("done", "2026-11-20", "Pranav"))
        for k in ("earthing_la", "dcdb", "generation_meter", "inverter"):
            self.assertEqual(by[k]["status"], "pending")

    def test_unticked_member_is_cleared(self):
        stored = [{"key": "dcdb", "status": "done", "completed_date": "2026-01-01", "performed_by": "X"}]
        by = self._group(stored, done_keys=["wiring"])
        self.assertEqual((by["dcdb"]["status"], by["dcdb"]["completed_date"], by["dcdb"]["performed_by"]),
                         ("pending", None, None))
        self.assertEqual(by["wiring"]["status"], "done")
        self.assertTrue(by["wiring"]["completed_date"])  # defaults to today

    def test_merge_steps_drops_legacy_notes(self):
        steps = merge_steps([{"key": "structure", "status": "done", "notes": "old"}])
        self.assertNotIn("notes", steps[0])


class LocalDateTest(unittest.TestCase):
    """Defaults use India's calendar day, not the server's UTC day."""

    def test_just_after_midnight_in_india_is_already_the_new_day(self):
        from datetime import date, datetime, timezone
        from unittest import mock
        from app.core import localtime

        class Frozen(datetime):
            @classmethod
            def now(cls, tz=None):
                # 19:00 UTC on 4 March = 00:30 IST on 5 March
                return datetime(2026, 3, 4, 19, 0, tzinfo=timezone.utc).astimezone(tz)

        with mock.patch.object(localtime, "datetime", Frozen):
            self.assertEqual(localtime.local_today(), date(2026, 3, 5))


class StepDoneByTest(unittest.TestCase):
    """PUT /installations/{id}/steps/{key}: the "Done by" name can be cleared."""

    def setUp(self):
        import asyncio
        from bson import ObjectId
        from app.core import database
        from test_auth import FakeDB, FakeCollection
        self.asyncio = asyncio
        self.db = FakeDB()
        self.db.customers = FakeCollection()
        self.db.catalog_items = FakeCollection()
        self.db.catalog_items.docs.append(
            {"_id": ObjectId(), "type": "worker", "value": "Swapnil Jane", "active": True})
        database.db = self.db
        self.cid = ObjectId()
        self.db.customers.docs.append({"_id": self.cid, "installation_steps": [
            {"key": "structure", "status": "done", "completed_date": "2026-03-01", "performed_by": "Ravi"},
        ]})

    def save(self, **body):
        from app.models.installation import InstallationStepUpdate
        from app.routers.installations import update_installation_step
        self.asyncio.run(update_installation_step(str(self.cid), "structure", InstallationStepUpdate(**body)))
        steps = self.db.customers.docs[0]["installation_steps"]
        return next(s for s in steps if s["key"] == "structure")

    def test_blank_done_by_clears_it(self):
        step = self.save(status="done", completed_date="2026-03-01", performed_by=None)
        self.assertIsNone(step.get("performed_by"))

    def test_done_by_not_sent_is_kept(self):
        step = self.save(status="done", completed_date="2026-03-02")
        self.assertEqual(step["performed_by"], "Ravi")

    def test_new_name_replaces_old(self):
        step = self.save(status="done", completed_date="2026-03-01", performed_by="Swapnil Jane")
        self.assertEqual(step["performed_by"], "Swapnil Jane")

    def test_name_not_on_the_workers_list_is_refused(self):
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as cm:
            self.save(status="done", completed_date="2026-03-01", performed_by="Not A Worker")
        self.assertEqual(cm.exception.status_code, 422)

    def test_name_saved_before_the_lists_can_stay(self):
        step = self.save(status="done", completed_date="2026-03-05", performed_by="Ravi")
        self.assertEqual((step["completed_date"], step["performed_by"]), ("2026-03-05", "Ravi"))


class StepWorkersTest(unittest.TestCase):
    """"Done by" comes from the Workers list: a worker without office tasks is
    offered for every site job and the net meter; one with tasks only for
    those office steps."""

    ITEMS = [
        {"value": "Zoya"}, {"value": "Abrar Bhai"}, {"value": "anil Bachav"}, {"value": "Abrar Bhai"},
        {"value": " "}, {"value": None},
        {"value": "Ayush", "tasks": ["documents"]},
        {"value": "Dharmesh", "tasks": ["dcr_rts"]},
        {"value": "Meera", "tasks": ["documents", "dcr_rts", "unknown"]},
    ]

    def roster(self):
        from app.models.installation import roster_from
        return roster_from(self.ITEMS)

    def test_site_list_is_everyone_a_to_z_without_office_workers(self):
        self.assertEqual(self.roster().site, ["Abrar Bhai", "anil Bachav", "Zoya"])

    def test_every_step_offers_its_list(self):
        roster = self.roster()
        by = {s["key"]: s for s in merge_steps(None, roster)}
        for k in ("structure", "painting", "cement_grouting", "inverter", "panels", "net_meter", *WIRING):
            self.assertEqual(by[k]["workers"], roster.site, k)
        self.assertEqual(by["document_upload"]["workers"], ["Ayush", "Meera"])
        self.assertEqual(by["dcr_ready"]["workers"], ["Dharmesh", "Meera"])
        self.assertEqual(by["rts_upload"]["workers"], ["Dharmesh", "Meera"])

    def test_office_steps_take_only_their_workers(self):
        from app.models.installation import check_performed_by
        keys = [s["key"] for s in INSTALLATION_STEPS]
        self.assertEqual(keys[keys.index("panels") + 1:keys.index("net_meter")],
                         ["document_upload", "dcr_ready", "rts_upload"])
        roster = self.roster()
        check_performed_by("document_upload", "Ayush", None, roster)
        for k in ("dcr_ready", "rts_upload"):
            check_performed_by(k, "Dharmesh", None, roster)
        for k, name in (("document_upload", "Dharmesh"), ("document_upload", "Zoya"),
                        ("dcr_ready", "Ayush"), ("rts_upload", "Zoya")):
            with self.assertRaises(ValueError):
                check_performed_by(k, name, None, roster)

    def test_office_step_nobody_does_has_no_done_by(self):
        from app.models.installation import check_performed_by, roster_from, workers_for
        roster = roster_from([{"value": "Pranav"}])
        for k in ("document_upload", "dcr_ready", "rts_upload"):
            self.assertIsNone(workers_for(k, roster))
            with self.assertRaises(ValueError):
                check_performed_by(k, "Pranav", None, roster)
            check_performed_by(k, "Old Name", "Old Name", roster)   # kept from before

    def test_any_worker_may_do_any_site_job(self):
        from app.models.installation import check_performed_by
        for k in ("structure", "painting", "cement_grouting", "wiring", "inverter", "panels", "net_meter"):
            check_performed_by(k, "Anil Bachav", None, ["Anil Bachav", "Pranav"])
            with self.assertRaises(ValueError):
                check_performed_by(k, "Nobody", None, ["Anil Bachav", "Pranav"])
            with self.assertRaises(ValueError):
                check_performed_by(k, "Ayush", None, self.roster())   # office only
            check_performed_by(k, "Old Name", "Old Name", [])           # kept from before

    def test_subsidy_has_no_done_by(self):
        from app.models.installation import check_performed_by
        by = {s["key"]: s for s in merge_steps(None, ["Pranav"])}
        for k in ("subsidy_received",):
            self.assertIsNone(by[k]["workers"])
            with self.assertRaises(ValueError):
                check_performed_by(k, "Pranav", None, ["Pranav"])
            check_performed_by(k, "Old Name", "Old Name")  # kept from before
            check_performed_by(k, None, "Old Name")

    def test_group_save_checks_the_name(self):
        import asyncio
        from bson import ObjectId
        from fastapi import HTTPException
        from app.core import database
        from app.routers.installations import update_installation_group
        from test_auth import FakeDB, FakeCollection
        db = FakeDB()
        db.customers = FakeCollection()
        db.catalog_items = FakeCollection()
        db.catalog_items.docs += [
            {"_id": ObjectId(), "type": "worker", "value": "Anil Bachav", "active": True},
            {"_id": ObjectId(), "type": "worker", "value": "Hidden Guy", "active": False},
        ]
        database.db = db
        cid = ObjectId()
        db.customers.docs.append({"_id": cid, "installation_steps": []})
        for name in ("Nobody", "Hidden Guy"):
            with self.assertRaises(HTTPException):
                asyncio.run(update_installation_group(str(cid), "wiring", InstallationGroupUpdate(
                    done_keys=["wiring"], performed_by=name)))
        # The painter may do wiring now: any active worker for any site job.
        res = asyncio.run(update_installation_group(str(cid), "wiring", InstallationGroupUpdate(
            done_keys=["wiring"], performed_by="Anil Bachav")))
        wiring = next(s for s in db.customers.docs[0]["installation_steps"] if s["key"] == "wiring")
        self.assertEqual(wiring["performed_by"], "Anil Bachav")
        shown = next(s for s in res["data"]["steps"] if s["key"] == "structure")
        self.assertEqual(shown["workers"], ["Anil Bachav"])


if __name__ == "__main__":
    unittest.main()
