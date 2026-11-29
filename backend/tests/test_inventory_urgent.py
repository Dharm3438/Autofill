"""
Inventory "Urgent": pending units for customers who have paid ₹25,000 or more.
Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_inventory_urgent.py" -v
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

from app.core import database  # noqa: E402
from app.models.inventory import URGENT_MIN_RECEIVED  # noqa: E402
from app.routers import inventory  # noqa: E402
from test_new_customer_focus import _Coll, steps  # noqa: E402
from test_permissions import run  # noqa: E402


def pay(*amounts):
    return [{"amount": a, "date": "2026-11-01", "mode": "online"} for a in amounts]


@unittest.skipIf(mongomock is None, "pip install mongomock")
class InventoryUrgentTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "inventory": _Coll(self.raw.inventory),
        })()

    def add(self, name, payments=(), done=(), **extra):
        doc = {
            "CONSUMER_NAME": name, "installation_steps": steps(list(done)),
            "NO_OF_PANEL": 6, "PANEL_COMPANY": "UTL", "PANEL_WATT": 540,
            "INVERTER_MAKE": "Growatt", "INVERTER_CAPACITY": 3.0,
            "received_payments": list(payments),
        }
        doc.update(extra)
        self.raw.customers.insert_one(doc)

    def overview(self):
        return run(inventory.inventory_overview(_=None))["data"]

    def panel_line(self):
        return self.overview()["categories"][0]["items"][0]

    def test_limit_is_25000(self):
        self.assertEqual(URGENT_MIN_RECEIVED, 25_000)
        self.assertEqual(self.overview()["urgent_min_received"], 25_000)

    def test_urgent_counts_customers_paid_at_least_the_limit(self):
        self.add("Nothing paid")
        self.add("Below limit", pay(24_999))
        self.add("Exactly limit", pay(25_000))
        self.add("Several payments", pay(10_000, 15_000))   # adds up to 25,000
        data = self.overview()
        self.assertEqual(data["totals"]["panel"], {
            "required": 24, "urgent": 12, "in_stock": 0, "shortfall": 12,
        })
        self.assertEqual(data["totals"]["inverter"]["required"], 4)
        self.assertEqual(data["totals"]["inverter"]["urgent"], 2)

    def test_installed_and_on_hold_are_not_urgent(self):
        self.add("Panels fitted", pay(50_000), done=["panels"])
        self.add("On hold", pay(50_000), on_hold={"reason": "waiting"})
        line = self.panel_line()
        self.assertEqual((line["required"], line["urgent"], line["consumed"]), (0, 0, 6))

    def test_shortfall_is_urgent_minus_stock(self):
        self.add("Paid", pay(30_000))
        self.add("Unpaid A")
        self.add("Unpaid B")
        self.raw.inventory.insert_one({"category": "panel", "company": "UTL", "spec": "540", "stock": 4})
        line = self.panel_line()
        self.assertEqual((line["required"], line["urgent"], line["in_stock"]), (18, 6, 4))
        # Only the paid customer's panels must be ordered now, not all 18.
        self.assertEqual(line["shortfall"], 2)

        self.raw.inventory.update_one({"category": "panel"}, {"$set": {"stock": 10}})
        self.assertEqual(self.panel_line()["shortfall"], 0)


    def line_customers(self, category="panel", company="UTL", spec="540"):
        return run(inventory.inventory_line_customers(
            category=category, company=company, spec=spec, _=None))["data"]

    def test_line_customers_urgent_first_then_by_amount(self):
        self.add("Small", pay(5_000), DEALER_NAME="Sai Solar")
        self.add("Big", pay(80_000), DEALER_NAME="Om Traders")
        self.add("Limit", pay(25_000))
        self.add("Zero")
        self.add("Fitted", pay(90_000), done=["panels"])
        self.add("Held", pay(90_000), on_hold={"reason": "waiting"})
        self.add("Other watt", pay(90_000), PANEL_WATT=550)
        data = self.line_customers()
        self.assertEqual(data["label"], "UTL · 540 W")
        rows = data["customers"]
        self.assertEqual([r["name"] for r in rows], ["Big", "Limit", "Small", "Zero"])
        self.assertEqual([r["urgent"] for r in rows], [True, True, False, False])
        big = rows[0]
        self.assertEqual((big["dealer"], big["qty"], big["received"]), ("Om Traders", 6, 80_000))
        self.assertIsNone(rows[1]["dealer"])
        self.assertEqual(big["steps_done"], 0)
        self.assertGreater(big["steps_total"], 0)
        # Exactly the line's Need: 4 customers × 6 panels.
        self.assertEqual(sum(r["qty"] for r in rows), self.panel_line()["required"])

    def test_line_customers_for_inverter_line(self):
        self.add("A", pay(30_000))
        self.add("B", pay(30_000), done=["inverter"])
        rows = self.line_customers("inverter", "Growatt", "3 kW")["customers"]
        self.assertEqual([(r["name"], r["qty"]) for r in rows], [("A", 1)])


if __name__ == "__main__":
    unittest.main()
