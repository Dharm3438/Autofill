"""
Quotations page: admin-only history of price quotations.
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
from app.models.quotation import QuotationIn  # noqa: E402
from app.routers import quotations  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


def body(**over):
    data = {
        "customer_name": "  Ramesh   Patil ", "address": "Hirapur Road, Chalisgaon",
        "mobile": "+91 98765 43210", "date": "2026-11-30", "system_kw": 3,
        "inverter_make": "Tata", "inverter_kw": 3, "inverter_warranty": "10 YEAR",
        "panel_company": "Tata", "panel_watt": 575, "no_of_panels": 6,
        "panel_type": "Mono Bifacial TOPCON", "panel_warranty": "30 YEAR",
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
        q = body(address="  ", mobile="", panel_type="")
        self.assertIsNone(q.address)
        self.assertIsNone(q.mobile)
        self.assertIsNone(q.panel_type)

    def test_rejects_bad_values(self):
        for over in ({"mobile": "12345"}, {"date": "30-11-2026"}, {"total_pay": 0},
                     {"subsidy": 300_000}, {"no_of_panels": 0}, {"customer_name": " "},
                     {"monthly_units": None}):
            with self.assertRaises(ValidationError, msg=over):
                body(**over)


class AccessTest(unittest.TestCase):
    def test_admin_only(self):
        self.assertTrue(has_perm(make_user("admin"), P.QUOTATIONS_MANAGE))
        for role in ("data_entry", "installation", "documents"):
            self.assertFalse(has_perm(make_user(role), P.QUOTATIONS_MANAGE), role)


class _Cursor:
    def __init__(self, cur):
        self.cur = cur

    def sort(self, *a):
        self.cur = self.cur.sort(*a)
        return self

    def limit(self, n):
        self.cur = self.cur.limit(n)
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
    def __init__(self, c):
        self.c = c

    def find(self, q):
        return _Cursor(self.c.find(q))

    async def find_one(self, q):
        return self.c.find_one(q)

    async def insert_one(self, d):
        return self.c.insert_one(d)

    async def update_one(self, q, u):
        return self.c.update_one(q, u)

    async def delete_one(self, q):
        return self.c.delete_one(q)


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
        self.assertEqual(len(run(quotations.list_quotations("", self.admin))["data"]), 2)
        found = run(quotations.list_quotations("ramesh", self.admin))["data"]
        self.assertEqual([r["customer_name"] for r in found], ["Ramesh Patil"])
        self.assertEqual(len(run(quotations.list_quotations("90000", self.admin))["data"]), 1)
        # Regex characters are searched as text.
        self.assertEqual(run(quotations.list_quotations(".*", self.admin))["data"], [])

        changed = run(quotations.update_quotation(made["id"], body(total_pay=210_000), self.admin))["data"]
        self.assertEqual(changed["price_after_subsidy"], 132_000)
        self.assertEqual(changed["created_by"], str(self.admin["_id"]))

        run(quotations.delete_quotation(made["id"], self.admin))
        self.assertEqual(len(run(quotations.list_quotations("", self.admin))["data"]), 1)

    def test_unknown_id_is_404(self):
        for call in (lambda: quotations.update_quotation("bad", body(), self.admin),
                     lambda: quotations.delete_quotation("64b000000000000000000000", self.admin)):
            with self.assertRaises(HTTPException) as e:
                run(call())
            self.assertEqual(e.exception.status_code, 404)


if __name__ == "__main__":
    unittest.main()
