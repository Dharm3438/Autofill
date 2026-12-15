"""
Request payments page: every new customer in one card (not started, the three
stages to ask for money now, paid up), by dealer.
Run from backend/:

    pip install mongomock
    venv\Scripts\python -m unittest discover -s tests -p "test_payment_due.py" -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.core.permissions import P, has_perm  # noqa: E402
from app.models.installation import subsidy_for_kw  # noqa: E402
from app.routers import payments  # noqa: E402
from test_new_customer_focus import _Coll, steps  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


def pay(*amounts):
    return [{"amount": a, "date": "2026-11-01", "mode": "online"} for a in amounts]


class SubsidyRuleTest(unittest.TestCase):
    def test_amounts(self):
        cases = {1: 30_000, 2: 60_000, 3: 78_000, 5: 78_000, 10: 78_000,
                 1.5: 45_000, 2.5: 69_000, 3.3: 78_000, 0: 0, None: 0, "x": 0}
        for kw, amount in cases.items():
            self.assertEqual(subsidy_for_kw(kw), amount, kw)


@unittest.skipIf(mongomock is None, "pip install mongomock")
class PaymentsDueTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        self.raw.catalog_items.insert_many([
            {"type": "dealer", "value": "Sai Solar", "phone": "9000000001"},
            {"type": "dealer", "value": "Om Traders"},
        ])

    def add(self, name, done=(), payments=(), cost=185_000, kw=3, dealer="Sai Solar", **extra):
        doc = {
            "CONSUMER_NAME": name, "CONSUMER_PHONE": "9876543210", "DEALER_NAME": dealer,
            "SYSTEM_COST": cost, "SOLAR_CAPACITY": kw,
            "installation_steps": steps(list(done)), "received_payments": list(payments),
        }
        doc.update(extra)
        self.raw.customers.insert_one(doc)

    def due(self, details=False):
        return run(payments.payments_due(details=details, _=None))["data"]

    def stage_of(self, name):
        return next((r["stage"], r["due"]) for r in self.due()["customers"] if r["name"] == name)

    def by_name(self):
        return {r["name"]: r for r in self.due()["customers"]}

    def test_structure_done_owes_own_share_before_panels(self):
        # 3 kW, ₹1,85,000: own share = 1,85,000 − 78,000 = 1,07,000.
        self.add("Structure up", done=["structure"], payments=pay(20_000))
        self.add("Not started", done=[])
        self.add("Structure up, share paid", done=["structure"], payments=pay(107_000))
        rows = self.due()["customers"]
        # Everyone is listed; the one who owes comes first.
        self.assertEqual([(r["name"], r["stage"], r["due"]) for r in rows], [
            ("Structure up", "before_panels", 87_000),
            ("Not started", "not_started", 0),
            ("Structure up, share paid", "paid_up", 0),
        ])
        r = rows[0]
        self.assertEqual((r["target"], r["subsidy"], r["received"], r["phone"], r["kw"]),
                         (107_000, 78_000, 20_000, "9876543210", 3))
        self.assertEqual((r["total"], r["balance"], r["work"], r["cost_set"]), (185_000, 165_000, "structure", True))
        paid = rows[2]
        self.assertEqual((paid["balance"], paid["work"]), (78_000, "structure"))

    def test_subsidy_source_portal_kw_commercial(self):
        # Portal amount wins; Commercial without one gets ₹0; else from kW.
        self.add("Portal", done=["structure"], portal={"subsidy_amount": 70_000})
        self.add("By kW", done=["structure"], kw=2)
        self.add("Commercial", done=["structure"], INSTALLATION_TYPE="Commercial")
        self.add("Commercial on portal", done=["structure"], INSTALLATION_TYPE="Commercial",
                 portal={"subsidy_amount": 30_000})
        rows = self.by_name()
        got = {n: (r["subsidy"], r["subsidy_source"], r["due"]) for n, r in rows.items()}
        self.assertEqual(got, {
            "Portal": (70_000, "portal", 115_000),
            "By kW": (60_000, "kw", 125_000),
            # No subsidy: the whole price is their own share.
            "Commercial": (0, "commercial", 185_000),
            "Commercial on portal": (30_000, "portal", 155_000),
        })

    def test_details_for_the_printout(self):
        self.add("Printed", done=["structure"], INSTALLATION_CITY="Pachora",
                 INVERTER_MAKE="UTL", INVERTER_CAPACITY=3, PANEL_COMPANY="WAAREE", PANEL_WATT=550, NO_OF_PANEL=6,
                 received_payments=[
                     {"amount": 20_000, "date": "2026-11-05", "mode": "cheque", "cheque_no": "004512",
                      "cheque_bank": "SBI", "receipt_no": "RA/26-27/0002"},
                     {"amount": 10_000, "date": "2026-10-01", "mode": "cash", "receipt_no": "RA/26-27/0001"},
                     {"amount": -2_000, "date": "2026-10-20", "source": "tally", "tally_ref": "g1",
                      "tally": {"voucher": "Journal", "no": "264"}},
                 ])
        plain = self.by_name()["Printed"]
        self.assertNotIn("payments", plain)   # the page itself gets totals only
        r = {x["name"]: x for x in self.due(details=True)["customers"]}["Printed"]
        self.assertEqual((r["city"], r["inverter_make"], r["inverter_kw"], r["panel_company"],
                          r["panel_watt"], r["panels"]), ("Pachora", "UTL", 3, "WAAREE", 550, 6))
        self.assertEqual([(p["date"], p["amount"], p["mode"], p["receipt_no"], p["tally"]) for p in r["payments"]], [
            ("2026-10-01", 10_000, "cash", "RA/26-27/0001", None),
            ("2026-10-20", -2_000, None, None, "Journal 264"),
            ("2026-11-05", 20_000, "cheque", "RA/26-27/0002", None),
        ])
        self.assertEqual((r["payments"][2]["cheque_bank"], r["payments"][2]["cheque_no"]), ("SBI", "004512"))
        self.assertEqual(r["received"], 28_000)

    def test_not_started_tracks_advance(self):
        self.add("Advance", done=[], payments=pay(25_000))
        r = self.by_name()["Advance"]
        self.assertEqual((r["stage"], r["due"], r["work"], r["total"], r["received"], r["balance"], r["since"]),
                         ("not_started", 0, "not_started", 185_000, 25_000, 160_000, None))

    def test_wiring_ticked_without_structure_still_counts(self):
        self.add("Wired only", done=["wiring"])
        self.assertEqual(self.stage_of("Wired only"), ("before_panels", 107_000))

    def test_installed_owes_rest_of_own_share(self):
        self.add("Installed", done=["wiring", "panels"], payments=pay(60_000))
        self.assertEqual(self.stage_of("Installed"), ("installed", 47_000))

    def test_installed_share_paid_moves_to_balance_subsidy_pending(self):
        # Own share 1,07,000 paid (more, even): the subsidy part is still owed, so
        # they show under Subsidy / balance even though Subsidy Received isn't ticked.
        self.add("Share paid", done=["wiring", "panels"], payments=pay(110_000))
        self.add("Exactly share", done=["panels"], payments=pay(107_000))
        self.add("All paid", done=["panels"], payments=pay(185_000))
        self.add("Share due", done=["panels"], payments=pay(60_000))
        rows = self.by_name()
        self.assertEqual(rows["All paid"]["stage"], "paid_up")
        r = rows["Share paid"]
        self.assertEqual((r["stage"], r["due"], r["target"], r["subsidy_pending"]), ("balance", 75_000, 185_000, True))
        self.assertEqual((rows["Exactly share"]["stage"], rows["Exactly share"]["due"]), ("balance", 78_000))
        self.assertEqual((rows["Share due"]["stage"], rows["Share due"]["subsidy_pending"]), ("installed", False))

    def test_subsidy_received_owes_whole_balance(self):
        self.add("Subsidy in", done=["wiring", "panels", "subsidy_received"], payments=pay(107_000, 43_000))
        self.add("Settled", done=["panels", "subsidy_received"], payments=pay(185_000))
        rows = self.due()["customers"]
        self.assertEqual([(r["name"], r["stage"], r["due"], r["subsidy_pending"]) for r in rows],
                         [("Subsidy in", "balance", 35_000, False), ("Settled", "paid_up", 0, False)])
        self.assertEqual((rows[1]["balance"], rows[1]["work"]), (0, "subsidy"))

    def test_small_system_and_no_cost(self):
        self.add("Small", done=["panels"], payments=pay(10_000), cost=120_000, kw=2)   # share 60,000
        self.add("Old import", done=["panels", "subsidy_received"], cost=None, payments=pay(5_000))
        self.add("Zero cost", done=["structure"], cost=0)
        self.add("Not started", done=[], cost=None)
        data = self.due()
        self.assertEqual([(r["name"], r["due"]) for r in data["customers"] if r["due"]], [("Small", 50_000)])
        # Without a system cost: in the card their work has reached, nothing due,
        # flagged for the "System cost not set" card — started or not.
        no_cost = {r["name"]: (r["stage"], r["work"], r["received"], r["total"], r["balance"])
                   for r in data["customers"] if not r["cost_set"]}
        self.assertEqual(no_cost, {
            "Old import": ("balance", "subsidy", 5_000, None, None),
            "Zero cost": ("before_panels", "structure", 0, None, None),
            "Not started": ("not_started", "not_started", 0, None, None),
        })
        self.assertEqual(data["no_cost"], 3)

    def test_rows_carry_numbers_for_the_search_box(self):
        # The page searches in the browser: every row (both lists) carries the
        # consumer no, portal no and app no, null when blank.
        self.add("With numbers", done=["structure"], CONSUMER_NO="123456789012",
                 SUBSIDY_APP_NO="NP-MHSED26-1", CONSUMER_APP_NO="12345678")
        self.add("Blank numbers", done=["structure"], cost=None)
        data = self.due()
        rows = {r["name"]: r for r in data["customers"]}
        r = rows["With numbers"]
        self.assertEqual((r["consumer_no"], r["subsidy_app_no"], r["app_no"]),
                         ("123456789012", "NP-MHSED26-1", "12345678"))
        n = rows["Blank numbers"]
        self.assertEqual((n["consumer_no"], n["subsidy_app_no"], n["app_no"]), (None, None, None))

    def test_on_hold_and_imported_old_left_out(self):
        self.add("Normal", done=["wiring"])
        self.add("Held", done=["wiring"], on_hold={"since": "2026-11-01", "by": "x", "reason": None})
        self.add("Imported old", done=["panels", "subsidy_received"],
                 customer_category="old", import_batch="b1")
        # Every "old" customer is left out, even an app one that finished the work.
        self.add("App old", done=["panels", "subsidy_received"], customer_category="old")
        # "new" (or no category yet) stays, imported or not.
        self.add("Imported new", done=["wiring"], customer_category="new", import_batch="b1")
        names = sorted(r["name"] for r in self.due()["customers"])
        self.assertEqual(names, ["Imported new", "Normal"])

    def test_dealer_totals_and_phone(self):
        self.add("A", done=["structure"])                                # 1,07,000 stage 1
        self.add("B", done=["panels"], payments=pay(100_000))            # 7,000 stage 2
        self.add("C", done=["subsidy_received"], dealer="Om Traders")    # 1,85,000 stage 3
        self.add("D", done=["wiring"], dealer=None, cost=100_000, kw=1)  # 70,000 stage 1, no dealer
        self.add("E", done=[], dealer="Om Traders")                      # not started: nothing due
        self.add("F", done=["structure"], payments=pay(107_000), dealer="New Dealer")  # paid up
        data = self.due()
        self.assertEqual(data["total_due"], 369_000)
        self.assertEqual(data["stages"], {
            "not_started": {"due": 0, "count": 1},
            "before_panels": {"due": 177_000, "count": 2},
            "installed": {"due": 7_000, "count": 1},
            "balance": {"due": 185_000, "count": 1},
            "paid_up": {"due": 0, "count": 1},
        })
        dealers = data["dealers"]
        # Biggest total first; "no dealer" always last; a dealer with nobody owing is listed with zeros.
        self.assertEqual([d["dealer"] for d in dealers], ["Om Traders", "Sai Solar", "New Dealer", None])
        self.assertEqual((dealers[0]["total"], dealers[0]["count"]), (185_000, 1))
        self.assertEqual((dealers[2]["total"], dealers[2]["count"]), (0, 0))
        sai = dealers[1]
        self.assertEqual((sai["phone"], sai["total"], sai["count"]), ("9000000001", 114_000, 2))
        self.assertEqual(sai["stages"]["before_panels"], {"due": 107_000, "count": 1})
        self.assertIsNone(dealers[0]["phone"])

    # ── Payment Receipt window ──
    def receipts(self, **kw):
        kw.setdefault("search", "")
        kw.setdefault("filter", "all")
        return run(payments.receipt_customers(**kw, _=None))["data"]

    def test_receipts_list_new_not_on_hold_latest_payment_first(self):
        sent = {"receipt_no": "RA/26-27/0001", "receipt_sent_at": "2026-11-02T10:00:00"}
        self.add("Paid earlier", payments=[{**pay(50_000)[0], "date": "2026-10-01", **sent}])
        self.add("Paid lately", payments=[{**pay(20_000)[0], "date": "2026-11-20"}])
        self.add("Nothing yet")
        self.add("Held", payments=pay(10_000), on_hold={"since": "2026-11-01"})
        self.add("Old one", payments=pay(10_000), customer_category="old")
        data = self.receipts()
        rows = data["customers"]
        self.assertEqual([r["name"] for r in rows], ["Paid lately", "Paid earlier", "Nothing yet"])
        late = rows[0]
        self.assertEqual((late["total"], late["received"], late["balance"], late["unsent"]),
                         (185_000, 20_000, 165_000, 1))
        self.assertEqual(late["last_payment"]["date"], "2026-11-20")
        self.assertIsNone(rows[2]["last_payment"])
        self.assertEqual(rows[1]["unsent"], 0)
        self.assertEqual(data["counts"], {"all": 3, "due": 3, "unsent": 1, "paid": 0})

    def test_receipts_search_lists_exact_matches_first(self):
        self.add("Anil Chowdhary", payments=[{**pay(10_000)[0], "date": "2026-11-20"}])
        self.add("Sunil Chaudhary", payments=[{**pay(10_000)[0], "date": "2026-10-01"}])
        self.add("Ganesh Patil")
        rows = self.receipts(search="Chaudhary")["customers"]
        # Sunil's payment is older, but his name is the exact match.
        self.assertEqual([(r["name"], bool(r.get("similar"))) for r in rows],
                         [("Sunil Chaudhary", False), ("Anil Chowdhary", True)])

    def test_receipts_filters(self):
        self.add("Due, unsent", payments=pay(10_000))
        self.add("Fully paid", payments=[{**pay(185_000)[0], "receipt_printed_at": "2026-11-02T10:00:00"}])
        self.add("No cost", cost=None, payments=pay(5_000))
        names = lambda f: sorted(r["name"] for r in self.receipts(filter=f)["customers"])
        self.assertEqual(names("due"), ["Due, unsent"])
        self.assertEqual(names("paid"), ["Fully paid"])
        self.assertEqual(names("unsent"), ["Due, unsent", "No cost"])
        self.assertIsNone(next(r for r in self.receipts()["customers"] if r["name"] == "No cost")["balance"])
        with self.assertRaises(HTTPException):
            self.receipts(filter="nope")

    def test_receipts_search_finds_everyone(self):
        self.add("Ravindra Govind Chavan", customer_category="old")
        self.add("Sunil Chavan", on_hold={"since": "2026-11-01"})
        self.add("Mahesh Jadhav")
        rows = self.receipts(search="chavan")["customers"]
        self.assertEqual(sorted((r["name"], r["group"]) for r in rows),
                         [("Ravindra Govind Chavan", "old"), ("Sunil Chavan", "on_hold")])

    def test_admin_only(self):
        self.assertTrue(has_perm(make_user("admin"), P.PAYMENTS_MANAGE))
        for role in ("installation", "documents", "data_entry"):
            self.assertFalse(has_perm(make_user(role), P.PAYMENTS_MANAGE), role)
        route = next(r for r in payments.router.routes if r.path.endswith("/due"))
        dep = route.dependant.dependencies[0].call
        receipts_route = next(r for r in payments.router.routes if r.path.endswith("/receipts"))
        self.assertEqual(receipts_route.dependant.dependencies[0].call.__required_permissions__, (P.PAYMENTS_MANAGE,))
        with self.assertRaises(HTTPException) as ctx:
            run(dep(user=make_user("installation")))
        self.assertEqual(ctx.exception.status_code, 403)
        run(dep(user=make_user("admin")))  # no error


if __name__ == "__main__":
    unittest.main()
