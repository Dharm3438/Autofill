"""
Inventory & Orders tab (Today page, admin): panels / inverters required by
customers whose structure is done. No stock is kept; payments play no part;
marking the step done takes the customer off. Run from backend/:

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
    def test_required_counts_only_structure_done_and_ignores_payments(self):
        d = build_orders([
            customer("Up, unpaid", {"structure": "2026-11-20"}),
            customer("Up, paid", {"structure": "2026-11-25"}, received_payments=[{"amount": 90000}]),
            customer("Not started"),
            customer("Installed", {"structure": "2026-11-01", "panels": "2026-11-05", "inverter": "2026-11-05"}),
        ], TODAY)
        self.assertEqual({k: line(d, k)["need"] for k in (PANEL, INVERTER)}, {PANEL: 12, INVERTER: 2})
        self.assertEqual(line(d, PANEL)["customers"], 2)
        self.assertEqual(d["totals"], {"panel": 12, "inverter": 2})
        self.assertEqual([c["name"] for c in d["customers"]], ["Up, unpaid", "Up, paid"])
        self.assertEqual(d["waiting"], 2)
        self.assertNotIn("in_stock", str(d))

    def test_marking_a_step_done_takes_it_off(self):
        d = build_orders([
            customer("Newer", {"structure": "2026-11-28"}),
            customer("Older", {"structure": "2026-11-10"}),
            customer("Panels in", {"structure": "2026-11-01", "panels": "2026-11-20"}),
        ], TODAY)
        self.assertEqual([c["name"] for c in d["customers"]], ["Panels in", "Older", "Newer"])
        self.assertIsNone(person(d, "Panels in")["panel"])
        self.assertEqual(person(d, "Panels in")["inverter"], {"label": "Growatt · 3 kW", "qty": 1})
        self.assertEqual(person(d, "Older")["panel"], {"label": "Waaree · 550 W", "qty": 6})
        self.assertEqual(person(d, "Older")["wait"], 22)
        self.assertEqual((line(d, PANEL)["need"], line(d, INVERTER)["need"]), (12, 3))

    def test_missing_make(self):
        d = build_orders([customer("No make", {"structure": "2026-11-20"}, PANEL_COMPANY=None)], TODAY)
        c = person(d, "No make")
        self.assertEqual((c["panel"], c["missing"]), (None, ["panel"]))
        self.assertEqual([r["category"] for r in d["lines"]], ["inverter"])


@unittest.skipIf(mongomock is None, "pip install mongomock")
class EndpointTest(unittest.TestCase):
    def test_leaves_out_on_hold(self):
        from test_new_customer_focus import _Coll
        from test_permissions import run
        raw = mongomock.MongoClient().db
        database.db = type("DB", (), {"customers": _Coll(raw.customers)})()
        raw.customers.insert_many([customer("Up", {"structure": "2026-11-20"}),
                                   customer("Held", {"structure": "2026-11-20"}, on_hold={"reason": "x"})])
        d = run(inventory.inventory_orders(_=None))["data"]
        self.assertEqual([c["name"] for c in d["customers"]], ["Up"])
        self.assertEqual(line(d, PANEL)["need"], 6)

    def test_reads_only_customers_still_waiting(self):
        """The query itself leaves out customers with nothing required, so
        they never leave the database (777 read for 29 used, before)."""
        raw = mongomock.MongoClient().db
        raw.customers.insert_many([
            customer("Not started"),
            customer("Waiting", {"structure": "2026-11-20"}),
            customer("Inverter only", {"structure": "2026-11-20", "panels": "2026-11-25"}),
            customer("Panels only", {"structure": "2026-11-20", "inverter": "2026-11-25"}),
            customer("All in", {"structure": "2026-11-20", "panels": "2026-11-25", "inverter": "2026-11-26"}),
            customer("Held", {"structure": "2026-11-20"}, on_hold={"reason": "x"}),
        ])
        read = {c["CONSUMER_NAME"] for c in raw.customers.find(inventory.DEMAND_QUERY)}
        self.assertEqual(read, {"Waiting", "Inverter only", "Panels only"})


if __name__ == "__main__":
    unittest.main()
