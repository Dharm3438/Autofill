"""
"Request payment" box: installed customers who owe money now.
Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_payment_due.py" -v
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
from app.routers import installations  # noqa: E402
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
class PaymentDueTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {"customers": _Coll(self.raw.customers)})()

    def add(self, name, done=(), payments=(), cost=185_000, kw=3, **extra):
        doc = {
            "CONSUMER_NAME": name, "CONSUMER_PHONE": "9876543210", "DEALER_NAME": "Sai Solar",
            "SYSTEM_COST": cost, "SOLAR_CAPACITY": kw,
            "installation_steps": steps(list(done)), "received_payments": list(payments),
        }
        doc.update(extra)
        self.raw.customers.insert_one(doc)

    def due(self):
        return run(installations.installations_payment_due(_=None))["data"]

    def test_installed_owes_own_share_until_subsidy(self):
        # 3 kW, ₹1,85,000: own share = 1,85,000 − 78,000 = 1,07,000.
        self.add("Ramesh", done=["panels"], payments=pay(60_000))
        self.add("Paid share", done=["panels"], payments=pay(107_000))   # nothing more for now
        self.add("Not installed", done=["structure"], payments=pay(0))
        rows = self.due()["customers"]
        self.assertEqual([r["name"] for r in rows], ["Ramesh"])
        r = rows[0]
        self.assertEqual((r["kind"], r["due"], r["target"], r["subsidy"], r["received"]),
                         ("own_share", 47_000, 107_000, 78_000, 60_000))
        self.assertEqual((r["phone"], r["dealer"], r["kw"]), ("9876543210", "Sai Solar", 3))

    def test_subsidy_received_owes_whole_balance(self):
        self.add("Vijay", done=["panels", "subsidy_received"], payments=pay(107_000, 43_000))
        self.add("Settled", done=["panels", "subsidy_received"], payments=pay(185_000))
        rows = self.due()["customers"]
        self.assertEqual([(r["name"], r["kind"], r["due"]) for r in rows], [("Vijay", "balance", 35_000)])

    def test_small_system_subsidy(self):
        # 2 kW, ₹1,20,000: own share 60,000.
        self.add("Small", done=["panels"], payments=pay(10_000), cost=120_000, kw=2)
        self.assertEqual(self.due()["customers"][0]["due"], 50_000)

    def test_no_cost_customers_left_out_and_order(self):
        self.add("Old import", done=["panels", "subsidy_received"], cost=None)
        self.add("A", done=["panels"], payments=pay(100_000))      # due 7,000
        self.add("B", done=["subsidy_received"], payments=pay(0))  # due 1,85,000
        data = self.due()
        self.assertEqual([r["name"] for r in data["customers"]], ["B", "A"])
        self.assertEqual(data["total_due"], 192_000)

    def test_admin_only(self):
        self.assertTrue(has_perm(make_user("admin"), P.PAYMENTS_MANAGE))
        for role in ("installation", "documents", "data_entry"):
            self.assertFalse(has_perm(make_user(role), P.PAYMENTS_MANAGE), role)
        route = next(r for r in installations.router.routes if r.path.endswith("/payment-due"))
        dep = route.dependant.dependencies[0].call
        with self.assertRaises(HTTPException) as ctx:
            run(dep(user=make_user("installation")))
        self.assertEqual(ctx.exception.status_code, 403)
        run(dep(user=make_user("admin")))  # no error


if __name__ == "__main__":
    unittest.main()
