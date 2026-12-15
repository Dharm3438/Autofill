"""
Fuzzy search: a misspelt name still finds the customer. Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_fuzzy_search.py" -v

The browser copy (frontend/src/utils/search.js) is checked against the same
cases by `node frontend/scripts/check-search.mjs`.
"""
import json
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
from app.services.fuzzy_search import (  # noqa: E402
    allowed_edits, can_be_fuzzy, edit_distance, fuzzy_matches, normalize, page_exact_first, search_filter,
    search_plan, similar_ids, similar_last,
)
from test_new_customer_focus import _Coll, steps  # noqa: E402
from test_permissions import make_user, run  # noqa: E402

CASES = json.load(open(os.path.join(os.path.dirname(__file__), "fuzzy_search_cases.json"), encoding="utf-8"))


class MatcherTest(unittest.TestCase):
    def test_shared_normalize_cases(self):
        for text, want in CASES["normalize"]:
            self.assertEqual(normalize(text), want, text)

    def test_shared_match_cases(self):
        for word, name, want in CASES["matches"]:
            self.assertEqual(fuzzy_matches(word, name), want, f"{word!r} vs {name!r}")

    def test_allowed_edits(self):
        self.assertEqual([allowed_edits(n) for n in (1, 3, 4, 6, 7, 12)], [0, 0, 1, 1, 2, 2])

    def test_edit_distance(self):
        self.assertEqual(edit_distance("chavan", "chavhan", 2), 1)
        self.assertEqual(edit_distance("ravidnra", "ravindra", 2), 1)   # a swap is one
        self.assertEqual(edit_distance("abc", "xyzabc", 1), 2)          # stops early: limit + 1

    def test_numbers_are_never_fuzzy(self):
        for word in ("9876543210", "NP-MHSED26-1", "A1", "ab"):
            self.assertFalse(can_be_fuzzy(word), word)
        for word in ("Chavhan", "ram", "Sk", "Md"):
            self.assertTrue(can_be_fuzzy(word), word)


@unittest.skipIf(mongomock is None, "pip install mongomock")
class SearchFilterTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.coll = _Coll(self.raw.customers)
        database.db = type("DB", (), {"customers": self.coll,
                                      "catalog_items": _Coll(self.raw.catalog_items)})()
        for name, phone, by, city, district, office in [
            ("Ravindra Govind Chavan", "9000000001", "u1", "Chalisgaon", "Jalgaon", "Chalisgaon S/DN"),
            ("Sunil Patil", "9000000002", "u1", "Pachora", "Jalgaon", "Chalisgaon S/DN"),
            ("Ramesh Patel", "9000000003", "u2", "Kannad", "Chhatrapati Sambhajinagar", "Kannad S/DN"),
            ("Ganesh Shinde", "9000000004", "u2", None, None, None),
            ("Vimalbai Chaudhari", "9000000005", "u2", "Kannad", None, None),
            ("Anil Chowdhary", "9000000006", "u1", "Pachora", None, None),
            ("Sunil Chaudhary", "9000000007", "u1", "Pachora", None, None),
        ]:
            self.raw.customers.insert_one({
                "CONSUMER_NAME": name, "CONSUMER_PHONE": phone, "created_by": by,
                "INSTALLATION_CITY": city, "INSTALLATION_DISTRICT": district,
                "DISCOM_REGISTERED_OFFICE": office,
                "customer_category": "new", "installation_steps": steps([]),
                "INVERTER_MAKE": "Growatt", "INVERTER_CAPACITY": 3.0,
            })

    def names(self, text, scope=None):
        q = run(search_filter(self.coll, text, scope=scope))
        return sorted(d["CONSUMER_NAME"] for d in self.raw.customers.find(q))

    def test_misspelt_name_finds_customer(self):
        self.assertEqual(self.names("Chavhan"), ["Ravindra Govind Chavan"])
        self.assertEqual(self.names("Ravindr Chavhaan"), ["Ravindra Govind Chavan"])
        self.assertEqual(self.names("sinde"), ["Ganesh Shinde"])

    def test_similar_spellings_always_included(self):
        # Someone is spelt "Chaudhary" exactly, yet the other spellings still show.
        self.assertEqual(self.names("Chaudhary"), ["Anil Chowdhary", "Sunil Chaudhary", "Vimalbai Chaudhari"])
        self.assertEqual(self.names("Vimbai"), ["Vimalbai Chaudhari"])
        self.assertEqual(self.names("Sunil Paatil"), ["Sunil Patil"])
        # Patil is exact for Sunil Patil, a similar spelling for Ramesh Patel.
        self.assertEqual(self.names("Patil"), ["Ramesh Patel", "Sunil Patil"])

    def test_plan_tells_exact_from_similar(self):
        plan = run(search_plan(self.coll, "Chaudhary"))
        exact = sorted(d["CONSUMER_NAME"] for d in self.raw.customers.find(plan.exact))
        self.assertEqual(exact, ["Sunil Chaudhary"])
        # Nothing similar beyond the exact ones: no split needed.
        self.assertIsNone(run(search_plan(self.coll, "9000000002")).exact)

    def test_numbers_stay_exact(self):
        self.assertEqual(self.names("9000000002"), ["Sunil Patil"])
        self.assertEqual(self.names("9000000009"), [])

    def test_blank_and_nothing_close(self):
        self.assertEqual(run(search_filter(self.coll, "  ")), {})
        self.assertEqual(self.names("Kulkarni"), [])
        self.assertEqual(self.names("Pawan"), [])      # first letter must agree (not Patil / Patel)

    def test_place_finds_city_district_and_discom_office(self):
        # City Chalisgaon, plus Pachora whose DISCOM office is Chalisgaon.
        self.assertEqual(self.names("Chalisgaon"), ["Ravindra Govind Chavan", "Sunil Patil"])
        self.assertEqual(self.names("jalgaon"), ["Ravindra Govind Chavan", "Sunil Patil"])
        self.assertEqual(self.names("Sambhajinagar"), ["Ramesh Patel"])
        # A name and a place together narrow it down.
        self.assertEqual(self.names("Patil Chalisgaon"), ["Sunil Patil"])

    def test_misspelt_place(self):
        self.assertEqual(self.names("Chalisgav"), ["Ravindra Govind Chavan", "Sunil Patil"])
        self.assertEqual(self.names("Kanad"), ["Ramesh Patel", "Vimalbai Chaudhari"])

    def test_scope_limits_what_is_read(self):
        # Someone who sees only u2's customers: "Patil" finds Patel by spelling,
        # and never u1's Sunil Patil.
        scope = {"created_by": "u2"}
        q = run(search_filter(self.coll, "Patil", scope=scope))
        found = sorted(d["CONSUMER_NAME"] for d in self.raw.customers.find({"$and": [q, scope]}))
        self.assertEqual(found, ["Ramesh Patel"])

    def test_helpers_put_exact_matches_first(self):
        plan = run(search_plan(self.coll, "Chaudhary"))
        docs = run(page_exact_first(self.coll, plan.filter, plan, [("CONSUMER_NAME", 1)], 0, 10))
        self.assertEqual([(d["CONSUMER_NAME"], d["_similar"]) for d in docs],
                         [("Sunil Chaudhary", False), ("Anil Chowdhary", True), ("Vimalbai Chaudhari", True)])
        ids = run(similar_ids(self.coll, plan.filter, plan))
        rows = [{"id": str(d["_id"]), "name": d["CONSUMER_NAME"]}
                for d in self.raw.customers.find(plan.filter).sort("CONSUMER_NAME", 1)]
        self.assertEqual([(r["name"], bool(r.get("similar"))) for r in similar_last(rows, ids)],
                         [("Sunil Chaudhary", False), ("Anil Chowdhary", True), ("Vimalbai Chaudhari", True)])
        self.assertEqual(run(similar_ids(self.coll, {}, run(search_plan(self.coll, "")))), set())

    def test_customer_list_uses_it(self):
        from app.routers import customers
        res = run(customers.list_customers(search="chavhan", page=1, limit=10, sort="name", category="",
                                           date_from="", date_to="", user=make_user("admin")))
        self.assertEqual([c["CONSUMER_NAME"] for c in res["data"]], ["Ravindra Govind Chavan"])

    def test_customer_list_puts_exact_matches_first(self):
        from app.routers import customers
        args = dict(search="Chaudhary", limit=10, sort="name", category="", date_from="", date_to="",
                    user=make_user("admin"))
        res = run(customers.list_customers(page=1, **args))
        rows = [(c["CONSUMER_NAME"], bool(c.get("similar"))) for c in res["data"]]
        self.assertEqual(rows, [("Sunil Chaudhary", False), ("Anil Chowdhary", True),
                                ("Vimalbai Chaudhari", True)])
        self.assertEqual(res["total"], 3)
        # Paging carries on across the two parts.
        page2 = run(customers.list_customers(page=2, **{**args, "limit": 2}))
        self.assertEqual([c["CONSUMER_NAME"] for c in page2["data"]], ["Vimalbai Chaudhari"])

    def test_installations_overview_uses_it(self):
        from app.routers import installations
        params = dict(search="Ganesh Sindhe", status="", pending_step="", done_step="", payment="", dealer="",
                      category="", date_from="", date_to="", missing="", flag="", sort="progress", page=1, limit=20,
                      fetch_all=False)
        rows = run(installations.installations_overview(**params, user=make_user("admin")))["data"]
        self.assertEqual([r["CONSUMER_NAME"] for r in rows], ["Ganesh Shinde"])
        rows = run(installations.installations_overview(**{**params, "search": "Chaudhary"},
                                                         user=make_user("admin")))["data"]
        self.assertEqual([(r["CONSUMER_NAME"], bool(r.get("similar"))) for r in rows],
                         [("Sunil Chaudhary", False), ("Anil Chowdhary", True), ("Vimalbai Chaudhari", True)])


if __name__ == "__main__":
    unittest.main()
