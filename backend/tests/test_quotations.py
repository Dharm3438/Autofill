"""
Quotations page: every role makes and keeps its own quotations; an admin
also sees everyone's, view only.
Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_quotations.py" -v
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
from pydantic import ValidationError  # noqa: E402

from app.core import database  # noqa: E402
from app.core.permissions import P, has_perm  # noqa: E402
from app.models.quotation import (  # noqa: E402
    DEFAULT_PANEL_TYPE, FIXED_HEADER, QuotationIn, default_cable, quotation_doc, quotation_out,
)
from app.routers import quotations  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


def body(**over):
    data = {
        "company_mobile": "9975701977",
        "customer_name": "  Ramesh   Patil ", "address": "Hirapur Road, Chalisgaon",
        "mobile": "+91 98765 43210", "date": "2026-11-30", "system_kw": 3,
        "inverter_make": "Tata", "inverter_kw": 3, "inverter_warranty": "10 YEAR",
        "panel_company": "Tata", "panel_watt": 575, "no_of_panels": 6,
        "panel_type": "Mono Bifacial Topcon DCR", "panel_warranty": "30 YEAR",
        "monthly_units": 360, "total_pay": 205_000, "subsidy": 78_000,
    }
    data.update(over)
    return QuotationIn(**data)


class ModelTest(unittest.TestCase):
    def test_tidies_values(self):
        q = body()
        self.assertEqual(q.customer_name, "Ramesh Patil")
        self.assertEqual(q.mobile, "9876543210")

    def test_blank_optional_fields_are_none(self):
        self.assertIsNone(body(address="  ").address)

    def test_only_the_header_mobile_can_change(self):
        doc = quotation_doc(body(company_mobile="98220 12345", company_name="Someone Else",
                                 company_address="Elsewhere", company_gstin="X"))
        self.assertEqual(doc["company_mobile"], "9822012345")
        self.assertEqual({k: doc[k] for k in FIXED_HEADER}, FIXED_HEADER)
        self.assertEqual(FIXED_HEADER["company_name"], "Rajlaxmi Agency")

    def test_panel_type_defaults_and_is_a_fixed_list(self):
        self.assertEqual(body(panel_type="").panel_type, DEFAULT_PANEL_TYPE)
        self.assertEqual(body(panel_type="Mono Bifacial Non DCR").panel_type, "Mono Bifacial Non DCR")
        with self.assertRaises(ValidationError):
            body(panel_type="Mono PERC")

    def test_system_size_up_to_100_with_two_decimals(self):
        for ok in (4.7, 5.75, 100, "99.99"):
            self.assertEqual(body(system_kw=ok).system_kw, float(ok))
        for bad in (0, 100.01, 101, 4.705, "abc"):
            with self.assertRaises(ValidationError, msg=bad):
                body(system_kw=bad)

    def test_whole_numbers_only(self):
        self.assertEqual(body(monthly_units="360", total_pay="205000", subsidy="78000").total_pay, 205_000)
        for over in ({"monthly_units": "36a"}, {"monthly_units": 360.5}, {"total_pay": "2e5"},
                     {"subsidy": "-1"}, {"no_of_panels": 100}, {"no_of_panels": 6.5}):
            with self.assertRaises(ValidationError, msg=over):
                body(**over)

    def test_rejects_bad_values(self):
        for over in ({"mobile": "12345"}, {"mobile": ""}, {"mobile": None}, {"date": "30-11-2026"},
                     {"total_pay": 0}, {"subsidy": 300_000}, {"no_of_panels": 0},
                     {"customer_name": " "}, {"monthly_units": None}, {"company_mobile": "99757"},
                     {"company_mobile": ""}):
            with self.assertRaises(ValidationError, msg=over):
                body(**over)

    def test_type_and_phase_default_and_are_fixed_lists(self):
        q = body()
        self.assertEqual((q.installation_type, q.phase), ("Residential", "Single Phase"))
        q = body(installation_type="Commercial", phase="Three Phase")
        self.assertEqual((q.installation_type, q.phase), ("Commercial", "Three Phase"))
        for over in ({"installation_type": "Industrial"}, {"phase": "3"}):
            with self.assertRaises(ValidationError, msg=over):
                body(**over)

    def test_wire_size_follows_the_system_size_unless_picked(self):
        for kw, size in ((3, "2.5 sq mm"), (3.99, "2.5 sq mm"), (4, "4 sq mm"), (6.5, "4 sq mm"),
                         (6.51, "6 sq mm"), (10, "6 sq mm"), (12, "4 core 10 sq mm aluminium")):
            self.assertEqual(default_cable(kw), size, kw)
            self.assertEqual(body(system_kw=kw).cable_size, size, kw)
        self.assertEqual(body(system_kw=8, cable_size="4 core 10 sq mm aluminium").cable_size,
                         "4 core 10 sq mm aluminium")
        with self.assertRaises(ValidationError):
            body(cable_size="16 sq mm")

    def test_old_quotation_gets_the_default_header(self):
        from bson import ObjectId
        out = quotation_out({"_id": ObjectId(), "customer_name": "A", "created_by": "u1"}, "u1")
        self.assertEqual(out["company_mobile"], "9975701977")
        self.assertTrue(out["mine"])
        moved = quotation_out({"_id": ObjectId(), "company_address": "Ch.Shivaji Nagar, Hirapur Road"}, "u1")
        self.assertEqual(moved["company_address"], "Ganesh Cross Road, Near Naik Photo Studio, Chalisgaon-424101")
        old = quotation_out({"_id": ObjectId(), "system_kw": 5}, "u1")
        self.assertEqual((old["installation_type"], old["phase"], old["cable_size"]),
                         ("Residential", "Single Phase", "4 sq mm"))
        kept = quotation_out({"_id": ObjectId(), "company_gstin": None}, "u2")
        self.assertIsNone(kept["company_gstin"])  # left blank on purpose stays blank


class AccessTest(unittest.TestCase):
    def test_every_role_makes_quotations(self):
        for role in ("admin", "data_entry", "installation", "documents", "dealer"):
            self.assertTrue(has_perm(make_user(role), P.QUOTATIONS_MANAGE), role)
        self.assertFalse(has_perm(make_user(), P.QUOTATIONS_MANAGE))  # pending

    def test_only_admin_sees_everyones(self):
        self.assertTrue(has_perm(make_user("admin"), P.QUOTATIONS_ALL))
        for role in ("data_entry", "installation", "documents", "dealer"):
            self.assertFalse(has_perm(make_user(role), P.QUOTATIONS_ALL), role)


class _Cursor:
    def __init__(self, cur):
        self.cur = cur

    def sort(self, *a):
        self.cur = self.cur.sort(*a)
        return self

    def limit(self, n):
        self.cur = self.cur.limit(n)
        return self

    def skip(self, n):
        self.cur = self.cur.skip(n)
        return self

    async def to_list(self, length=None):
        docs = list(self.cur)
        return docs if length is None else docs[:length]

    def __aiter__(self):
        self.it = iter(self.cur)
        return self

    async def __anext__(self):
        try:
            return next(self.it)
        except StopIteration:
            raise StopAsyncIteration


class _Coll:
    def __init__(self, c):
        self.c = c

    def find(self, q, projection=None):
        return _Cursor(self.c.find(q, projection))

    async def find_one(self, q, projection=None):
        return self.c.find_one(q, projection)

    async def count_documents(self, q):
        return self.c.count_documents(q)

    async def insert_one(self, d):
        return self.c.insert_one(d)

    async def update_one(self, q, u):
        return self.c.update_one(q, u)

    async def delete_one(self, q):
        return self.c.delete_one(q)

    def aggregate(self, pipeline):
        return _Cursor(self.c.aggregate(pipeline))


@unittest.skipIf(mongomock is None, "pip install mongomock")
class RouterTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {"quotations": _Coll(self.raw.quotations)})()
        self.admin = make_user("admin")

    def test_create_list_update_delete(self):
        made = run(quotations.create_quotation(body(), self.admin))["data"]
        self.assertEqual(made["price_after_subsidy"], 127_000)
        self.assertEqual(made["created_by"], str(self.admin["_id"]))

        run(quotations.create_quotation(body(customer_name="Sunil More", mobile="9000000001"), self.admin))
        self.assertEqual(len(run(quotations.list_quotations("", "", self.admin))["data"]), 2)
        found = run(quotations.list_quotations("ramesh", "", self.admin))["data"]
        self.assertEqual([r["customer_name"] for r in found], ["Ramesh Patil"])
        self.assertEqual(len(run(quotations.list_quotations("90000", "", self.admin))["data"]), 1)
        # Regex characters are searched as text.
        self.assertEqual(run(quotations.list_quotations(".*", "", self.admin))["data"], [])

        changed = run(quotations.update_quotation(made["id"], body(total_pay=210_000), self.admin))["data"]
        self.assertEqual(changed["price_after_subsidy"], 132_000)
        self.assertEqual(changed["created_by"], str(self.admin["_id"]))

        run(quotations.delete_quotation(made["id"], self.admin))
        self.assertEqual(len(run(quotations.list_quotations("", "", self.admin))["data"]), 1)

    def test_list_is_paged_newest_first(self):
        for i in range(12):
            run(quotations.create_quotation(body(customer_name=f"Lead {i:02d}", mobile=f"90000000{i:02d}"), self.admin))
        first = run(quotations.list_quotations("", "", self.admin))
        self.assertEqual(first["total"], 12)
        self.assertEqual(len(first["data"]), quotations.PAGE_SIZE)
        second = run(quotations.list_quotations("", "", self.admin, page=2, limit=10))
        self.assertEqual([r["customer_name"] for r in second["data"]], ["Lead 01", "Lead 00"])
        self.assertEqual(second["page"], 2)
        # A search counts only its matches.
        found = run(quotations.list_quotations("Lead 05", "", self.admin))
        self.assertEqual(found["total"], 1)

    def test_search_lists_exact_matches_first(self):
        for i, name in enumerate(["Sunil Chaudhary", "Anil Chowdhary", "Vimal Chaudhari", "Ganesh Patil"]):
            run(quotations.create_quotation(body(customer_name=name, mobile=f"900000001{i}"), self.admin))
        found = run(quotations.list_quotations("Chaudhary", "", self.admin))
        self.assertEqual(found["total"], 3)
        # Newest first within each part: the exact match, then the similar spellings.
        self.assertEqual([(r["customer_name"], bool(r.get("similar"))) for r in found["data"]],
                         [("Sunil Chaudhary", False), ("Vimal Chaudhari", True), ("Anil Chowdhary", True)])
        page2 = run(quotations.list_quotations("Chaudhary", "", self.admin, page=2, limit=2))
        self.assertEqual([r["customer_name"] for r in page2["data"]], ["Anil Chowdhary"])

    def test_unknown_id_is_404(self):
        for call in (lambda: quotations.update_quotation("bad", body(), self.admin),
                     lambda: quotations.delete_quotation("64b000000000000000000000", self.admin)):
            with self.assertRaises(HTTPException) as e:
                run(call())
            self.assertEqual(e.exception.status_code, 404)

    def test_each_user_sees_and_changes_only_their_own(self):
        dealer, clerk = make_user("dealer"), make_user("data_entry")
        dealer["name"], clerk["name"] = "Dealer D", "Clerk C"
        d = run(quotations.create_quotation(body(customer_name="Dealer Lead"), dealer))["data"]
        c = run(quotations.create_quotation(body(customer_name="Clerk Lead"), clerk))["data"]
        self.assertEqual(d["created_by_name"], "Dealer D")
        self.assertTrue(d["mine"])

        names = lambda rows: [r["customer_name"] for r in rows]  # noqa: E731
        self.assertEqual(names(run(quotations.list_quotations("", "", dealer))["data"]), ["Dealer Lead"])
        # created_by is ignored for someone who may only see their own.
        self.assertEqual(names(run(quotations.list_quotations("", str(clerk["_id"]), dealer))["data"]), ["Dealer Lead"])

        for call in (lambda: quotations.update_quotation(c["id"], body(), dealer),
                     lambda: quotations.delete_quotation(c["id"], dealer)):
            with self.assertRaises(HTTPException) as e:
                run(call())
            self.assertEqual(e.exception.status_code, 404)  # not even told it exists

        changed = run(quotations.update_quotation(d["id"], body(customer_name="Dealer Lead 2"), dealer))["data"]
        self.assertEqual(changed["customer_name"], "Dealer Lead 2")
        self.assertEqual(changed["created_by"], str(dealer["_id"]))

    def test_admin_sees_all_view_only_and_filters_by_maker(self):
        dealer = make_user("dealer")
        dealer["name"] = "Dealer D"
        d = run(quotations.create_quotation(body(customer_name="Dealer Lead"), dealer))["data"]
        a = run(quotations.create_quotation(body(customer_name="Admin Lead"), self.admin))["data"]

        rows = run(quotations.list_quotations("", "", self.admin))["data"]
        self.assertEqual({r["customer_name"]: r["mine"] for r in rows}, {"Dealer Lead": False, "Admin Lead": True})
        only = run(quotations.list_quotations("", str(dealer["_id"]), self.admin))["data"]
        self.assertEqual([r["customer_name"] for r in only], ["Dealer Lead"])

        makers = run(quotations.list_makers(_=self.admin))["data"]
        self.assertEqual({m["name"]: m["count"] for m in makers}, {"Dealer D": 1, "u": 1})

        for call in (lambda: quotations.update_quotation(d["id"], body(), self.admin),
                     lambda: quotations.delete_quotation(d["id"], self.admin)):
            with self.assertRaises(HTTPException) as e:
                run(call())
            self.assertEqual(e.exception.status_code, 403)
        # The admin's own stay editable.
        run(quotations.delete_quotation(a["id"], self.admin))


if __name__ == "__main__":
    unittest.main()
