"""
Today page: which team list each customer lands on, what blocks them, and
what each role is allowed to see. Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_today.py" -v
"""
import os
import sys
import unittest
from datetime import date

from bson import ObjectId

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from app.core import database  # noqa: E402
from app.models.installation import INSTALLATION_STEPS  # noqa: E402
from app.routers import today as today_router  # noqa: E402
from app.routers.today import WIRING_KEYS, build_today  # noqa: E402

TODAY = date(2026, 11, 29)
WIRING = list(WIRING_KEYS)
PANEL = ("panel", "Waaree", "550")
INVERTER = ("inverter", "Growatt", "3 kW")


def steps(done):
    """done: {step_key: "YYYY-MM-DD"}."""
    return [{"key": s["key"], "status": "done" if s["key"] in done else "pending",
             "completed_date": done.get(s["key"]), "performed_by": None} for s in INSTALLATION_STEPS]


def on(day, *keys):
    return {k: day for k in keys}


def customer(name, done=None, received=0, cost=180_000, kw=3, **extra):
    doc = {
        "_id": ObjectId(), "CONSUMER_NAME": name, "CONSUMER_PHONE": "9876543210",
        "DEALER_NAME": "Sai Solar", "INSTALLATION_CITY": "Paithan",
        "INSTALLATION_DISTRICT": "Chhatrapati Sambhajinagar", "SOLAR_CAPACITY": kw,
        "PANEL_COMPANY": "Waaree", "PANEL_WATT": 550, "NO_OF_PANEL": 6,
        "INVERTER_MAKE": "Growatt", "INVERTER_CAPACITY": 3,
        "SYSTEM_COST": cost, "received_payments": [{"amount": received}] if received else [],
        "installation_steps": steps(done or {}), "CONSUMER_APP_DATE": "2026-11-20",
    }
    doc.update(extra)
    return doc


# 3 kW at ₹1,80,000: subsidy 78,000 → their own share is 1,02,000.
PAID = 102_000
SITE_DONE = {**on("2026-11-20", "structure", "cement_grouting", "painting", *WIRING, "inverter")}


def board(customers, stock=None, money=True, order=True):
    stock = {PANEL: 100, INVERTER: 100} if stock is None else stock
    return build_today(customers, stock, TODAY, show_money=money, show_order=order)


def jobs_of(data, name):
    ids = {cid for cid, p in data["customers"].items() if p["name"] == name}
    return sorted(job for job, rows in data["jobs"].items() if any(r["id"] in ids for r in rows))


def row_of(data, job, name):
    return next(r for r in data["jobs"][job] if data["customers"][r["id"]]["name"] == name)


class PlacementTest(unittest.TestCase):
    def test_each_stage_lands_on_the_right_lists(self):
        d = board([
            customer("New"),
            customer("Structure up", on("2026-11-27", "structure")),
            customer("Wired", on("2026-11-25", "structure", "cement_grouting", "painting", *WIRING), received=PAID),
            customer("Panels next", SITE_DONE, received=PAID),
            customer("Installed", {**SITE_DONE, "panels": "2026-11-26"}, received=PAID),
            customer("Docs in", {**SITE_DONE, **on("2026-11-26", "panels", "dcr_ready", "rts_upload", "document_upload")}),
            customer("Meter in", {**SITE_DONE, **on("2026-11-26", "panels", "dcr_ready", "rts_upload",
                                                     "document_upload", "net_meter")}),
            customer("Finished", {s["key"]: "2026-11-01" for s in INSTALLATION_STEPS}),
        ])
        self.assertEqual(jobs_of(d, "New"), ["structure"])
        # Grouting, colour and wiring can all start once the structure is up.
        self.assertEqual(jobs_of(d, "Structure up"), ["grouting", "painting", "wiring"])
        self.assertEqual(jobs_of(d, "Wired"), ["wiring"])
        self.assertEqual(row_of(d, "wiring", "Wired")["actions"], ["inverter"])
        self.assertEqual(jobs_of(d, "Panels next"), ["panels"])
        self.assertEqual(jobs_of(d, "Installed"), ["office"])
        self.assertEqual(row_of(d, "office", "Installed")["actions"], ["dcr_ready"])
        self.assertEqual(jobs_of(d, "Docs in"), ["net_meter"])
        self.assertEqual(jobs_of(d, "Meter in"), ["subsidy"])
        self.assertEqual(jobs_of(d, "Finished"), [])
        self.assertNotIn("Finished", [p["name"] for p in d["customers"].values()])

    def test_wait_and_late(self):
        d = board([customer("A", on("2026-11-20", "structure")), customer("B", on("2026-11-27", "structure"))])
        rows = d["jobs"]["grouting"]
        # Longest waiting first; red after 7 days.
        self.assertEqual([(d["customers"][r["id"]]["name"], r["wait"], r["late"]) for r in rows],
                         [("A", 9, True), ("B", 2, False)])
        self.assertEqual(d["customers"][rows[0]["id"]]["day"], 9)

    def test_stuck_after_ten_idle_days(self):
        d = board([
            customer("Idle", on("2026-11-10", "structure", "cement_grouting")),
            customer("Busy", on("2026-11-25", "structure")),
            customer("Waiting subsidy", {s["key"]: "2026-09-01" for s in INSTALLATION_STEPS[:-1]}),
        ])
        self.assertEqual([d["customers"][r["id"]]["name"] for r in d["jobs"]["stuck"]], ["Idle"])
        self.assertEqual(d["jobs"]["stuck"][0]["last_step"], "Cement Grouting")


class PanelsGateTest(unittest.TestCase):
    def test_panels_blocked_until_own_share_is_paid(self):
        d = board([customer("Short", SITE_DONE, received=PAID - 1), customer("Paid", SITE_DONE, received=PAID)])
        short, paid = row_of(d, "panels", "Short"), row_of(d, "panels", "Paid")
        self.assertFalse(short["ready"])
        self.assertEqual(short["actions"], [])
        self.assertIn("Collect ₹1 first", short["notes"][0]["text"])
        self.assertTrue(paid["ready"])
        self.assertEqual(paid["actions"], ["panels"])
        self.assertEqual([(c["due"], c["panels_next"]) for c in d["collect"]], [(1, True)])

    def test_grouting_and_colour_only_warn(self):
        done = {k: v for k, v in SITE_DONE.items() if k not in ("cement_grouting", "painting")}
        r = row_of(board([customer("No colour", done, received=PAID)]), "panels", "No colour")
        self.assertTrue(r["ready"])
        self.assertEqual([n["text"] for n in r["notes"] if n["tone"] == "warn"],
                         ["Grouting not done yet", "Colour not done yet"])

    def test_stock_goes_to_the_longest_waiting(self):
        older = {**SITE_DONE, **on("2026-11-10", *WIRING, "inverter")}
        d = board([customer("Newer", SITE_DONE, received=PAID), customer("Older", older, received=PAID)],
                  stock={PANEL: 8, INVERTER: 0})
        self.assertTrue(row_of(d, "panels", "Older")["ready"])
        newer = row_of(d, "panels", "Newer")
        self.assertFalse(newer["ready"])
        self.assertEqual(newer["notes"][0]["text"], "Need 6 × Waaree · 550 W, 2 in stock")

    def test_inverter_needs_stock_but_wiring_does_not(self):
        d = board([
            customer("Both left", on("2026-11-25", "structure")),
            customer("Inverter left", on("2026-11-25", "structure", *WIRING)),
        ], stock={PANEL: 0, INVERTER: 0})
        both, inv = row_of(d, "wiring", "Both left"), row_of(d, "wiring", "Inverter left")
        self.assertEqual((both["ready"], both["actions"]), (True, ["group:wiring"]))
        self.assertEqual((inv["ready"], inv["actions"]), (False, []))
        self.assertIn("No Growatt · 3 kW inverter in stock", [n["text"] for n in inv["notes"]])

    def test_order_counts_everyone_whose_structure_is_up(self):
        d = board([customer("A", on("2026-11-25", "structure")), customer("B", on("2026-11-25", "structure")),
                   customer("Not started")], stock={PANEL: 4, INVERTER: 2})
        self.assertEqual([(o["label"], o["need"], o["in_stock"], o["order"]) for o in d["order"]],
                         [("Waaree · 550 W", 12, 4, 8)])


class RoleTest(unittest.TestCase):
    def test_installation_team_sees_no_money(self):
        d = board([customer("Short", SITE_DONE, received=10_000),
                   customer("Meter in", {s["key"]: "2026-11-01" for s in INSTALLATION_STEPS[:-1]})],
                  money=False, order=False)
        self.assertNotIn("collect", d)
        self.assertNotIn("order", d)
        self.assertEqual(row_of(d, "panels", "Short")["notes"][0]["text"], "Waiting for office to clear payment")
        self.assertNotIn("₹", str(d))
        self.assertTrue(row_of(d, "panels", "Short")["notes"])


@unittest.skipIf(mongomock is None, "pip install mongomock")
class EndpointTest(unittest.TestCase):
    def setUp(self):
        from test_new_customer_focus import _Coll
        from test_permissions import make_user
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers), "inventory": _Coll(self.raw.inventory),
        })()
        self.make_user = make_user

    def call(self, *roles):
        from test_permissions import run
        return run(today_router.today_board(user=self.make_user(*roles)))["data"]

    def test_leaves_out_on_hold_and_imported_old(self):
        self.raw.customers.insert_many([
            customer("Active"),
            customer("Held", on_hold={"reason": "x"}),
            customer("Imported old", {s["key"]: "2026-01-01" for s in INSTALLATION_STEPS[:-1]},
                     customer_category="old", import_batch="b1"),
        ])
        d = self.call("admin")
        self.assertEqual([p["name"] for p in d["customers"].values()], ["Active"])
        self.assertEqual(d["on_hold"], 1)
        self.assertIn("collect", d)
        self.assertNotIn("collect", self.call("documents", "installation"))

    def test_admin_only(self):
        from app.core.permissions import P, has_perm
        self.assertTrue(has_perm(self.make_user("admin"), P.TODAY_VIEW))
        for role in ("installation", "data_entry", "documents"):
            self.assertFalse(has_perm(self.make_user(role), P.TODAY_VIEW), role)

    def test_uses_stock_on_hand(self):
        self.raw.inventory.insert_one({"category": "panel", "company": "Waaree", "spec": "550", "stock": 10})
        self.raw.customers.insert_many([
            customer("Panels next", SITE_DONE, received=PAID),
            customer("Installed", {**SITE_DONE, "panels": "2026-11-26"}),   # used 6 of the 10
        ])
        r = self.call("admin")["jobs"]["panels"][0]
        self.assertFalse(r["ready"])
        self.assertEqual(r["notes"][0]["text"], "Need 6 × Waaree · 550 W, 4 in stock")


if __name__ == "__main__":
    unittest.main()
