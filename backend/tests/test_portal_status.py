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
from app.services.subsidy_check import NotMisFile, combine, read_mis, read_portal_file  # noqa: E402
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
        # The MIS's own subsidy return date (later than the redeem date).
        self.assertEqual(stage_of({"status": "Subsidy Request", "subsidy_redeemed_on": "2026-11-01",
                                   "subsidy_returned_on": "2026-11-20"}), "subsidy_returned")
        self.assertEqual(stage_of({"status": "Subsidy Request", "subsidy_redeemed_on": "2026-12-01",
                                   "subsidy_returned_on": "2026-11-20"}), "subsidy_requested")

    def test_the_lists_sub_status_wins_over_the_dates(self):
        sub = lambda status, sub, **d: stage_of({"status": status, "sub_status": sub, **d})  # noqa: E731
        self.assertEqual(sub("Subsidy Request", "Return", subsidy_redeemed_on="2026-12-01"), "subsidy_returned")
        self.assertEqual(sub("Subsidy Request", "Redeemed"), "subsidy_requested")
        self.assertEqual(sub("Subsidy Request", "Not Redeemed", subsidy_redeemed_on="2026-12-01"), "subsidy_request")
        self.assertEqual(sub("Subsidy Disbursal", "Disbursed"), "subsidy_received")
        self.assertEqual(sub("Subsidy Disbursal", "Pending", subsidy_disbursed_on="2026-12-01"), "subsidy_verified")
        self.assertEqual(sub("Inspection", "Pending"), "inspection")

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
                                 ("not_on_portal", "subsidy_request"): ["Fresh"]})
        self.assertEqual([(m["name"], m["last_stage"]) for m in r["missing"]], [("Gone", "inspection")])
        self.assertEqual(r["summary"]["missing"], 1)
        to_inspection = next(m for m in r["moves"] if m["to"] == "inspection")
        self.assertEqual(to_inspection["people"][0]["date"], "2026-12-12")   # the installation date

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
        self.assertEqual(r["summary"]["moved"], 2)

    def test_every_line_and_customer_is_accounted_for(self):
        on = {"portal_found": True, "portal_stage": "inspection"}
        gone = customer("333", "Gone", installation_steps=steps("panels"), **on)
        found = customer("334", "Found only", portal_found=True)     # marked found, stage never known
        r = self.run_sync([customer("111", "By no", **on),
                           customer("888", "By app", SUBSIDY_APP_NO="np-222-2025"), gone, found,
                           customer("444", "Before", portal_found=False, portal_stage="not_on_portal",
                                    portal={"status": "Installation"}),
                           customer("555", "Never")],
                          line("111", "Inspection"), line("111", "Installation", app_no="NP/9/2024"),
                          line("222", "Inspection"), line("999", "Installation"))
        m, lists = r["match"], r["match_lists"]
        self.assertEqual((m["lines"], m["matched"], m["by_consumer_no"], m["by_app_no"], m["second"], m["not_in_app"]),
                         (4, 2, 1, 1, 1, 1))
        self.assertEqual((m["customers"], m["missing"], m["before_missing"], m["never"]), (6, 2, 1, 1))
        self.assertEqual({k: [x["name"] for x in v] for k, v in lists.items()},
                         {"by_app_no": ["By app"], "second": ["By no"], "before_missing": ["Before"], "never": ["Never"]})
        self.assertEqual(lists["by_app_no"][0]["portal_consumer_no"], "222")
        self.assertEqual([(x["name"], x["last_stage_label"], x["here"]) for x in r["missing"]],
                         [("Found only", "On the portal", []),
                          ("Gone", "Inspection pending", ["Panels in 10-12-2026"])])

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


def list_xlsx(*rows):
    """The portal's application list as an .xlsx (title row-free, like the portal's)."""
    import io
    import openpyxl
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.append(["Sr.No.", "Application Number", "Discom Name", "Circle Name", "Division Name", "Sub Division Name",
               "Consumer Number", "Consumer Name", "Mobile No.", "Proposed Capacity (kWp)", "Status",
               "Submitted On", "Reverification", "Duplicate Sr. No."])
    for i, (no, status, *flags) in enumerate(rows, 1):
        ws.append([str(i), f"NP/{no}/2025", "MSEDCL", "Jalgaon", "Chalisgaon", "Chalisgaon U", no, f"List {no}",
                   "9999999999", "3.000", status, "12-12-26", "Yes" if "rev" in flags else "No",
                   "Yes" if "dup" in flags else "No"])
    out = io.BytesIO()
    wb.save(out)
    return out.getvalue()


class ApplicationListTest(unittest.TestCase):
    def test_files_are_told_apart(self):
        kind, rows = read_portal_file(list_xlsx(("111", "Subsidy Request (Return)", "rev")), "My_Applications_List.xlsx")
        self.assertEqual(kind, "list")
        self.assertEqual({k: rows[0][k] for k in ("consumer_no", "app_no", "status", "sub_status", "reverification",
                                                  "duplicate")},
                         {"consumer_no": "111", "app_no": "NP/111/2025", "status": "Subsidy Request",
                          "sub_status": "Return", "reverification": True, "duplicate": False})
        self.assertEqual(read_portal_file(mis_csv(line("111", "Inspection")), "x.csv")[0], "mis")
        with self.assertRaises(NotMisFile):
            read_portal_file(b"a,b\n1,2\n", "x.csv")
        with self.assertRaises(NotMisFile):
            read_portal_file(b"PK\x03\x04 not really a zip", "x.xlsx")

    def lines(self, mis_lines, list_rows):
        mis = read_mis(mis_csv(*mis_lines)) if mis_lines else None
        listed = read_portal_file(list_xlsx(*list_rows))[1] if list_rows else None
        return combine(mis, listed)

    def test_the_list_status_with_the_mis_dates(self):
        behind = customer("111", "Behind", portal_stage="agreement", portal_found=True)
        back = customer("222", "Back", portal_stage="subsidy_requested", portal_found=True,
                        portal={"status": "Subsidy Request", "subsidy_redeemed_on": "2026-11-01"})
        only = customer("333", "Only in list")
        r = sync(self.lines([line("111", "Upload Agreement", agreement_uploaded_on="16-DEC-2026"),
                             line("222", "Subsidy Request", subsidy_redeemed_on="01-NOV-2026",
                                  last_comment="Bank passbook unclear")],
                            [("111", "Inspection (Pending)", "dup"), ("222", "Subsidy Request (Return)"),
                             ("333", "Installation (Pending)")]),
                 [behind, back, only], NOW)
        writes = {oid: f for oid, f in r["updates"]}
        p = writes[behind["_id"]]["portal"]
        self.assertEqual((p["status"], p["sub_status"], p["mis_status"], p["agreement_uploaded_on"]),
                         ("Inspection", "Pending", "Upload Agreement", "2026-12-16"))
        self.assertEqual(writes[behind["_id"]]["portal_stage"], "inspection")
        self.assertEqual(writes[back["_id"]]["portal_stage"], "subsidy_returned")
        self.assertEqual(writes[only["_id"]]["portal_stage"], "installation")   # list only: no dates
        self.assertEqual(writes[only["_id"]]["loan"], None)

        returned = r["todo"]["subsidy_returned"]
        self.assertEqual([(x["name"], x["status"], x["comment"]) for x in returned],
                         [("Back", "Subsidy Request (Return)", "Bank passbook unclear")])
        move = next(m for m in r["moves"] if m["to"] == "subsidy_returned")
        self.assertTrue(move["back"])
        kinds = sorted((x["kind"], x["name"]) for x in r["look"])
        self.assertEqual(kinds, [("duplicate", "Behind"), ("mis_behind", "Behind")])
        self.assertEqual(next(x for x in r["look"] if x["kind"] == "mis_behind")["mis_status"], "Upload Agreement")

    def test_when_the_missing_list_may_be_wrong(self):
        on = {"portal_found": True, "portal_stage": "inspection"}
        here, gone = customer("111", "Here", **on), customer("222", "Gone", **on)
        caution = lambda lines, cs: sync(lines, cs, NOW)["missing_caution"]  # noqa: E731
        listed = self.lines(None, [("111", "Inspection (Pending)")])
        self.assertIsNone(caution(listed, [here]))
        self.assertIsNone(caution(listed, [here, gone]))                   # a few: ordinary removals
        self.assertEqual(caution(self.lines([line("111", "Inspection")], None), [here, gone]), "mis_only")
        self.assertEqual(caution(listed, [here, *(customer(f"3{i:02}", "X", **on) for i in range(20))]), "many")

    def test_in_the_mis_but_gone_from_the_list_needs_a_look(self):
        a, b = customer("111", "A"), customer("222", "B")
        r = sync(self.lines([line("111", "Inspection"), line("222", "Inspection")], [("111", "Inspection (Pending)")]),
                 [a, b], NOW)
        self.assertEqual([(x["kind"], x["name"]) for x in r["look"]], [("not_in_list", "B")])
        self.assertEqual((r["match"]["both"], r["match"]["list_only"], r["match"]["mis_only"]), (1, 0, 1))
        self.assertEqual(r["missing"], [])

    def test_list_only_keeps_the_stored_dates_and_loan(self):
        loan = {"status": "Disbursed", "bank": "SBI"}
        c = customer("111", "A", portal_stage="inspection", portal_found=True, loan=loan,
                     portal={"status": "Inspection", "installed_on": "2026-12-01", "subsidy_amount": 78000})
        r = sync(self.lines(None, [("111", "Subsidy Request (Not Redeemed)")]), [c], NOW)
        f = dict(r["updates"])[c["_id"]]
        self.assertEqual((f["portal_stage"], f["loan"]), ("subsidy_request", loan))
        self.assertEqual((f["portal"]["installed_on"], f["portal"]["subsidy_amount"], f["portal"]["source"]),
                         ("2026-12-01", 78000, "list"))

    def test_mis_alone_drops_an_older_lists_sub_status(self):
        c = customer("111", "A", portal_stage="subsidy_returned", portal_found=True,
                     portal={"status": "Subsidy Request", "sub_status": "Return"})
        r = sync(self.lines([line("111", "Subsidy Request", subsidy_redeemed_on="10-DEC-2026")], None), [c], NOW)
        f = dict(r["updates"])[c["_id"]]
        self.assertEqual((f["portal"]["sub_status"], f["portal_stage"]), (None, "subsidy_requested"))


if __name__ == "__main__":
    unittest.main()
