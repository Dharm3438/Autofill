"""
scripts/import_portal.py and the old/new customer rules. Run from backend/:

    pip install mongomock openpyxl
    venv\\Scripts\\python -m unittest tests.test_import_portal -v
"""
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(BACKEND / "scripts"))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
    import openpyxl
except ImportError:  # pragma: no cover
    mongomock = None

from app.models.customer import category_query, missing_required_fields  # noqa: E402
from app.models.catalog import DEFAULTS  # noqa: E402

import import_portal as ip  # noqa: E402

HEADER = ["Sr.No.", "Application Number", "Discom Name", "Circle Name", "Division Name", "Sub Division Name",
          "Consumer Number", "Consumer Name", "Mobile No.", "Proposed Capacity (kWp)", "Status", "Submitted On",
          "Reverification", "Duplicate Sr. No."]


def row(no, name, phone, status, sub="Chalisgaon U", app=None, date="28-11-26", dup="No"):
    return ["1", app or f"NP-{no}", "MSEDCL", "Jalgaon", "Chalisgaon", sub, no, name, phone, "3.500",
            status, date, "No", dup]


class HelpersTest(unittest.TestCase):
    def test_consumer_digits_ignore_suffix(self):
        self.assertEqual(ip.consumer_digits("119762079493-U2"), "119762079493")
        self.assertEqual(ip.consumer_digits("119530016924R2"), "119530016924")
        self.assertEqual(ip.consumer_digits("091970506077"), "091970506077")

    def test_names_ignore_titles_and_punctuation(self):
        self.assertEqual(ip.name_key("SMT. Gangubai  Mali"), ip.name_key("GANGUBAI MALI"))
        self.assertNotEqual(ip.name_key("SOMANATH MALI"), ip.name_key("SOMNATH MALI"))

    def test_portal_date(self):
        self.assertEqual(ip.portal_date("28-11-26"), "2026-11-28")
        self.assertEqual(ip.portal_date("01-01-2025"), "2025-01-01")
        self.assertIsNone(ip.portal_date("31-02-26"))

    def test_old_steps(self):
        disbursed = ip.installation_steps("old", "Subsidy Disbursal (Disbursed)")
        self.assertTrue(all(s["status"] == "done" for s in disbursed))
        pending = ip.installation_steps("old", "Inspection (Pending)")
        self.assertEqual([s["key"] for s in pending if s["status"] != "done"], ["subsidy_received"])
        self.assertTrue(all(s["status"] == "pending" for s in ip.installation_steps("new", "Installation (Pending)")))

    def test_every_portal_status_lands_in_a_category(self):
        self.assertEqual(ip.row_category({"status": "Upload Agreement (Pending)"}), "new")
        self.assertEqual(ip.row_category({"status": "Installation (Pending)"}), "new")
        for s in ("Inspection (Pending)", "Subsidy Request (Return)", "Subsidy Disbursal (Pending)"):
            self.assertEqual(ip.row_category({"status": s}), "old")


@unittest.skipIf(mongomock is None, "pip install mongomock openpyxl")
class StartupTaggingTest(unittest.TestCase):
    def test_untagged_customers_become_new_and_tags_are_kept(self):
        from app.core import database
        from test_permissions import run

        class Coll:  # just enough of motor for update_many
            def __init__(self, c):
                self.c = c

            async def update_many(self, *a, **k):
                return self.c.update_many(*a, **k)

        raw = mongomock.MongoClient().db
        raw.customers.insert_many([{"n": 1}, {"n": 2, "customer_category": "old"}, {"n": 3, "customer_category": "new"}])
        db = type("DB", (), {"customers": Coll(raw.customers)})()
        self.assertEqual(run(database.tag_customer_categories(db)), 1)
        self.assertEqual([c["customer_category"] for c in raw.customers.find().sort("n", 1)], ["new", "old", "new"])
        self.assertEqual(run(database.tag_customer_categories(db)), 0)


class CategoryRulesTest(unittest.TestCase):
    def test_missing_category_counts_as_new(self):
        self.assertEqual(category_query("new"), {"customer_category": {"$ne": "old"}})
        self.assertEqual(category_query("old"), {"customer_category": "old"})
        self.assertEqual(category_query(""), {})
        with self.assertRaises(ValueError):
            category_query("x")

    def test_imported_customer_can_be_edited_without_required_fields(self):
        sent = {"CONSUMER_NAME": "A", "CONSUMER_ADDRESS": None, "SYSTEM_COST": None}
        current = {"CONSUMER_NAME": "A", "CONSUMER_ADDRESS": None, "SYSTEM_COST": 5}
        # Normal customer: both blanks are refused.
        self.assertEqual(len(missing_required_fields(sent, partial=True)), 2)
        # Imported: only blanking a value it already had (SYSTEM_COST) is refused.
        self.assertEqual(missing_required_fields(sent, partial=True, current=current), ["System Cost"])


@unittest.skipIf(mongomock is None, "pip install mongomock openpyxl")
class ImportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.db = mongomock.MongoClient()["solar_docs"]
        self.db.users.insert_one({"username": "boss", "name": "Boss", "roles": ["admin"]})
        for d in DEFAULTS["district"]:
            self.db.catalog_items.insert_one({"type": "district", "value": d, "key": d.lower()})
        for c, extra in DEFAULTS["city"]:
            self.db.catalog_items.insert_one({"type": "city", "value": c, "key": c.lower(), **extra})
        self.db.customers.insert_many([
            # Suffix on the consumer number, same phone: a clean match.
            {"CONSUMER_NAME": "BHATU MISTARI", "CONSUMER_NO": "119762079493-U2", "CONSUMER_PHONE": "9665691319",
             "SYSTEM_COST": 100, "CONSUMER_APP_NO": None},
            # Same number, different mobile and name.
            {"CONSUMER_NAME": "SOMEONE ELSE", "CONSUMER_NO": "111111111111", "CONSUMER_PHONE": "9000000009",
             "INSTALLATION_DISTRICT": "JALGAON"},
            # Typo in the number, matched by mobile.
            {"CONSUMER_NAME": "VIJAY SHARMA", "CONSUMER_NO": "11976193259-U", "CONSUMER_PHONE": "9158580546"},
            # Two app customers share one mobile.
            {"CONSUMER_NAME": "R PATIL", "CONSUMER_NO": "222222222222-U", "CONSUMER_PHONE": "9420382156"},
            {"CONSUMER_NAME": "R PATIL", "CONSUMER_NO": "722222222222-U", "CONSUMER_PHONE": "9420382156"},
        ])
        self.xlsx = self.tmp / "list.xlsx"
        wb = openpyxl.Workbook()
        ws = wb.active
        ws.append(HEADER)
        for r in [
            row("119762079493", "BHATU MISTARI", "9665691319", "Upload Agreement (Pending)"),
            row("111111111111", "SHRI PORTAL NAME", "9000000001", "Upload Agreement (Pending)"),
            row("119761932591", "VIJAY SHARMA", "9158580546", "Installation (Pending)"),
            row("222222222222", "R PATIL", "9420382156", "Upload Agreement (Pending)"),
            row("333333333333", "NEW ONE", "9333333333", "Installation (Pending)", sub="Pachora 2"),
            row("091970506077", "  OLD PAID", "9444444444", "Subsidy Disbursal (Disbursed)", sub="Malegaon U II Sdn",
                date="01-01-25", dup="Yes"),
            row("555555555555", "OLD WAITING", "9555555555", "Inspection (Pending)", sub="DS S/D NO.3 ABOHAR"),
        ]:
            ws.append(r)
        wb.save(self.xlsx)

    def _run(self, dry_run=False, batch="b1"):
        return ip.run(self.db, self.xlsx, "boss", dry_run, batch, self.tmp / f"{batch}.xlsx", confirm=False,
                      backup_dir=self.tmp / f"backup-{batch}")

    def test_dry_run_writes_nothing(self):
        before = list(self.db.customers.find())
        res = self._run(dry_run=True)
        self.assertEqual(list(self.db.customers.find()), before)
        self.assertEqual(len(res["plan"]["insert"]), 3)
        self.assertTrue((self.tmp / "b1.xlsx").exists())

    def test_import(self):
        res = self._run()
        self.assertEqual(res["inserted"], 3)
        self.assertEqual(res["updated"], 3)
        self.assertEqual(self.db.customers.count_documents({}), 8)
        # Backup taken first.
        self.assertTrue((self.tmp / "backup-b1" / "manifest.json").exists())

        old = self.db.customers.find_one({"CONSUMER_NO": "091970506077"})
        self.assertEqual(old["CONSUMER_NAME"], "OLD PAID")
        self.assertEqual(old["customer_category"], "old")
        self.assertEqual(old["import_batch"], "b1")
        self.assertEqual(old["CONSUMER_APP_DATE"], "2025-01-01")
        self.assertEqual(old["SOLAR_CAPACITY"], 3.5)
        self.assertEqual((old["INSTALLATION_DISTRICT"], old["INSTALLATION_CITY"]), ("Nashik", "Malegaon"))
        self.assertTrue(all(s["status"] == "done" for s in old["installation_steps"]))
        self.assertTrue(old["portal"]["duplicate"])
        self.assertIsNone(old["CONSUMER_ADDRESS"])
        waiting = self.db.customers.find_one({"CONSUMER_NO": "555555555555"})
        self.assertEqual(sum(s["status"] == "done" for s in waiting["installation_steps"]), 14)
        new = self.db.customers.find_one({"CONSUMER_NO": "333333333333"})
        self.assertEqual(new["customer_category"], "new")
        self.assertTrue(all(s["status"] == "pending" for s in new["installation_steps"]))

        # Matched: empty fields filled, nothing overwritten.
        bhatu = self.db.customers.find_one({"CONSUMER_NO": "119762079493-U2"})
        self.assertEqual(bhatu["CONSUMER_APP_NO"], "NP-119762079493")
        self.assertEqual(bhatu["SYSTEM_COST"], 100)
        self.assertEqual(bhatu["customer_category"], "new")
        self.assertNotIn("import_batch", bhatu)
        other = self.db.customers.find_one({"CONSUMER_NO": "111111111111"})
        self.assertEqual((other["CONSUMER_NAME"], other["CONSUMER_PHONE"]), ("SOMEONE ELSE", "9000000009"))
        self.assertEqual(other["INSTALLATION_DISTRICT"], "JALGAON")
        # The shared-mobile row touched nobody.
        self.assertEqual(self.db.customers.count_documents({"CONSUMER_PHONE": "9420382156", "portal": {"$exists": True}}), 0)

        # A district/city new to the dropdowns was added.
        self.assertTrue(self.db.catalog_items.find_one({"type": "city", "value": "Abohar", "parent": "Fazilka"}))

        review = {ip.consumer_digits(e["row"]["consumer_no"]): e["reasons"] for e in res["plan"]["review"]}
        self.assertIn("Name differs", review["111111111111"])
        self.assertIn("Mobile differs", review["111111111111"])
        self.assertIn("Consumer number differs", review["119761932591"])
        self.assertIn("Nothing changed: fix by hand", review["222222222222"])
        self.assertNotIn("119762079493", review)

    def test_running_again_adds_nothing(self):
        self._run()
        res = self._run(batch="b2")
        self.assertEqual(res["inserted"], 0)
        self.assertEqual(self.db.customers.count_documents({}), 8)

    def test_every_app_customer_is_tagged_new(self):
        # Even one whose portal status would make an imported customer "old".
        self.db.customers.update_one({"CONSUMER_NO": "111111111111"}, {"$set": {"CONSUMER_PHONE": "9000000001"}})
        res = self._run()
        self.assertEqual(self.db.customers.count_documents({"customer_category": {"$exists": False}}), 0)
        self.assertEqual(res["tagged_new"], 2)  # the two that share a mobile (not matched)
        for no in ("119762079493-U2", "111111111111", "11976193259-U", "222222222222-U", "722222222222-U"):
            self.assertEqual(self.db.customers.find_one({"CONSUMER_NO": no})["customer_category"], "new", no)

    def test_matched_customer_with_an_old_portal_status_is_still_new(self):
        self.db.customers.insert_one({"CONSUMER_NAME": "OLD PAID", "CONSUMER_NO": "091970506077",
                                      "CONSUMER_PHONE": "9444444444"})
        self._run()
        self.assertEqual(self.db.customers.find_one({"CONSUMER_NO": "091970506077"})["customer_category"], "new")

    def test_undo(self):
        before = {str(c["_id"]): c for c in self.db.customers.find()}
        catalog_before = self.db.catalog_items.count_documents({})
        self._run()
        ip.undo(self.db, "b1", confirm=False)
        after = {str(c["_id"]): c for c in self.db.customers.find()}
        # The "new" tag on customers that were already in the app stays (it's permanent);
        # everything else is exactly as before.
        self.assertTrue(all(c.get("customer_category") == "new" for c in after.values()))
        for c in after.values():
            c.pop("customer_category", None)
        self.assertEqual(after, before)
        self.assertEqual(self.db.catalog_items.count_documents({}), catalog_before)

    def test_requires_an_admin(self):
        self.db.users.insert_one({"username": "clerk", "roles": ["data_entry"]})
        with self.assertRaises(SystemExit):
            ip.run(self.db, self.xlsx, "clerk", True, "b", self.tmp / "r.xlsx")


if __name__ == "__main__":
    unittest.main()
