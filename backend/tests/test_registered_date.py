"""
The registered date: the one date every page sorts by. Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_registered_date.py" -v

  • portal date, else application date, else the India day the customer was added
  • derived on every save and repaired at startup (sync_registered_dates)
  • Customers (default sort), Installations, Today and Sales all use it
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
from app.models.customer import (  # noqa: E402
    REGISTERED_DATE_PROJECTION, created_day, derived_fields, registered_date, registered_date_fixes,
)
from app.routers import customers, installations, today  # noqa: E402
from test_new_customer_focus import _Coll, steps  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


class RuleTest(unittest.TestCase):
    def test_portal_then_application_then_day_added(self):
        added = "2026-12-01T10:00:00+00:00"
        self.assertEqual(registered_date({"SUBSIDY_APP_DATE": "2026-11-20", "CONSUMER_APP_DATE": "2026-11-01",
                                          "created_at": added}), "2026-11-20")
        self.assertEqual(registered_date({"CONSUMER_APP_DATE": "2026-11-01", "created_at": added}), "2026-11-01")
        self.assertEqual(registered_date({"SUBSIDY_APP_DATE": None, "created_at": added}), "2026-12-01")
        self.assertIsNone(registered_date({}))

    def test_day_added_is_india_day(self):
        # 20:15 UTC is 01:45 the next morning in India.
        self.assertEqual(created_day("2026-11-29T20:15:03.123456+00:00"), "2026-11-30")
        self.assertEqual(created_day("2026-11-29T10:15:03+00:00"), "2026-11-29")
        self.assertIsNone(created_day("junk"))
        self.assertIsNone(created_day(None))

    def test_derived_on_every_save(self):
        new = derived_fields({"created_at": "2026-12-02T05:00:00+00:00"})
        self.assertEqual(new["REGISTERED_DATE"], "2026-12-02")
        # The portal date typed in later moves the customer to it.
        later = derived_fields({"created_at": "2026-12-02T05:00:00+00:00", "SUBSIDY_APP_DATE": "2026-10-15"})
        self.assertEqual(later["REGISTERED_DATE"], "2026-10-15")

    def test_fixes_only_wrong_values(self):
        docs = [
            {"_id": 1, "SUBSIDY_APP_DATE": "2026-10-01", "REGISTERED_DATE": "2026-10-01"},   # right
            {"_id": 2, "SUBSIDY_APP_DATE": "2026-10-02", "REGISTERED_DATE": "2026-11-29"},   # stale
            {"_id": 3, "created_at": "2026-11-28T06:00:00+00:00"},                           # missing
        ]
        self.assertEqual(registered_date_fixes(docs), [(2, "2026-10-02"), (3, "2026-11-28")])
        self.assertEqual(set(REGISTERED_DATE_PROJECTION),
                         {"SUBSIDY_APP_DATE", "CONSUMER_APP_DATE", "created_at", "REGISTERED_DATE"})


@unittest.skipIf(mongomock is None, "pip install mongomock")
class PagesTest(unittest.TestCase):
    """Imported (portal date, created on the import day), typed by hand with an
    application date only, and typed by hand with no date at all."""

    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {"customers": _Coll(self.raw.customers)})()
        self.admin = make_user("admin")
        for i, (name, portal, app, added) in enumerate([
            ("Imported Sept", "2026-09-10", "2026-09-10", "2026-11-28T06:00:00+00:00"),
            ("Imported Nov", "2026-11-05", "2026-11-05", "2026-11-28T06:00:00+00:00"),
            ("Typed app date", None, "2026-10-20", "2026-11-30T06:00:00+00:00"),
            ("Typed no date", None, None, "2026-12-02T06:00:00+00:00"),
        ]):
            self.raw.customers.insert_one({
                "CONSUMER_NAME": name, "customer_category": "new", "SUBSIDY_APP_DATE": portal,
                "CONSUMER_APP_DATE": app, "created_at": added, "installation_steps": steps([]),
                "CONSUMER_NO": f"{i:012d}",
            })
        self.synced = run(database.sync_registered_dates(type("DB", (), {"customers": _AsyncColl(self.raw.customers)})()))

    def customers_list(self, **kw):
        params = dict(search="", page=1, limit=10, sort="registered_desc", category="", date_from="", date_to="")
        params.update(kw)
        return [c["CONSUMER_NAME"] for c in run(customers.list_customers(**params, user=self.admin))["data"]]

    def overview(self, **kw):
        params = dict(search="", status="", pending_step="", done_step="", payment="", dealer="", category="",
                      date_from="", date_to="", missing="", flag="", sort="progress", page=1, limit=20, fetch_all=False)
        params.update(kw)
        return [r["CONSUMER_NAME"] for r in run(installations.installations_overview(**params, user=self.admin))["data"]]

    def test_startup_sync_sets_every_customer(self):
        self.assertEqual(self.synced, 4)
        got = {c["CONSUMER_NAME"]: c["REGISTERED_DATE"] for c in self.raw.customers.find()}
        self.assertEqual(got, {"Imported Sept": "2026-09-10", "Imported Nov": "2026-11-05",
                               "Typed app date": "2026-10-20", "Typed no date": "2026-12-02"})
        # Second run: nothing to do.
        self.assertEqual(run(database.sync_registered_dates(
            type("DB", (), {"customers": _AsyncColl(self.raw.customers)})())), 0)

    def test_customers_registered_sorts(self):
        latest_first = ["Typed no date", "Imported Nov", "Typed app date", "Imported Sept"]
        self.assertEqual(self.customers_list(sort="registered_desc"), latest_first)
        self.assertEqual(self.customers_list(sort="registered_asc"), latest_first[::-1])

    def test_default_sort_is_portal_date_latest_first(self):
        import inspect
        for fn in (customers.list_customers, installations.installations_overview):
            self.assertEqual(inspect.signature(fn).parameters["sort"].default.default, "portal_date_desc")

    def test_portal_date_sorts_put_customers_without_one_last(self):
        # Only the imported ones have a portal date; the typed ones go last both ways.
        for listing in (self.customers_list, self.overview):
            latest = listing(sort="portal_date_desc")
            oldest = listing(sort="portal_date_asc")
            self.assertEqual(latest[:2], ["Imported Nov", "Imported Sept"])
            self.assertEqual(oldest[:2], ["Imported Sept", "Imported Nov"])
            self.assertEqual(sorted(latest[2:]), ["Typed app date", "Typed no date"])
            self.assertEqual(sorted(oldest[2:]), ["Typed app date", "Typed no date"])

    def test_portal_oldest_pages_across_the_blank_ones(self):
        whole = self.customers_list(sort="portal_date_asc")
        paged = [n for page in (1, 2, 3, 4) for n in self.customers_list(sort="portal_date_asc", page=page, limit=1)]
        self.assertEqual(paged, whole)
        three = self.customers_list(sort="portal_date_asc", page=1, limit=3) +             self.customers_list(sort="portal_date_asc", page=2, limit=3)
        self.assertEqual(three, whole)

    def test_installations_uses_the_same_order(self):
        latest_first = ["Typed no date", "Imported Nov", "Typed app date", "Imported Sept"]
        self.assertEqual(self.overview(sort="registered_desc"), latest_first)
        self.assertEqual(self.overview(sort="registered_asc"), latest_first[::-1])
        # Equal progress (nothing done) → latest registered first.
        self.assertEqual(self.overview(sort="progress"), latest_first)

    def test_installations_falls_back_before_sync(self):
        self.raw.customers.update_many({}, {"$unset": {"REGISTERED_DATE": ""}})
        self.assertEqual(self.overview(sort="registered_desc")[:3], ["Imported Nov", "Typed app date", "Imported Sept"])



class TodayTest(unittest.TestCase):
    def test_registered_is_the_registered_date(self):
        from test_today import TODAY, customer
        for k in ("SUBSIDY_APP_DATE", "CONSUMER_APP_DATE", "created_at", "REGISTERED_DATE"):
            self.assertIn(k, today.TODAY_FIELDS)
        rows = [
            customer("Stored", REGISTERED_DATE="2026-11-01", SUBSIDY_APP_DATE="2026-11-01"),
            customer("Portal", SUBSIDY_APP_DATE="2026-10-15"),          # not synced yet
            customer("Added", CONSUMER_APP_DATE=None, created_at="2026-12-02T05:00:00+00:00"),
        ]
        data = today.build_today(rows, TODAY, show_money=True)
        got = {p["name"]: p["registered"] for p in data["customers"].values()}
        self.assertEqual(got, {"Stored": "2026-11-01", "Portal": "2026-10-15", "Added": "2026-12-02"})


class _AsyncColl:
    """find() as an async iterator and update_one() as a coroutine (motor-like)."""

    def __init__(self, coll):
        self.c = coll

    def find(self, q, projection=None):
        docs = list(self.c.find(q, projection))

        class It:
            def __aiter__(self):
                self.it = iter(docs)
                return self

            async def __anext__(self):
                try:
                    return next(self.it)
                except StopIteration:
                    raise StopAsyncIteration
        return It()

    async def update_one(self, q, u):
        return self.c.update_one(q, u)


if __name__ == "__main__":
    unittest.main()
