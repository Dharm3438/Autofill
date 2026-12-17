"""
The portal MIS export (Vendor_My_Applications_List_*.csv) in scripts/import_portal.py
and scripts/portal_mis.py, and the portal subsidy amount. Run from backend/:

    pip install mongomock openpyxl
    venv\\Scripts\\python -m unittest discover -s tests -p test_import_mis.py -v
"""
import csv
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
except ImportError:  # pragma: no cover
    mongomock = None

from app.models.installation import customer_subsidy, default_installation_steps, payment_due  # noqa: E402
from app.models.catalog import DEFAULTS  # noqa: E402

import import_portal as ip  # noqa: E402
import portal_mis as pm  # noqa: E402

HEADER = list(pm.MIS_HEADERS.values())


def mis_row(**values) -> dict:
    """A MIS line: column name → value, everything else blank."""
    base = {
        "app_no": "NP/1/2024", "registration_no": "NP/Reg-1/2024", "status": "Subsidy Disbursal",
        "name": "SHRI A B C", "phone": "******4314", "address": "  PLOT 5   CHALISGAON ",
        "district": "Jalgaon", "consumer_no": "'119510038794", "submitted_on": "19-FEB-2024",
        "capacity": "3.500", "sub_division": "Chalisgaon U", "circle": "Jalgaon", "division": "Chalisgaon",
        "loan_taken": "No", "installed_on": "17-AUG-2026", "installed_kw": "3.240",
        "panel_make": "Fujiyama Power Systems Limited (formerly Fujiyama Power Systems Private Limited)",
        "panel_watt": "540.000", "panel_qty": "6.00", "panel_serials": "S1,S2,S3,S4,S5,S6",
        "inverter_capacity": "3.300000", "inverter_make": "FUJIYAMA,UTL SOLAR", "inverter_qty": "1.000000",
        "inspected_on": "21-AUG-2026", "subsidy_amount": "78000.00",
        "subsidy_disbursed_on": "2026-09-02 00:00:00",
    }
    base.update(values)
    return {pm.MIS_HEADERS[k]: v for k, v in base.items()}


class MappingTest(unittest.TestCase):
    def test_dates(self):
        self.assertEqual(pm.mis_date("16-MAR-2024"), "2024-03-16")
        self.assertEqual(pm.mis_date("2026-09-02 00:00:00"), "2026-09-02")
        self.assertEqual(pm.mis_date("2025-05-27 04:02:40.620518"), "2025-05-27")
        self.assertIsNone(pm.mis_date(""))
        self.assertIsNone(pm.mis_date("31-FEB-2024"))

    def test_panel_makes(self):
        self.assertEqual(pm.map_make("Fujiyama Power Systems Limited (formerly …)", pm.PANEL_MAKES), "UTL")
        self.assertEqual(pm.map_make("TP Solar Limited", pm.PANEL_MAKES), "TATA")
        self.assertEqual(pm.map_make("Mundra Solar PV Limited", pm.PANEL_MAKES), "ADANI")
        self.assertEqual(pm.map_make("Premier Energies Global Environment Private Limited", pm.PANEL_MAKES),
                         "PREMIER")
        self.assertEqual(pm.map_make("ECE (India) Energies Pvt. Ltd.", pm.PANEL_MAKES), "ECE")
        self.assertIsNone(pm.map_make("Some New Maker", pm.PANEL_MAKES))

    def test_inverter_makes(self):
        for raw in ("FUJIYAMA,FUJIYAMA SOLAR,UTL SOLAR", "Fujiyama Power Systems (UTL)", "UTL SOLAR"):
            self.assertEqual(pm.map_make(raw, pm.INVERTER_MAKES), "UTL")
        self.assertEqual(pm.map_make("K Solare", pm.INVERTER_MAKES), "KSOLARE")
        self.assertEqual(pm.map_make("PVblink INVERTER", pm.INVERTER_MAKES), "Pv blink")
        self.assertEqual(pm.map_make("SolaX Power,SolaX Power", pm.INVERTER_MAKES), "SOLAX")
        self.assertEqual(pm.map_make("SMA", pm.INVERTER_MAKES), "SMA")

    def test_panels_listed_one_by_one(self):
        mis = {"panel_make": ",".join(["Waaree Energies Limited"] * 6), "panel_watt": ",".join(["525"] * 6),
               "panel_qty": ",".join(["1.00"] * 6)}
        c = pm.panel_choice(pm.panel_lines(mis))
        self.assertEqual((c["make"], c["watt"], c["qty"], c["mixed_watt"]), ("WAAREE", 525, 6, False))

    def test_mixed_watts_keep_the_most_used(self):
        mis = {"panel_make": "Waaree Energies Limited,Waaree Energies Limited", "panel_watt": "575.000,570.000",
               "panel_qty": "7.00,2.00"}
        c = pm.panel_choice(pm.panel_lines(mis))
        self.assertEqual((c["watt"], c["qty"], c["mixed_watt"]), (575, 9, True))

    def test_loan(self):
        loan = pm.loan_doc({"loan_taken": "Yes", "loan_bank": "State Bank of India", "loan_status": "Disbursed",
                            "loan_t1_amount": "120000.00", "loan_t1_on": "12-OCT-2026", "loan_t1_utr": "11",
                            "loan_t2_utr": "11"})
        self.assertEqual(loan["tranche_1"], {"date": "2026-10-12", "amount": 120000, "utr": "11"})
        self.assertTrue(loan["tranche_2"]["utr_unreliable"])
        self.assertTrue(pm.loan_is_active(loan))
        self.assertFalse(pm.loan_is_active({**loan, "status": "Reject"}))
        self.assertFalse(pm.loan_is_active({**loan, "status": "Expired"}))
        self.assertIsNone(pm.loan_doc({"loan_taken": "No"}))

    def test_masked_phone_is_not_read(self):
        row = pm.read_row(mis_row(), 2)
        self.assertIsNone(row["phone"])
        self.assertEqual(row["consumer_no"], "119510038794")
        self.assertEqual(row["submitted_on"], "2024-02-19")


class SubsidyTest(unittest.TestCase):
    def test_portal_amount_wins(self):
        self.assertEqual(customer_subsidy({"SOLAR_CAPACITY": 2, "portal": {"subsidy_amount": 61800}}), 61800)
        self.assertEqual(customer_subsidy({"SOLAR_CAPACITY": 2, "portal": {"subsidy_amount": None}}), 60000)
        self.assertEqual(customer_subsidy({"SOLAR_CAPACITY": 2}), 60000)

    def test_payment_due_uses_it(self):
        steps = default_installation_steps()
        for s in steps:
            if s["key"] == "panels":
                s["status"] = "done"
        c = {"SYSTEM_COST": 200000, "SOLAR_CAPACITY": 3.5, "portal": {"subsidy_amount": 61800},
             "received_payments": []}
        self.assertEqual(payment_due(c, steps)["due"], 200000 - 61800)


@unittest.skipIf(mongomock is None, "pip install mongomock openpyxl")
class MisImportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.db = mongomock.MongoClient()["solar_docs"]
        self.db.users.insert_one({"username": "boss", "name": "Boss", "roles": ["admin"]})
        for d in DEFAULTS["district"]:
            self.db.catalog_items.insert_one({"type": "district", "value": d, "key": d.lower()})
        for c, extra in DEFAULTS["city"]:
            self.db.catalog_items.insert_one({"type": "city", "value": c, "key": c.lower(), **extra})
        for t, v, w in (("panel_company", "UTL", "27 YEAR"), ("inverter_make", "UTL", "10 YEAR"),
                        ("bank", "State Bank of India", None), ("panel_watt", "540", None),
                        ("inverter_capacity", "3.3 kW", None)):
            self.db.catalog_items.insert_one({"type": t, "value": v, "key": v.lower(), "active": True,
                                              **({"warranty": w} if w else {})})
        steps = ip.installation_steps("old", "Subsidy Disbursal (Disbursed)")
        self.db.customers.insert_many([
            # An old customer from yesterday's list import: steps done, no dates.
            {"CONSUMER_NAME": "A B C", "CONSUMER_NO": "119510038794", "CONSUMER_PHONE": "9665691319",
             "SUBSIDY_APP_NO": "NP/1/2024", "SOLAR_CAPACITY": 3.5, "customer_category": "old",
             "import_batch": "portal-1", "installation_steps": steps, "CONSUMER_ADDRESS": None,
             "portal": {"status": "Subsidy Disbursal (Disbursed)", "duplicate": True}},
            # A customer made in the app: matched by application no only (consumer no typo).
            {"CONSUMER_NAME": "D E", "CONSUMER_NO": "999999999999", "CONSUMER_PHONE": "9000000001",
             "SUBSIDY_APP_NO": "NP-2-2024", "SOLAR_CAPACITY": 306.0, "customer_category": "new",
             "CONSUMER_ADDRESS": "OWN ADDRESS", "PANEL_COMPANY": "UTL", "PANEL_WATT": 540, "NO_OF_PANEL": 6,
             "installation_steps": [{**s, "status": "pending"} for s in steps]},
        ])
        self.csv = self.tmp / "Vendor_My_Applications_List.csv"
        with open(self.csv, "w", encoding="utf-8-sig", newline="") as f:
            w = csv.DictWriter(f, fieldnames=HEADER)
            w.writeheader()
            w.writerow(mis_row(loan_taken="Yes", loan_bank="State Bank of India", loan_status="Disbursed",
                               loan_t1_amount="120000.00", loan_t1_on="12-OCT-2026"))
            w.writerow(mis_row(app_no="NP/2/2024", consumer_no="'119510038795", name="D E", status="Installation",
                               address="PORTAL ADDRESS", installed_on="", inspected_on="", subsidy_disbursed_on="",
                               panel_make="Waaree Energies Limited,Waaree Energies Limited",
                               panel_watt="620.000,610.000", panel_qty="3.00,3.00",
                               inverter_make="CATHODE POWER", inverter_capacity="4.700000",
                               loan_taken="Yes", loan_bank="State Bank of India", loan_status="Reject",
                               subsidy_amount="61800.00"))
            # Not in the app: an old one to add.
            w.writerow(mis_row(app_no="NP/3/2024", consumer_no="'119510038796", name="NEW OLD",
                               panel_make="ECE (India) Energies Pvt. Ltd.", panel_watt="545.000"))

    def _run(self, dry_run=False, batch="m1"):
        return ip.run(self.db, self.csv, "boss", dry_run, batch, self.tmp / f"{batch}.xlsx", confirm=False,
                      backup_dir=self.tmp / f"backup-{batch}")

    def test_dry_run_writes_nothing(self):
        before = list(self.db.customers.find())
        self._run(dry_run=True)
        self.assertEqual(list(self.db.customers.find()), before)
        self.assertTrue((self.tmp / "m1.xlsx").exists())

    def test_import(self):
        res = self._run()
        self.assertEqual((res["inserted"], res["updated"]), (1, 2))
        self.assertTrue((self.tmp / "backup-m1" / "manifest.json").exists())

        old = self.db.customers.find_one({"CONSUMER_NO": "119510038794"})
        self.assertEqual(old["CONSUMER_ADDRESS"], "PLOT 5 CHALISGAON")
        self.assertEqual(old["SANCTIONED_CAPACITY"], 3.5)
        self.assertEqual(old["SOLAR_CAPACITY"], 3.5)  # never overwritten
        self.assertEqual((old["PANEL_COMPANY"], old["PANEL_WATT"], old["NO_OF_PANEL"]), ("UTL", 540, 6))
        self.assertEqual((old["INVERTER_MAKE"], old["INVERTER_CAPACITY"]), ("UTL", 3.3))
        self.assertEqual(old["TOTAL_PANEL_CAPACITY"], 3240)
        self.assertEqual((old["PANEL_GUARANTEE"], old["INVERTER_GUARANTEE"]), (27, 10))
        self.assertEqual(old["CONSUMER_PHONE"], "9665691319")  # masked portal value ignored
        self.assertEqual(old["BANK_LOAN"], "State Bank of India")
        self.assertEqual(old["loan"]["tranche_1"]["amount"], 120000)
        dates = {s["key"]: s["completed_date"] for s in old["installation_steps"]}
        self.assertEqual((dates["inverter"], dates["panels"]), ("2026-08-17", "2026-08-17"))
        self.assertEqual(dates["net_meter"], "2026-08-21")
        self.assertEqual(dates["subsidy_received"], "2026-09-02")
        self.assertIsNone(dates["structure"])
        self.assertEqual(old["INSTALLATION_DATE"], "2026-08-17")
        self.assertTrue(old["portal"]["duplicate"])  # from the list import, kept
        self.assertEqual(old["portal"]["status"], "Subsidy Disbursal")
        self.assertEqual(old["portal"]["panel_serials"], ["S1", "S2", "S3", "S4", "S5", "S6"])
        self.assertEqual(old["portal"]["subsidy_amount"], 78000)
        self.assertEqual(old["portal"]["installed_kw"], 3.24)

        mine = self.db.customers.find_one({"CONSUMER_NO": "999999999999"})
        self.assertEqual(mine["CONSUMER_ADDRESS"], "OWN ADDRESS")  # kept
        self.assertEqual(mine["PANEL_WATT"], 540)                  # kept
        self.assertEqual(mine["INVERTER_MAKE"], "CATHODE POWER")    # new dropdown item
        self.assertEqual(mine["INVERTER_CAPACITY"], 4.7)
        self.assertNotIn("BANK_LOAN", mine)                         # rejected loan: no bank
        self.assertEqual(mine["loan"]["status"], "Reject")
        self.assertTrue(all(s["status"] == "pending" for s in mine["installation_steps"]))
        self.assertEqual(mine["portal"]["subsidy_amount"], 61800)

        added = self.db.customers.find_one({"CONSUMER_NO": "119510038796"})
        self.assertEqual((added["customer_category"], added["PANEL_COMPANY"]), ("old", "ECE"))
        self.assertIsNone(added["CONSUMER_PHONE"])
        self.assertEqual(added["INSTALLATION_DATE"], "2026-08-17")
        self.assertTrue(all(s["status"] == "done" for s in added["installation_steps"]))

        items = {(i["type"], i["value"]): i for i in self.db.catalog_items.find({"import_batch": "m1"})}
        self.assertEqual(items[("inverter_make", "CATHODE POWER")]["warranty"], "10 YEAR")
        self.assertEqual(items[("panel_company", "ECE")]["warranty"], "30 YEAR")
        self.assertIn(("inverter_capacity", "4.7 kW"), items)
        self.assertIn(("panel_watt", "545"), items)
        self.assertNotIn(("panel_company", "WAAREE"), items)  # not filled in for anyone

        problems = [p for e in res["plan"]["update"] for p in e["problems"]]
        self.assertTrue(any("Mixed panel watts" in p for p in problems))
        self.assertTrue(any("app 306.0 kW" in p and "looks wrong" in p for p in problems))
        review = {e["row"]["app_no"]: e["reasons"] for e in res["plan"]["review"]}
        self.assertIn("Consumer number differs", review["NP/2/2024"])
        self.assertNotIn("Mobile differs", review["NP/2/2024"])

    def test_undo_puts_everything_back(self):
        before = {str(c["_id"]): c for c in self.db.customers.find()}
        items_before = self.db.catalog_items.count_documents({})
        self._run()
        ip.undo(self.db, "m1", confirm=False)
        after = {str(c["_id"]): c for c in self.db.customers.find()}
        self.assertEqual(after, before)
        self.assertEqual(self.db.catalog_items.count_documents({}), items_before)

    def test_running_again_changes_nothing_more(self):
        self._run()
        first = {str(c["_id"]): {k: v for k, v in c.items() if k not in ("portal", "updated_at", "import_history")}
                 for c in self.db.customers.find()}
        res = self._run(batch="m2")
        self.assertEqual(res["inserted"], 0)
        again = {str(c["_id"]): {k: v for k, v in c.items() if k not in ("portal", "updated_at", "import_history")}
                 for c in self.db.customers.find()}
        self.assertEqual(again, first)

    def test_list_import_after_mis_keeps_the_mis_details(self):
        import openpyxl
        from test_import_portal import HEADER as LIST_HEADER, row as list_row
        self._run()
        xlsx = self.tmp / "list.xlsx"
        wb = openpyxl.Workbook()
        wb.active.append(LIST_HEADER)
        wb.active.append(list_row("119510038794", "A B C", "9665691319", "Subsidy Disbursal (Disbursed)",
                                  app="NP/1/2024"))
        wb.save(xlsx)
        ip.run(self.db, xlsx, "boss", False, "l1", self.tmp / "l1.xlsx", confirm=False,
               backup_dir=self.tmp / "backup-l1")
        portal = self.db.customers.find_one({"CONSUMER_NO": "119510038794"})["portal"]
        self.assertEqual(portal["subsidy_amount"], 78000)
        self.assertEqual(portal["panel_serials"], ["S1", "S2", "S3", "S4", "S5", "S6"])
        self.assertEqual(portal["installed_on"], "2026-08-17")
        self.assertEqual((portal["status"], portal["source"]), ("Subsidy Disbursal (Disbursed)", "list"))
        # Undo of the list run puts the MIS version back exactly.
        ip.undo(self.db, "l1", confirm=False)
        self.assertEqual(self.db.customers.find_one({"CONSUMER_NO": "119510038794"})["portal"]["source"], "mis")

    def test_api_hides_portal_and_loan(self):
        from app.routers.customers import customer_to_out
        self._run()
        c = self.db.customers.find_one({"CONSUMER_NO": "119510038794"})
        out = customer_to_out(c, {"roles": ["admin"]})
        for k in ("portal", "loan", "import_history"):
            self.assertNotIn(k, out)




class MergePortalTest(unittest.TestCase):
    """A newer file that leaves the subsidy amount blank keeps the stored one."""

    def test_blank_subsidy_keeps_stored_amount(self):
        stored = {"subsidy_amount": 78_000, "status": "Installed", "last_comment": "old"}
        merged = ip.merge_portal(stored, {"subsidy_amount": None, "status": "Inspected", "last_comment": None})
        self.assertEqual(merged, {"subsidy_amount": 78_000, "status": "Inspected", "last_comment": None})

    def test_new_amount_replaces_stored(self):
        self.assertEqual(ip.merge_portal({"subsidy_amount": 78_000}, {"subsidy_amount": 60_000})["subsidy_amount"], 60_000)

    def test_nothing_stored(self):
        self.assertEqual(ip.merge_portal(None, {"subsidy_amount": None}), {"subsidy_amount": None})


if __name__ == "__main__":
    unittest.main()
