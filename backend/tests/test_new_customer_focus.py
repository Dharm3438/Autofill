"""
Narrowing the lists to the work still to do. Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_new_customer_focus.py" -v

  • a customer turns Old once every work step (all but Subsidy Received) is done
  • search looks in name, phone, consumer no, subsidy portal no (and app no)
  • the portal application date (SUBSIDY_APP_DATE) filters and sorts both lists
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
from app.models.customer import portal_date_query, search_query, search_words  # noqa: E402
from app.models.customer import NEW_FROM  # noqa: E402
from app.models.installation import INSTALLATION_STEPS, WORK_STEP_KEYS  # noqa: E402
from app.models.installation import InstallationStepUpdate  # noqa: E402
from app.routers import customers, installations  # noqa: E402
from test_permissions import make_user, run  # noqa: E402

KEYS = [s["key"] for s in INSTALLATION_STEPS]


def steps(done):
    return [{"key": k, "status": "done" if k in done else "pending", "completed_date": None,
             "performed_by": None} for k in KEYS]


class CategoryRuleTest(unittest.TestCase):
    def test_new_from_1_april_2026(self):
        self.assertEqual(NEW_FROM, "2026-04-01")
        self.assertEqual(len(WORK_STEP_KEYS), 14)
        self.assertNotIn("subsidy_received", WORK_STEP_KEYS)

    @unittest.skipIf(mongomock is None, "pip install mongomock")
    def test_startup_turns_old_customers_from_april_new(self):
        raw = mongomock.MongoClient().db
        raw.customers.insert_many([
            {"CONSUMER_NAME": "March", "customer_category": "old", "REGISTERED_DATE": "2026-03-31"},
            {"CONSUMER_NAME": "April", "customer_category": "old", "REGISTERED_DATE": "2026-04-01"},
            {"CONSUMER_NAME": "Nov", "customer_category": "old", "REGISTERED_DATE": "2026-11-10"},
            {"CONSUMER_NAME": "Made here", "customer_category": "new", "REGISTERED_DATE": "2025-12-01"},
        ])
        class Customers:
            async def update_many(self, q, u):
                return raw.customers.update_many(q, u)
        db = type("DB", (), {"customers": Customers()})()
        self.assertEqual(run(database.sync_new_from_date(db)), 2)
        cats = {c["CONSUMER_NAME"]: c["customer_category"] for c in raw.customers.find()}
        self.assertEqual(cats, {"March": "old", "April": "new", "Nov": "new", "Made here": "new"})
        self.assertEqual(run(database.sync_new_from_date(db)), 0)


class QueryHelpersTest(unittest.TestCase):
    def test_search_fields(self):
        q = search_query("  1197 ")
        self.assertEqual(len(q["$and"]), 1)
        ors = q["$and"][0]["$or"]
        self.assertEqual([list(c)[0] for c in ors],
                         ["CONSUMER_NAME", "CONSUMER_PHONE", "CONSUMER_NO", "SUBSIDY_APP_NO", "CONSUMER_APP_NO",
                          "INSTALLATION_CITY", "INSTALLATION_DISTRICT", "DISCOM_REGISTERED_OFFICE"])
        self.assertEqual(ors[0]["CONSUMER_NAME"], {"$regex": "1197", "$options": "i"})
        self.assertEqual(search_query("a.*")["$and"][0]["$or"][0]["CONSUMER_NAME"]["$regex"], r"a\.\*")
        self.assertEqual(search_query(" "), {})
        # Only punctuation stays literal text (never "no filter").
        self.assertEqual(search_words(" ( "), ["("])

    def test_search_words(self):
        self.assertEqual(search_words("Ravindra  Chavan"), ["Ravindra", "Chavan"])
        self.assertEqual(search_words("Chavan, Ravindra."), ["Chavan", "Ravindra"])
        # A number typed with spaces / dashes is one run of digits.
        self.assertEqual(search_words("98765 43210"), ["9876543210"])
        self.assertEqual(search_words("1234-5678-9012"), ["123456789012"])
        self.assertEqual(search_words("Chavan 98765 43210"), ["Chavan", "9876543210"])
        # Letters keep their dashes (portal numbers, "-U2" suffixes).
        self.assertEqual(search_words("NP-MHSED26-2"), ["NP-MHSED26-2"])
        self.assertEqual(len(search_words(" ".join("abcdefghijklmnop"))), 10)

    def test_portal_date_range(self):
        self.assertEqual(portal_date_query("2026-01-01", "2026-03-31"),
                         {"SUBSIDY_APP_DATE": {"$gte": "2026-01-01", "$lte": "2026-03-31"}})
        self.assertEqual(portal_date_query("", "2026-03-31"), {"SUBSIDY_APP_DATE": {"$lte": "2026-03-31"}})
        self.assertEqual(portal_date_query(), {})
        with self.assertRaises(ValueError):
            portal_date_query("31-03-2026")


class _Cursor:
    def __init__(self, cur):
        self.cur = cur

    def sort(self, spec):
        self.cur = self.cur.sort(spec)
        return self

    def skip(self, n):
        self.cur = self.cur.skip(n)
        return self

    def limit(self, n):
        self.cur = self.cur.limit(n)
        return self

    def collation(self, _c):
        return self

    def __aiter__(self):
        self.it = iter(self.cur)
        return self

    async def __anext__(self):
        try:
            return next(self.it)
        except StopIteration:
            raise StopAsyncIteration


class _Coll:
    """Just enough of motor over mongomock for the list, overview and step saves."""

    def __init__(self, coll):
        self.c = coll

    def find(self, q, projection=None):
        return _Cursor(self.c.find(q, projection))

    async def find_one(self, q, projection=None):
        return self.c.find_one(q, projection)

    async def count_documents(self, q):
        return self.c.count_documents(q)

    async def update_one(self, q, u):
        return self.c.update_one(q, u)

    def aggregate(self, pipeline):
        docs = list(self.c.aggregate(pipeline))

        class Agg:
            async def to_list(self, length=None):
                return docs if length is None else docs[:length]
        return Agg()


@unittest.skipIf(mongomock is None, "pip install mongomock")
class ListsTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {"customers": _Coll(self.raw.customers),
                                      "catalog_items": _Coll(self.raw.catalog_items)})()
        self.admin = make_user("admin")
        for name, cat, date, no, phone, subsidy in [
            ("Amit", "new", "2026-03-01", "111111111111", "9000000001", "NP-MHSED26-1"),
            ("Bharat", "old", "2026-01-15", "222222222222", "9000000002", "NP-MHSED26-2"),
            ("Chetan", "new", "2025-12-20", "333333333333", "9000000003", "NP-MHSED26-3"),
            ("Dinesh", "new", None, "444444444444", "9000000004", None),
        ]:
            self.raw.customers.insert_one({
                "CONSUMER_NAME": name, "customer_category": cat, "SUBSIDY_APP_DATE": date, "CONSUMER_NO": no,
                "CONSUMER_PHONE": phone, "SUBSIDY_APP_NO": subsidy, "installation_steps": steps([]),
                "created_at": f"2026-01-0{len(name) % 9}",
            })

    def customers_list(self, **kw):
        params = dict(search="", page=1, limit=10, sort="newest", category="", date_from="", date_to="")
        params.update(kw)
        return [c["CONSUMER_NAME"] for c in run(customers.list_customers(**params, user=self.admin))["data"]]

    def overview(self, **kw):
        params = dict(search="", status="", pending_step="", done_step="", payment="", dealer="", category="",
                      date_from="", date_to="", missing="", flag="", sort="progress", page=1, limit=20, fetch_all=False)
        params.update(kw)
        return [r["CONSUMER_NAME"] for r in run(installations.installations_overview(**params, user=self.admin))["data"]]

    def test_search_finds_by_each_field_in_both_lists(self):
        for text in ("bhar", "222222222222", "9000000002", "np-mhsed26-2"):
            self.assertEqual(self.customers_list(search=text), ["Bharat"], text)
            self.assertEqual(self.overview(search=text), ["Bharat"], text)

    def test_search_matches_each_word_in_both_lists(self):
        self.raw.customers.insert_one({
            "CONSUMER_NAME": "Ravindra Govind Chavan", "customer_category": "new", "CONSUMER_NO": "555555555555-U2",
            "CONSUMER_PHONE": "9876543210", "installation_steps": steps([]), "created_at": "2026-01-05",
        })
        self.raw.customers.insert_one({
            "CONSUMER_NAME": "Ravindra Patil", "customer_category": "new", "CONSUMER_NO": "666666666666",
            "CONSUMER_PHONE": "9000000006", "installation_steps": steps([]), "created_at": "2026-01-06",
        })
        cases = {
            "Ravindra Chavan": ["Ravindra Govind Chavan"],   # a middle name in between
            "chavan ravindra": ["Ravindra Govind Chavan"],   # any order
            "Ravi Cha": ["Ravindra Govind Chavan"],          # parts of words
            "Ravindra": ["Ravindra Govind Chavan", "Ravindra Patil"],
            "Ravindra 9876": ["Ravindra Govind Chavan"],     # name + phone
            "98765 43210": ["Ravindra Govind Chavan"],       # number typed with a space
            "5555-5555-5555": ["Ravindra Govind Chavan"],    # stored with a -U2 suffix
            "Ravindra Shinde": [],                           # every word must match
        }
        for text, names in cases.items():
            self.assertEqual(sorted(self.customers_list(search=text)), names, text)
            self.assertEqual(sorted(self.overview(search=text)), names, text)

    def test_portal_date_filter_and_sort(self):
        both_ends = dict(date_from="2026-01-01", date_to="2026-03-01")
        self.assertEqual(self.customers_list(sort="portal_date_desc", **both_ends), ["Amit", "Bharat"])
        self.assertEqual(self.overview(sort="portal_date_desc", **both_ends), ["Amit", "Bharat"])
        self.assertEqual(self.customers_list(sort="portal_date_asc", category="new", date_from="2025-01-01"),
                         ["Chetan", "Amit"])
        self.assertEqual(self.overview(sort="portal_date_asc", category="new", date_from="2025-01-01"),
                         ["Chetan", "Amit"])
        # No date → never inside a range; newest first puts it last.
        self.assertEqual(self.customers_list(sort="portal_date_desc")[-1], "Dinesh")
        self.assertEqual(self.overview(sort="portal_date_desc")[-1], "Dinesh")

    def test_bad_date_is_400(self):
        with self.assertRaises(HTTPException) as ctx:
            self.customers_list(date_from="01-01-2026")
        self.assertEqual(ctx.exception.status_code, 400)
        with self.assertRaises(HTTPException):
            self.overview(date_to="2026-13-01")

    def test_finishing_the_work_keeps_a_customer_new(self):
        cid = str(self.raw.customers.find_one({"CONSUMER_NAME": "Amit"})["_id"])
        self.raw.customers.update_one({"CONSUMER_NAME": "Amit"},
                                      {"$set": {"installation_steps": steps(WORK_STEP_KEYS[:-1])}})
        last = WORK_STEP_KEYS[-1]
        run(installations.update_installation_step(cid, last, InstallationStepUpdate(status="done"), user=None))
        self.assertEqual(self.raw.customers.find_one({"CONSUMER_NAME": "Amit"})["customer_category"], "new")
        self.assertIn("Amit", self.overview(category="new"))
        # Un-ticking doesn't touch an old customer's type either.
        bid = str(self.raw.customers.find_one({"CONSUMER_NAME": "Bharat"})["_id"])
        run(installations.update_installation_step(bid, last, InstallationStepUpdate(status="pending"), user=None))
        self.assertEqual(self.raw.customers.find_one({"CONSUMER_NAME": "Bharat"})["customer_category"], "old")


if __name__ == "__main__":
    unittest.main()
