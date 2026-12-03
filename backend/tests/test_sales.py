"""
Sales overview tests. Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -v

The sales numbers are worked out inside MongoDB (two aggregations), so the
pipeline tests run against mongomock. mongomock can't convert dates with a
timezone, so every test customer has an application date (the created_at
fallback is checked by inspecting the expression instead).
"""
import json
import os
import sys
import unittest
from datetime import date

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.core.permissions import P, ROLE_PERMISSIONS  # noqa: E402
from app.models.installation import INSTALLATION_STEPS  # noqa: E402
from app.routers import sales  # noqa: E402

from test_installations_overview import _AsyncDB  # noqa: E402
from test_permissions import run  # noqa: E402

KEYS = [s["key"] for s in INSTALLATION_STEPS]


class PeriodTest(unittest.TestCase):
    today = date(2026, 11, 29)

    def r(self, period, **kw):
        return sales.period_range(period, self.today, kw.get("from_"), kw.get("to"))

    def test_month_compares_same_days_of_last_month(self):
        self.assertEqual(self.r("month"), (date(2026, 11, 1), self.today, date(2026, 10, 1), date(2026, 10, 29)))

    def test_previous_stretch_never_runs_into_the_current_period(self):
        # 31 March vs February: February has no 31st, so it stops at 28 Feb.
        start, end, ps, pe = sales.period_range("month", date(2026, 3, 31))
        self.assertEqual((ps, pe), (date(2026, 2, 1), date(2026, 2, 28)))

    def test_quarter_and_financial_year_start_in_april(self):
        self.assertEqual(self.r("quarter")[0], date(2026, 10, 1))
        self.assertEqual(self.r("fy")[:3], (date(2026, 4, 1), self.today, date(2025, 4, 1)))
        self.assertEqual(sales.period_range("fy", date(2027, 2, 10))[0], date(2026, 4, 1))
        self.assertEqual(sales.period_range("quarter", date(2027, 2, 10))[0], date(2027, 1, 1))

    def test_last_fy_is_a_whole_year(self):
        self.assertEqual(self.r("last_fy"), (date(2025, 4, 1), date(2026, 3, 31), date(2024, 4, 1), date(2025, 3, 31)))

    def test_all_time_has_no_range(self):
        self.assertEqual(self.r("all"), (None, None, None, None))

    def test_custom_range_is_checked(self):
        self.assertEqual(self.r("custom", from_="2026-01-01", to="2026-01-31")[:2], (date(2026, 1, 1), date(2026, 1, 31)))
        with self.assertRaises(HTTPException):
            self.r("custom", from_="2026-02-01", to="2026-01-01")
        with self.assertRaises(HTTPException):
            self.r("custom", from_="nope", to="2026-01-01")

    def test_sale_date_falls_back_to_india_day_of_creation(self):
        # created_at is ISO text (customers.py stores datetime.isoformat()), not a
        # BSON date: $dateToString on it failed the whole page in production.
        # mongomock can't run timezones, so check the expression's shape.
        registered, rest = sales.SALE_DATE["$ifNull"]
        self.assertEqual(registered, "$REGISTERED_DATE")
        portal, rest = rest["$ifNull"]
        self.assertEqual(portal, "$SUBSIDY_APP_DATE")
        app_date, created = rest["$ifNull"]
        self.assertEqual(app_date, "$CONSUMER_APP_DATE")
        by_type = {b["case"]["$eq"][1]: b["then"] for b in created["$switch"]["branches"]}
        self.assertEqual(set(by_type), {"date", "string"})
        text = by_type["string"]["$dateToString"]
        self.assertEqual(text["timezone"], "+05:30")
        parsed = text["date"]["$dateFromString"]
        self.assertEqual(parsed["timezone"], "UTC")
        self.assertIsNone(parsed["onError"])
        self.assertIsNone(created["$switch"]["default"])

    def test_only_admin_sees_sales(self):
        holders = [r for r, perms in ROLE_PERMISSIONS.items() if P.SALES_VIEW in perms]
        self.assertEqual(holders, ["admin"])


def _steps(done):
    return [{"key": k, "status": "done" if k in done else "pending"} for k in KEYS]


@unittest.skipIf(mongomock is None, "mongomock not installed")
class SummaryTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = _AsyncDB(self.raw)
        real_today = sales.local_today
        sales.local_today = lambda: date(2026, 11, 29)
        self.addCleanup(setattr, sales, "local_today", real_today)

    def add(self, name, app_date, cost=100000, kw=3.0, dealer="Sunrise", district="Jalna",
            payments=(), done=(), **extra):
        self.raw.customers.insert_one({
            "CONSUMER_NAME": name, "CONSUMER_APP_DATE": app_date, "SYSTEM_COST": cost,
            "SOLAR_CAPACITY": kw, "DEALER_NAME": dealer, "INSTALLATION_DISTRICT": district,
            "received_payments": [{"amount": a, "date": d} for a, d in payments],
            "installation_steps": _steps(done), **extra,
        })

    def summary(self, **kw):
        params = dict(period="fy", from_=None, to=None, dealer="", district="")
        params.update(kw)
        return run(sales.sales_summary(**params, _=None))["data"]

    def test_totals_count_only_sales_in_the_period(self):
        self.add("A", "2026-05-10", cost=200000, kw=5, NO_OF_PANEL=9, payments=[(50000, "2026-05-12")])
        self.add("B", "2026-11-02", cost=100000, kw=3.3, NO_OF_PANEL=6, payments=[(100000, "2026-11-05")])
        self.add("Old", "2025-12-01", cost=999999)
        t = self.summary()["totals"]
        self.assertEqual(t["customers"], 2)
        self.assertEqual(t["sales_value"], 300000)
        self.assertEqual(t["capacity_kw"], 8.3)
        self.assertEqual(t["panels"], 15)
        self.assertEqual(t["received"], 150000)
        self.assertEqual(t["outstanding"], 150000)
        self.assertEqual(t["due_customers"], 1)

    def test_only_new_customers_not_on_hold(self):
        self.add("App, work finished", "2026-06-01", cost=100000, customer_category="old",
                 payments=[(10000, "2026-06-02")])
        self.add("Imported new", "2026-06-01", cost=50000, customer_category="new", import_batch="b1",
                 payments=[(5000, "2026-06-02")])
        self.add("Imported old", "2026-06-01", cost=70000, customer_category="old", import_batch="b1",
                 payments=[(70000, "2026-06-02")])
        self.add("New", "2026-06-01", cost=80000, customer_category="new")
        self.add("On hold", "2026-06-01", cost=60000, payments=[(20000, "2026-06-02")],
                 on_hold={"since": "2026-06-03", "by": "x", "reason": None})
        d = self.summary()
        t = d["totals"]
        self.assertEqual((t["customers"], t["sales_value"], t["received"], t["outstanding"]),
                         (2, 130000, 5000, 125000))
        # Money received by payment date follows the same rule.
        self.assertEqual(d["collected"], 5000)

    def test_overpayment_does_not_reduce_outstanding(self):
        self.add("Over", "2026-06-01", cost=100000, payments=[(120000, "2026-06-02")])
        self.add("Due", "2026-06-01", cost=100000, payments=[(40000, "2026-06-02")])
        self.assertEqual(self.summary()["totals"]["outstanding"], 60000)

    def test_previous_period_is_the_same_stretch_last_year(self):
        self.add("Now", "2026-07-01", cost=100000)
        self.add("Then", "2025-07-01", cost=50000)
        self.add("Too late last year", "2025-12-15", cost=70000)  # after 29 Nov 2025
        d = self.summary()
        self.assertEqual(d["previous"], {"customers": 1, "sales_value": 50000, "capacity_kw": 3.0})
        self.assertEqual(d["totals"]["customers"], 1)

    def test_months_cover_the_whole_range_with_collections_by_payment_date(self):
        # Sold last year, paid this year: the payment counts, the sale doesn't.
        self.add("Old", "2025-12-01", cost=100000, payments=[(30000, "2026-04-20"), (5000, None)])
        self.add("New", "2026-06-15", cost=200000, payments=[(80000, "2026-06-20")])
        d = self.summary()
        months = {m["month"]: m for m in d["months"]}
        self.assertEqual(list(months)[0], "2026-04")
        self.assertEqual(list(months)[-1], "2026-11")
        self.assertEqual(months["2026-04"]["collected"], 30000)
        self.assertEqual(months["2026-04"]["value"], 0)
        self.assertEqual(months["2026-06"]["value"], 200000)
        self.assertEqual(months["2026-06"]["collected"], 80000)
        self.assertEqual(d["collected"], 110000)  # undated 5,000 has no day in the range

    def test_all_time_counts_undated_payments(self):
        self.add("Old", "2025-12-01", cost=100000, payments=[(30000, "2026-04-20"), (5000, None)])
        d = self.summary(period="all")
        self.assertEqual(d["collected"], 35000)
        self.assertIsNone(d["previous"])
        self.assertEqual([m["month"] for m in d["months"]], ["2025-12", "2026-04"])

    def test_dealers_ranked_by_value_with_outstanding(self):
        self.add("A", "2026-05-01", cost=100000, dealer="Small")
        self.add("B", "2026-05-01", cost=300000, dealer="Big", payments=[(100000, "2026-05-02")])
        self.add("C", "2026-05-01", cost=100000, dealer=None)
        dealers = self.summary()["dealers"]
        self.assertEqual(dealers[0], {"name": "Big", "customers": 1, "value": 300000, "kw": 3.0, "outstanding": 200000})
        self.assertIn(None, [d["name"] for d in dealers])

    def test_filters_apply_to_everything(self):
        self.add("A", "2026-05-01", dealer="X", district="Beed", payments=[(10, "2026-05-02")])
        self.add("B", "2026-05-01", dealer="Y", district="Jalna", payments=[(20, "2026-05-02")])
        d = self.summary(dealer="X")
        self.assertEqual(d["totals"]["customers"], 1)
        self.assertEqual(d["collected"], 10)
        self.assertEqual(self.summary(district="Jalna")["districts"][0]["name"], "Jalna")

    def test_stages_follow_the_furthest_step(self):
        self.add("none", "2026-05-01")
        self.add("started", "2026-05-01", done=["structure"])
        self.add("installed", "2026-05-01", done=["structure", "panels"])
        self.add("meter", "2026-05-01", done=["inverter", "net_meter"])
        self.add("subsidy", "2026-05-01", done=["subsidy_received"])
        self.assertEqual(self.summary()["stages"], {
            "not_started": 1, "in_progress": 1, "installed": 1, "net_meter": 1, "subsidy": 1,
        })

    def test_equipment_banks_and_sizes(self):
        self.add("A", "2026-05-01", kw=3, INVERTER_MAKE="Make A", PANEL_COMPANY="Co X", NO_OF_PANEL=6, BANK_LOAN="SBI")
        self.add("B", "2026-05-01", kw=4.5, INVERTER_MAKE="Make A", PANEL_COMPANY="Co X", NO_OF_PANEL=8, BANK_LOAN=None)
        self.add("C", "2026-05-01", kw=12, INVERTER_MAKE=None)
        d = self.summary()
        self.assertEqual(d["inverters"], [{"name": "Make A", "customers": 2}])
        self.assertEqual(d["panels"], [{"name": "Co X", "customers": 2, "panels": 14}])
        self.assertEqual(d["banks"], [{"name": "SBI", "customers": 1}])
        self.assertEqual(d["totals"]["loan_customers"], 1)
        self.assertEqual([s["band"] for s in d["sizes"]], ["Up to 3 kW", "3–5 kW", "10+ kW"])

    def test_outstanding_list_is_largest_due_first_and_small(self):
        for i in range(15):
            self.add(f"C{i}", "2026-05-01", cost=100000 + i * 1000, payments=[(50000, "2026-05-02")])
        self.add("Paid", "2026-05-01", cost=100000, payments=[(100000, "2026-05-02")])
        rows = self.summary()["outstanding"]
        self.assertEqual(len(rows), sales.TOP_OUTSTANDING)
        self.assertEqual(rows[0]["name"], "C14")
        self.assertEqual(rows[0]["due"], 64000)
        self.assertEqual(set(rows[0]), {"id", "name", "dealer", "kw", "cost", "received", "due"})

    def test_answer_stays_small_with_many_customers(self):
        for i in range(400):
            self.add(f"Customer {i}", f"2026-{(i % 8) + 4:02d}-01", dealer=f"Dealer {i % 30}",
                     payments=[(1000, "2026-06-01")], CONSUMER_ADDRESS="x" * 200)
        size = len(json.dumps(self.summary()))
        self.assertLess(size, 8000, "the sales answer must not grow with the customer count")

    def test_unknown_period_rejected(self):
        with self.assertRaises(HTTPException):
            self.summary(period="week")


if __name__ == "__main__":
    unittest.main()
