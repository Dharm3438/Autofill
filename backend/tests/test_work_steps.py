"""One checklist, one write path, one set of rules (docs/INSTALLATION_STEPS.md).

Covers the bug that started this: a step ticked in Installations → Manage was
un-ticked by an Undo on the Today page that still showed it pending, and Today
listed customers as pending for work Manage showed done.

Run from backend/: python -m unittest discover -s tests (needs mongomock).
"""
import os
import re
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.core.errors import Conflict  # noqa: E402
from app.models.installation import (  # noqa: E402
    ChecklistUpdate, InstallationGroupUpdate, InstallationStepUpdate, merge_steps,
)
from app.models.work_rules import Work  # noqa: E402
from app.routers import installations  # noqa: E402
from app.services import work_steps  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402
from test_today import TODAY, WIRING, board, customer, jobs_of, on  # noqa: E402

APP = Path(__file__).resolve().parent.parent / "app"


@unittest.skipIf(mongomock is None, "pip install mongomock")
class _Base(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        self.raw.catalog_items.insert_many([
            {"type": "worker", "value": "Ramesh", "active": True},
            {"type": "worker", "value": "Suresh", "active": True},
        ])
        self.admin = make_user("admin")
        self.oid = self.raw.customers.insert_one(
            {"CONSUMER_NAME": "Amit", "INVERTER_SR_NO": "INV1"}).inserted_id
        self.id = str(self.oid)

    def step(self, key):
        return next(s for s in merge_steps(self.raw.customers.find_one({"_id": self.oid}).get("installation_steps"))
                    if s["key"] == key)

    def manage(self, key, user=None, **body):
        return run(installations.update_installation_step(
            self.id, key, InstallationStepUpdate(**body), user=user or self.admin))["data"]

    def mark_done(self, keys, by=None):
        """A site link's send: tick if still pending, the worker as "Done by"."""
        return run(work_steps.tick(database.db, self.id, keys, source="site",
                                   performed_by=by or work_steps.UNSET, by_if_allowed=True))

    @staticmethod
    def seen(s):
        return {k: s.get(k) for k in ("status", "completed_date", "performed_by", "tick_id")}


class TickTest(_Base):
    def test_tick_marks_pending_steps_and_stamps_them(self):
        out = self.mark_done(["structure"], by="Ramesh")
        self.assertEqual(out["ticked"], ["structure"])
        s = self.step("structure")
        self.assertEqual((s["status"], s["performed_by"], s["source"]), ("done", "Ramesh", "site"))
        self.assertEqual(s["tick_id"], out["tick_id"])

    def test_tick_of_a_step_done_elsewhere_changes_nothing(self):
        """A late tick (a site link sent after Manage ticked the step) must
        not replace Manage's date and "Done by"."""
        self.manage("inverter", status="done", completed_date="2026-12-01", performed_by="Suresh")
        before = self.step("inverter")
        out = self.mark_done(["inverter"], by="Ramesh")
        self.assertEqual(out["ticked"], [])
        self.assertIsNone(out["tick_id"])
        self.assertEqual(out["already"][0]["by"], "Suresh")
        self.assertEqual(self.step("inverter"), before)

    def test_tick_never_overwrites_a_manage_tick(self):
        """A site link sent after a Manage tick: the tick stays Manage's."""
        self.manage("panels", status="done", completed_date="2026-12-01", performed_by="Suresh")
        out = self.mark_done(["panels"], by="Ramesh")
        self.assertIsNone(out["tick_id"])
        self.assertEqual(self.step("panels")["performed_by"], "Suresh")

    def test_wiring_tick_fills_only_the_missing_parts(self):
        run(installations.update_installation_group(self.id, "wiring", InstallationGroupUpdate(
            done_keys=WIRING[:3], completed_date="2026-12-01", performed_by="Suresh"), user=self.admin))
        out = self.mark_done(WIRING, by="Ramesh")
        self.assertEqual(sorted(out["ticked"]), sorted(WIRING[3:]))
        for k in WIRING:   # the group keeps one date and one "Done by"
            self.assertEqual((self.step(k)["completed_date"], self.step(k)["performed_by"]), ("2026-12-01", "Suresh"))

    def test_auto_tick_leaves_a_done_step_alone(self):
        self.manage("dcr_ready", status="done", completed_date="2026-12-01")
        before = self.step("dcr_ready")
        self.assertFalse(run(work_steps.auto_tick(database.db, self.id, "dcr_ready", source="dcr")))
        self.assertEqual(self.step("dcr_ready"), before)

    def test_tick_clears_the_today_assignment_of_a_finished_job(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"today_assign": {
            "inverter": {"name": "Ramesh"}, "panels": {"name": "Suresh"}}}})
        self.manage("inverter", status="done", completed_date="2026-12-01")
        self.assertEqual(set(self.raw.customers.find_one({"_id": self.oid})["today_assign"]), {"panels"})


class ManageTest(_Base):
    def test_edit_with_a_stale_view_is_refused(self):
        seen = self.seen(self.step("structure"))           # Manage opened: pending
        self.mark_done(["structure"], by="Ramesh")        # a site link ticks it meanwhile
        with self.assertRaises(Conflict) as cm:            # Manage changes the date from its old view
            self.manage("structure", status="done", completed_date="2026-12-01", performed_by="Suresh", base=seen)
        self.assertEqual(cm.exception.extra["conflict"], "steps")
        self.assertEqual(self.step("structure")["performed_by"], "Ramesh")

    def test_retry_with_the_steps_the_409_sent_is_saved(self):
        seen = self.seen(self.step("structure"))
        self.mark_done(["structure"], by="Ramesh")
        with self.assertRaises(Conflict) as cm:
            self.manage("structure", status="done", completed_date="2026-12-01", performed_by="Suresh", base=seen)
        # The page shows the steps the 409 carried and sends that row back as base.
        shown = next(x for x in cm.exception.extra["steps"] if x["key"] == "structure")
        self.assertIsNotNone(shown["tick_id"])
        self.manage("structure", status="done", completed_date="2026-12-01", performed_by="Suresh",
                    base=self.seen(shown))
        self.assertEqual(self.step("structure")["performed_by"], "Suresh")

    def test_untick_with_a_stale_view_is_refused(self):
        self.manage("structure", status="done", completed_date="2026-12-01")
        seen = self.seen(self.step("structure"))
        self.manage("structure", status="done", completed_date="2026-12-02", performed_by="Suresh")
        with self.assertRaises(Conflict):
            self.manage("structure", status="pending", base=seen)
        self.assertEqual(self.step("structure")["status"], "done")

    def test_edit_with_the_current_view_is_saved(self):
        self.manage("structure", status="done", completed_date="2026-12-01")
        self.manage("structure", status="pending", base=self.seen(self.step("structure")))
        self.assertEqual(self.step("structure")["status"], "pending")

    def test_same_result_as_someone_else_is_not_a_conflict(self):
        seen = self.seen(self.step("structure"))
        self.manage("structure", status="done", completed_date="2026-12-01")
        self.manage("structure", status="done", completed_date="2026-12-01", base=seen)
        self.assertEqual(self.step("structure")["status"], "done")

    def test_group_edit_with_a_stale_view_is_refused(self):
        seen = {k: self.seen(self.step(k)) for k in WIRING}
        self.mark_done(["wiring"], by="Ramesh")
        with self.assertRaises(Conflict):
            run(installations.update_installation_group(self.id, "wiring", InstallationGroupUpdate(
                done_keys=["acdb"], completed_date="2026-12-01", base=seen), user=self.admin))
        self.assertEqual(self.step("wiring")["status"], "done")

    def test_every_change_records_its_source(self):
        self.manage("structure", status="done", completed_date="2026-12-01")
        self.assertEqual(self.step("structure")["source"], "manage")
        self.manage("structure", status="pending")
        s = self.step("structure")
        self.assertEqual((s["status"], s["tick_id"], s["source"]), ("pending", None, None))


class OneSaveTest(_Base):
    """Manage's one Save: every edited row in one write, all or nothing."""

    def save_all(self, steps=(), groups=()):
        return run(installations.update_installation_checklist(
            self.id, ChecklistUpdate(steps=list(steps), groups=list(groups)), user=self.admin))["data"]

    def test_steps_and_a_group_are_saved_in_one_write(self):
        seen = {k: self.seen(self.step(k)) for k in ["structure", "painting", *WIRING]}
        self.save_all(
            steps=[
                {"key": "structure", "status": "done", "completed_date": "2026-12-01", "performed_by": "Ramesh",
                 "base": seen["structure"]},
                {"key": "painting", "status": "done", "completed_date": "2026-12-02", "base": seen["painting"]},
            ],
            groups=[{"key": "wiring", "done_keys": WIRING[:2], "completed_date": "2026-12-03",
                     "performed_by": "Suresh", "base": {k: seen[k] for k in WIRING}}],
        )
        self.assertEqual((self.step("structure")["status"], self.step("structure")["performed_by"]), ("done", "Ramesh"))
        self.assertEqual(self.step("painting")["completed_date"], "2026-12-02")
        self.assertEqual([self.step(k)["status"] for k in WIRING[:3]], ["done", "done", "pending"])
        # One write: every row ticked together carries the same tick.
        ids = {self.step(k)["tick_id"] for k in ["structure", "painting", *WIRING[:2]]}
        self.assertEqual(len(ids), 1)

    def test_one_stale_row_saves_nothing_and_names_every_refused_row(self):
        seen = {k: self.seen(self.step(k)) for k in ["structure", "painting", "panels"]}
        self.mark_done(["structure"], by="Ramesh")
        self.mark_done(["panels"], by="Ramesh")
        with self.assertRaises(Conflict) as cm:
            self.save_all(steps=[
                {"key": "painting", "status": "done", "completed_date": "2026-12-02", "base": seen["painting"]},
                {"key": "structure", "status": "done", "completed_date": "2026-12-01", "performed_by": "Suresh",
                 "base": seen["structure"]},
                {"key": "panels", "status": "pending", "base": seen["panels"]},
            ])
        self.assertEqual(sorted(cm.exception.extra["keys"]), ["panels", "structure"])
        self.assertIn("Structure", cm.exception.detail)
        # Nothing saved, and the 409 shows the steps as stored (painting still pending).
        self.assertEqual(self.step("painting")["status"], "pending")
        shown = {x["key"]: x for x in cm.exception.extra["steps"]}
        self.assertEqual(shown["painting"]["status"], "pending")
        self.assertEqual(shown["structure"]["performed_by"], "Ramesh")

    def test_a_bad_date_on_one_row_saves_none(self):
        with self.assertRaises(HTTPException) as cm:
            self.save_all(steps=[
                {"key": "structure", "status": "done", "completed_date": "2026-12-01"},
                {"key": "painting", "status": "done", "completed_date": "2019-01-01"},
            ])
        self.assertEqual(cm.exception.status_code, 422)
        self.assertEqual(self.step("structure")["status"], "pending")

    def test_a_step_sent_twice_is_refused(self):
        with self.assertRaises(HTTPException) as cm:
            self.save_all(steps=[{"key": WIRING[0], "status": "done"}],
                          groups=[{"key": "wiring", "done_keys": WIRING}])
        self.assertEqual(cm.exception.status_code, 400)


class SameAnswerEverywhereTest(unittest.TestCase):
    """The Today page must agree with what Manage shows ticked."""

    def test_later_ticks_prove_the_structure(self):
        c = customer("Bina", on("2026-12-01", *WIRING, "inverter", "panels"))
        data = board([c])
        self.assertNotIn("structure", jobs_of(data, "Bina"))
        self.assertEqual(data["customers"][str(c["_id"])]["not_ticked"], ["Solar Structure"])
        self.assertIn("office", jobs_of(data, "Bina"))

    def test_partly_ticked_wiring_shows_what_is_left(self):
        c = customer("Chitra", on("2026-12-01", "structure", *WIRING[:3]))
        data = board([c])
        row = next(r for r in data["jobs"]["wiring"] if r["id"] == str(c["_id"]))
        self.assertEqual(row["wiring_left"], WIRING[3:])
        self.assertIn("3 of 5 done", row["notes"][0]["text"])

    def test_net_meter_proves_the_site_work(self):
        c = customer("Deepa", on("2026-12-01", "structure", "net_meter"))
        jobs = jobs_of(board([c]), "Deepa")
        for job in ("wiring", "inverter", "panels", "net_meter"):
            self.assertNotIn(job, jobs)
        self.assertIn("office", jobs)    # papers really can be missing
        self.assertIn("subsidy", jobs)

    def test_rules_match_today(self):
        w = Work(customer("E", on("2026-12-01", "panels"))["installation_steps"])
        self.assertTrue(w.reached("structure") and not w.is_done("structure"))
        self.assertFalse(w.reached("inverter"))
        self.assertEqual(TODAY.year, 2026)


class OneWritePathTest(unittest.TestCase):
    """Nothing but services/work_steps.py writes the checklist."""

    ALLOWED = {
        "services/work_steps.py",   # the one write path
        "routers/customers.py",     # a new customer starts with every step pending
    }
    WRITE = re.compile(r'\$(set|unset|push|pull|addToSet|inc|rename)"\s*:\s*\{[^{}]{0,600}installation_steps', re.S)
    POSITIONAL = re.compile(r'installation_steps\.(\$|\d)')

    def test_no_other_code_writes_installation_steps(self):
        offenders = []
        for path in APP.rglob("*.py"):
            rel = path.relative_to(APP).as_posix()
            if rel in self.ALLOWED:
                continue
            text = path.read_text(encoding="utf-8")
            if self.WRITE.search(text) or self.POSITIONAL.search(text):
                offenders.append(rel)
        self.assertEqual(offenders, [], "Change installation steps only through services/work_steps.py "
                                        "(docs/INSTALLATION_STEPS.md)")

    def test_no_page_decides_progress_from_raw_ticks(self):
        """Pages ask models/work_rules.py, not `status == "done"` on their own."""
        for rel in ("routers/today.py", "routers/payments.py", "routers/inventory.py"):
            text = (APP / rel).read_text(encoding="utf-8")
            self.assertNotRegex(text, r'\.get\("status"\)\s*==\s*"done"|\["status"\]\s*==\s*"done"', rel)


if __name__ == "__main__":
    unittest.main()
