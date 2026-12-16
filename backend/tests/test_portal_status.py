"""
Portal stage (models/portal_stage.py) and the MIS upload's status sync
(services/portal_status.py).

    venv\\Scripts\\python -m unittest discover -s tests -p "test_portal_status.py" -v
"""
import os
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("MONGODB_URI", "mongodb://localhost:27017")
os.environ.setdefault("JWT_SECRET", "test-secret")

from bson import ObjectId  # noqa: E402

from app.models.installation import merge_steps  # noqa: E402
from app.models.portal_stage import customer_stage, stage_of, stage_query  # noqa: E402
from app.services.portal_status import sync  # noqa: E402
from app.services.subsidy_check import read_mis  # noqa: E402
from test_subsidy_check import mis_csv  # noqa: E402

NOW = "2026-12-17T10:00:00+00:00"


def line(consumer_no, status, **extra):
    return {"consumer_no": f"'{consumer_no}", "app_no": f"NP/{consumer_no}/2025", "status": status,
            "name": f"Portal {consumer_no}", "subsidy_amount": "78000.00", **extra}


def steps(*done):
    out = merge_steps(None)
    for s in out:
        if s["key"] in done:
            s.update(status="done", completed_date="2026-12-10")
    return out


def customer(no, name, **extra):
    return {"_id": ObjectId(), "CONSUMER_NAME": name, "CONSUMER_NO": no, "installation_steps": steps(), **extra}


class StageTest(unittest.TestCase):
    def test_status_and_dates_give_the_stage(self):
        self.assertEqual(stage_of({"status": "Upload Agreement"}), "agreement")
        self.assertEqual(stage_of({"status": "Installation"}), "installation")
        self.assertEqual(stage_of({"status": "  inspection "}), "inspection")
        self.assertEqual(stage_of({"status": "Subsidy Request"}), "subsidy_request")
        self.assertEqual(stage_of({"status": "Subsidy Request", "subsidy_redeemed_on": "2026-12-01"}),
                         "subsidy_requested")
        self.assertEqual(stage_of({"status": "Subsidy Disbursal"}), "subsidy_verified")
        self.assertEqual(stage_of({"status": "Subsidy Disbursal", "subsidy_disbursed_on": "2026-12-08"}),
                         "subsidy_received")
        self.assertEqual(stage_of({"status": "Something New"}), "other")
        self.assertEqual(stage_of({"status": None}), "not_on_portal")
        self.assertEqual(stage_of(None), "not_on_portal")

    def test_stored_stage_and_query(self):
        self.assertEqual(customer_stage({"portal_stage": "inspection"}), "inspection")
        self.assertEqual(customer_stage({}), "not_on_portal")
        self.assertEqual(customer_stage({"portal_stage": "junk"}), "not_on_portal")
        self.assertEqual(stage_query("inspection"), {"portal_stage": "inspection"})
        self.assertNotIn("not_on_portal", stage_query("not_on_portal")["portal_stage"]["$nin"])


class SyncTest(unittest.TestCase):
    def run_sync(self, customers, *lines):
        return sync(read_mis(mis_csv(*lines)), customers, NOW)

    def test_moves_counts_and_writes(self):
        moved = customer("111", "Moved", portal_stage="installation", portal_found=True,
                         portal={"status": "Installation", "subsidy_amount": 61800})
        same = customer("222", "Same", portal_stage="agreement", portal_found=True)
        gone = customer("333", "Gone", portal_stage="inspection", portal_found=True)
        fresh = customer("444", "Fresh")
        r = self.run_sync([moved, same, gone, fresh],
                          line("111", "Inspection", installed_on="12-DEC-2026", subsidy_amount=""),
                          line("222", "Upload Agreement"),
                          line("444", "Subsidy Request", inspected_on="10-DEC-2026",
                               loan_taken="Yes", loan_status="Partial Disburse", loan_bank="State Bank of India",
                               loan_t1_on="01-DEC-2026", loan_t1_amount="70000.00"),
                          line("999", "Installation"))
        self.assertEqual(r["counts"]["inspection"], 1)
        self.assertEqual(r["counts"]["agreement"], 1)
        self.assertEqual(r["counts"]["subsidy_request"], 1)
        self.assertEqual(r["counts"]["not_on_portal"], 1)     # Gone

        moves = {(m["from"], m["to"]): [p["name"] for p in m["people"]] for m in r["moves"]}
        self.assertEqual(moves, {("installation", "inspection"): ["Moved"],
                                 ("not_on_portal", "subsidy_request"): ["Fresh"],
                                 ("inspection", "not_on_portal"): ["Gone"]})
        to_inspection = next(m for m in r["moves"] if m["to"] == "inspection")
        self.assertEqual(to_inspection["people"][0]["date"], "2026-12-12")   # the installation date
        self.assertTrue(next(m for m in r["moves"] if m["to"] == "not_on_portal")["back"])

        writes = {oid: fields for oid, fields in r["updates"]}
        self.assertEqual(writes[moved["_id"]]["portal_stage"], "inspection")
        self.assertEqual(writes[moved["_id"]]["portal"]["subsidy_amount"], 61800)   # a blank amount keeps it
        self.assertEqual(writes[gone["_id"]], {"portal_found": False, "portal_stage": "not_on_portal",
                                               "portal_checked_at": NOW})
        loan = writes[fresh["_id"]]["loan"]
        self.assertEqual((loan["status"], loan["bank"], loan["tranche_1"]["amount"]),
                         ("Partial Disburse", "State Bank of India", 70000))
        self.assertTrue(writes[fresh["_id"]]["portal_found"])
        self.assertIn(same["_id"], writes)      # its first MIS details

        self.assertEqual([p["name"] for p in r["todo"]["agreement"]], ["Same"])
        self.assertEqual([p["name"] for p in r["todo"]["subsidy_request"]], ["Fresh"])
        self.assertEqual([x["kind"] for x in r["look"]], ["not_in_app"])
        self.assertEqual(r["summary"]["moved"], 3)

    def test_nothing_changed_writes_nothing(self):
        c = customer("111", "A")
        first = self.run_sync([c], line("111", "Inspection"))
        oid, fields = first["updates"][0]
        c.update(fields)
        again = sync(read_mis(mis_csv(line("111", "Inspection"))), [c], "2026-12-18T10:00:00+00:00")
        self.assertEqual(again["updates"], [])
        self.assertEqual(again["moves"], [])

    def test_work_done_here_that_the_portal_is_behind_on(self):
        installed = customer("111", "Installed", installation_steps=steps("panels"))
        metered = customer("222", "Metered", installation_steps=steps("panels", "net_meter"))
        r = self.run_sync([installed, metered], line("111", "Installation"),
                          line("222", "Inspection", inspection_returned_on="05-DEC-2026",
                               inspection_return_comment="Photo unclear"))
        kinds = sorted((x["kind"], x["name"]) for x in r["look"])
        self.assertEqual(kinds, [("inspection_returned", "Metered"), ("installed_here", "Installed"),
                                 ("net_meter_here", "Metered")])
        row = r["todo"]["installation"][0]
        self.assertEqual(row["here"], ["Panels in 10-12-2026"])


if __name__ == "__main__":
    unittest.main()
