"""
"In portal" / "Portal missing": scripts/mark_portal_found.py marks customers
from the portal list by consumer number; both list pages filter and show it.
Run from backend/:

    venv\\Scripts\\python -m unittest discover -s tests -p "test_portal_found.py" -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.models.customer import portal_query  # noqa: E402
from app.routers import customers, installations  # noqa: E402
import mark_portal_found  # noqa: E402
from test_new_customer_focus import _Coll, steps  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


class MatchTest(unittest.TestCase):
    def test_matches_on_consumer_number_digits(self):
        rows = [{"consumer_no": "119762079493", "name": "A"},
                {"consumer_no": " 222222222222 ", "name": "B"},
                {"consumer_no": "999999999999", "name": "Only on portal"}]
        app = [{"_id": 1, "CONSUMER_NO": "119762079493-U2"},  # suffix in the app
               {"_id": 2, "CONSUMER_NO": "222222222222"},
               {"_id": 3, "CONSUMER_NO": "333333333333"},
               {"_id": 4, "CONSUMER_NO": None}]
        result = mark_portal_found.match(rows, app)
        self.assertEqual([c["_id"] for c in result["found"]], [1, 2])
        self.assertEqual([c["_id"] for c in result["missing"]], [3, 4])
        self.assertEqual([r["name"] for r in result["portal_only"]], ["Only on portal"])

    def test_only_consumer_number_counts(self):
        # Same mobile / app no but another consumer number: still missing.
        rows = [{"consumer_no": "111111111111", "phone": "9999999999", "app_no": "NP-1"}]
        app = [{"_id": 1, "CONSUMER_NO": "222222222222", "CONSUMER_PHONE": "9999999999", "SUBSIDY_APP_NO": "NP-1"}]
        self.assertEqual(len(mark_portal_found.match(rows, app)["missing"]), 1)

    def test_query(self):
        self.assertEqual(portal_query(""), {})
        self.assertEqual(portal_query("found"), {"portal_found": True})
        self.assertEqual(portal_query("missing"), {"portal_found": {"$ne": True}})
        with self.assertRaises(ValueError):
            portal_query("maybe")


@unittest.skipIf(mongomock is None, "pip install mongomock")
class ListFilterTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        self.admin = make_user("admin")
        for name, found in [("Amit", True), ("Bharat", False), ("Chetan", None)]:
            doc = {"CONSUMER_NAME": name, "customer_category": "new", "installation_steps": steps([])}
            if found is not None:
                doc["portal_found"] = found
            self.raw.customers.insert_one(doc)

    def overview(self, **kw):
        params = dict(search="", status="", pending_step="", done_step="", payment="", dealer="", category="",
                      date_from="", date_to="", missing="", flag="", portal="", sort="progress", page=1,
                      limit=20, fetch_all=False)
        params.update(kw)
        return run(installations.installations_overview(**params, user=self.admin))["data"]

    def customers(self, **kw):
        params = dict(search="", page=1, limit=20, sort="name", category="", date_from="", date_to="", portal="")
        params.update(kw)
        return run(customers.list_customers(**params, user=self.admin))["data"]

    def test_installations(self):
        names = lambda rows: sorted(r["CONSUMER_NAME"] for r in rows)  # noqa: E731
        self.assertEqual(names(self.overview(portal="found")), ["Amit"])
        self.assertEqual(names(self.overview(portal="missing")), ["Bharat", "Chetan"])
        flags = {r["CONSUMER_NAME"]: r["portal_found"] for r in self.overview()}
        self.assertEqual(flags, {"Amit": True, "Bharat": False, "Chetan": False})

    def test_customers(self):
        self.assertEqual([c["CONSUMER_NAME"] for c in self.customers(portal="found")], ["Amit"])
        rows = self.customers(portal="missing")
        self.assertEqual([c["CONSUMER_NAME"] for c in rows], ["Bharat", "Chetan"])
        self.assertTrue(all(c["portal_found"] is False for c in rows))

    def test_unknown_value_is_400(self):
        with self.assertRaises(HTTPException) as ctx:
            self.customers(portal="maybe")
        self.assertEqual(ctx.exception.status_code, 400)
        with self.assertRaises(HTTPException) as ctx:
            self.overview(portal="maybe")
        self.assertEqual(ctx.exception.status_code, 400)


class TodayTest(unittest.TestCase):
    """The Today page gets the flag per customer (it filters in the browser)."""

    def test_person_carries_portal_found(self):
        from app.routers import today
        self.assertIn("portal_found", today.TODAY_FIELDS)
        for stored, expected in ((True, True), (False, False), (None, False)):
            c = {"CONSUMER_NAME": "A", "installation_steps": steps([])}
            if stored is not None:
                c["portal_found"] = stored
            _, by_key, done = today._checklist(c)
            self.assertIs(today.person(c, by_key, done, show_money=False)["portal_found"], expected)


if __name__ == "__main__":
    unittest.main()
