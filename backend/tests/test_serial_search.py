"""
Search by inverter / panel serial number (services/serial_search.py). Run from backend/:

    pip install mongomock
    python -m unittest discover -s tests -v
"""
import os
import re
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
from app.routers import customers, installations  # noqa: E402
from app.services.serial_search import matched_serials, serial_pattern  # noqa: E402

from test_new_customer_focus import _Coll, steps  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


class PatternTest(unittest.TestCase):
    def found(self, typed, stored):
        p = serial_pattern(typed)
        return bool(p and re.search(p, stored, re.I))

    def test_o_and_zero_i_and_one_are_the_same(self):
        self.assertTrue(self.found("DEMO13626CV0450", "DEMO13626CVO450"))
        self.assertTrue(self.found("dem0i3626cvo45o", "DEMO13626CVO450"))

    def test_part_and_separators(self):
        self.assertTrue(self.found("CVO450", "DEMO13626CVO450"))
        self.assertTrue(self.found("1111222233330P", "1111-222233330P"))
        self.assertTrue(self.found("DEMO13626 CVO-450,", "DEMO13626CVO450"))

    def test_near_miss_is_another_unit(self):
        self.assertFalse(self.found("DEMO13626CQO812", "DEMO13626CQO816"))

    def test_what_is_not_a_serial(self):
        for text in ("", "Chaudhary", "CV36", "12345", "a" * 50 + "1", "(.*)1234"):
            self.assertIsNone(serial_pattern(text), text)

    def test_match_says_which_serial_and_where_from(self):
        c = {"INVERTER_SR_NO": "AB12345, AB12399", "dcr": {"serials": ["PNL0001"]},
             "site_panel_serials": ["PNL0001", "PNL0002"], "portal": None}
        self.assertEqual(matched_serials(c, ["AB12399"]), [{"kind": "inverter", "serial": "AB12399"}])
        self.assertEqual(matched_serials(c, ["pnlooo"]), [])   # no digit typed
        self.assertEqual(matched_serials(c, ["PNL000"]), [
            {"kind": "panel", "serial": "PNL0001", "source": "DCR"},
            {"kind": "panel", "serial": "PNL0002", "source": "site link"}])


@unittest.skipIf(mongomock is None, "pip install mongomock")
class EndpointTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {"customers": _Coll(self.raw.customers),
                                      "catalog_items": _Coll(self.raw.catalog_items)})()
        for name, extra in (
            ("Demo One", {"INVERTER_SR_NO": "DEMO13626CVO450"}),
            ("Demo Two", {"INVERTER_SR_NO": "DEMO13626CQO812", "dcr": {"serials": ["PNL0000003A9999"]}}),
            ("Demo Old", {"customer_category": "old", "portal": {"panel_serials": ["WS0610001234"]}}),
            ("Demo Three", {"site_panel_serials": ["PNL0000003A9999"]}),
        ):
            self.raw.customers.insert_one({"CONSUMER_NAME": name, "customer_category": "new",
                                           "installation_steps": steps([]), **extra})

    def customers(self, search, role="admin"):
        res = run(customers.list_customers(search=search, page=1, limit=10, sort="name", category="",
                                           date_from="", date_to="", user=make_user(role)))
        self.assertEqual(res["total"], len(res["data"]))
        return res["data"]

    def overview(self, search, role="admin", **more):
        return run(installations.installations_overview(
            search=search, status="", pending_step="", done_step="", payment="", dealer="", category="",
            date_from="", date_to="", missing="", flag="", sort="progress", page=1, limit=20,
            fetch_all=False, user=make_user(role), **more))["data"]

    def test_both_pages_find_the_customer(self):
        for page in (self.customers, self.overview):
            rows = page("DEMO13626CV0450")
            self.assertEqual([r["CONSUMER_NAME"] for r in rows], ["Demo One"])
            self.assertEqual(rows[0]["serial_matches"], [{"kind": "inverter", "serial": "DEMO13626CVO450"}])
            self.assertNotIn("similar", rows[0])
            rows = page("WS0610001234")
            self.assertEqual(rows[0]["serial_matches"],
                             [{"kind": "panel", "serial": "WS0610001234", "source": "portal"}])
            self.assertNotIn("portal", rows[0])

    def test_same_serial_on_two_customers_lists_both(self):
        for page in (self.customers, self.overview):
            self.assertEqual({r["CONSUMER_NAME"] for r in page("PNL0000003A9999")},
                             {"Demo Two", "Demo Three"})

    def test_with_a_name_and_with_spaces(self):
        for page in (self.customers, self.overview):
            self.assertEqual([r["CONSUMER_NAME"] for r in page("Three 3A9999")], ["Demo Three"])
            self.assertEqual([r["CONSUMER_NAME"] for r in page("DEMO13626 CVO 450")], ["Demo One"])

    def test_together_with_the_bank_loan_filter(self):
        self.raw.customers.update_one({"CONSUMER_NAME": "Demo Three"}, {"$set": {"BANK_LOAN": "SBI"}})
        self.assertEqual([r["CONSUMER_NAME"] for r in self.overview("PNL0000003A9999", bank="sbi")],
                         ["Demo Three"])

    def test_name_search_carries_no_serials(self):
        self.assertNotIn("serial_matches", self.customers("One")[0])

    def test_only_document_users(self):
        self.assertEqual(len(self.overview("CVO450", "documents")), 1)
        self.assertEqual(self.overview("CVO450", "installation"), [])
        self.assertEqual(self.customers("CVO450", "data_entry"), [])


if __name__ == "__main__":
    unittest.main()
