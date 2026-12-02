"""
Inventory & Orders tab (Today page, admin): what to order counts only
customers whose structure is done; payments play no part. Run from backend/:

    venv\\Scripts\\python -m unittest discover -s tests -p "test_inventory_orders.py" -v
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
from app.routers import inventory  # noqa: E402
from app.routers.inventory import build_orders  # noqa: E402

TODAY = date(2026, 12, 2)
PANEL = ("panel", "Waaree", "550")
INVERTER = ("inverter", "Growatt", "3 kW")


def customer(name, done=None, panels=6, **extra):
    """done: {step_key: "YYYY-MM-DD"}."""
    done = done or {}
    doc = {
        "_id": ObjectId(), "CONSUMER_NAME": name, "DEALER_NAME": "Sai Solar", "INSTALLATION_CITY": "Paithan",
        "NO_OF_PANEL": panels, "PANEL_COMPANY": "Waaree", "PANEL_WATT": 550,
        "INVERTER_MAKE": "Growatt", "INVERTER_CAPACITY": 3,
        "received_payments": [],
        "installation_steps": [{"key": s["key"], "status": "done" if s["key"] in done else "pending",
                                "completed_date": done.get(s["key"]), "performed_by": None}
                               for s in INSTALLATION_STEPS],
    }
    doc.update(extra)
    return doc


def line(data, key):
    return next(r for r in data["lines"] if (r["category"], r["company"], r["spec"]) == key)


def person(data, name):
    return next(c for c in data["customers"] if c["name"] == name)


class BuildOrdersTest(unittest.TestCase):
    def test_need_counts_only_structure_done_and_ignores_payments(self):
        d = build_orders([
            customer("Up, unpaid", {"structure": "2026-11-20"}),
            customer("Up, paid", {"structure": "2026-11-25"}, received_payments=[{"amount": 90000}]),
            customer("Not started"),
            customer("Installed", {"structure": "2026-11-01", "panels": "2026-11-05", "inverter": "2026-11-05"}),
        ], {PANEL: 20, INVERTER: 1}, TODAY)
        p = line(d, PANEL)
        self.assertEqual((p["need"], p["later"], p["consumed"], p["in_stock"], p["order"], p["customers"]),
                         (12, 6, 6, 14, 0, 2))
        i = line(d, INVERTER)
        self.assertEqual((i["need"], i["later"], i["consumed"], i["in_stock"], i["order"]), (2, 1, 1, 0, 2))
        self.assertEqual(d["totals"], {"panel": {"order": 0, "short_lines": 0},
                                       "inverter": {"order": 2, "short_lines": 1}})
        self.assertEqual([c["name"] for c in d["customers"]], ["Up, unpaid", "Up, paid"])
        self.assertEqual(d["waiting"], 2)

    def test_stock_goes_to_the_longest_waiting_first(self):
        d = build_orders([
            customer("Newer", {"structure": "2026-11-28"}),
            customer("Older", {"structure": "2026-11-10"}),
            customer("Panels in", {"structure": "2026-11-01", "panels": "2026-11-20"}),
        ], {PANEL: 12, INVERTER: 1}, TODAY)
        self.assertEqual([c["name"] for c in d["customers"]], ["Panels in", "Older", "Newer"])
        # 12 panels in, 6 used: 6 left → Older gets them; 1 inverter → Panels in.
        self.assertEqual(person(d, "Panels in")["status"], "in_stock")
        self.assertIsNone(person(d, "Panels in")["panel"])
        self.assertEqual(person(d, "Older")["status"], "order_inverter")
        self.assertTrue(person(d, "Older")["panel"]["in_stock"])
        self.assertEqual(person(d, "Newer")["status"], "order_both")
        self.assertEqual(person(d, "Older")["wait"], 22)
        self.assertEqual(d["covered"], 1)
        self.assertEqual(line(d, PANEL)["order"], 6)

    def test_missing_make_and_stock_only_lines(self):
        d = build_orders([customer("No make", {"structure": "2026-11-20"}, PANEL_COMPANY=None)],
                         {("panel", "Adani", "540"): 10}, TODAY)
        c = person(d, "No make")
        self.assertEqual((c["status"], c["missing"]), ("order_inverter", ["panel"]))
        adani = line(d, ("panel", "Adani", "540"))
        self.assertEqual((adani["in_stock"], adani["need"], adani["order"]), (10, 0, 0))


@unittest.skipIf(mongomock is None, "pip install mongomock")
class EndpointTest(unittest.TestCase):
    def test_leaves_out_on_hold(self):
        from test_new_customer_focus import _Coll
        from test_permissions import run
        raw = mongomock.MongoClient().db
        database.db = type("DB", (), {"customers": _Coll(raw.customers), "inventory": _Coll(raw.inventory)})()
        raw.customers.insert_many([customer("Up", {"structure": "2026-11-20"}),
                                   customer("Held", {"structure": "2026-11-20"}, on_hold={"reason": "x"})])
        raw.inventory.insert_one({"category": "panel", "company": "Waaree", "spec": "550", "stock": 4})
        d = run(inventory.inventory_orders(_=None))["data"]
        self.assertEqual([c["name"] for c in d["customers"]], ["Up"])
        self.assertEqual(line(d, PANEL)["order"], 2)


if __name__ == "__main__":
    unittest.main()
