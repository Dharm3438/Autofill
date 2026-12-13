"""
Customer Details sheet: data entry staff print the customers they added, and
only those; document staff and admins print anyone. Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_details_sheet_access.py" -v
"""
import inspect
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
from app.routers import customers  # noqa: E402
from test_new_customer_focus import _Coll  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


@unittest.skipIf(mongomock is None, "pip install mongomock")
class DetailsSheetAccessTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {"customers": _Coll(self.raw.customers)})()
        self.clerk = make_user("data_entry")
        self.other_clerk = make_user("data_entry")
        self.mine = str(self.raw.customers.insert_one(
            {"CONSUMER_NAME": "Amit Patil", "created_by": str(self.clerk["_id"])}).inserted_id)
        self.theirs = str(self.raw.customers.insert_one(
            {"CONSUMER_NAME": "Bharat Shinde", "created_by": str(self.other_clerk["_id"])}).inserted_id)

    def sheet(self, cid, user):
        return run(customers.customer_details_sheet(cid, user=user))

    def allowed(self, user):
        """Run the route's permission check the way FastAPI would."""
        dep = inspect.signature(customers.customer_details_sheet).parameters["user"].default.dependency
        try:
            run(dep(user=user))
            return True
        except HTTPException as e:
            self.assertEqual(e.status_code, 403)
            return False

    def test_data_entry_prints_own_customer(self):
        res = self.sheet(self.mine, self.clerk)
        self.assertEqual(res.media_type, "application/pdf")
        self.assertTrue(res.body.startswith(b"%PDF"))
        self.assertIn("Customer_Details_Amit_Patil.pdf", res.headers["content-disposition"])

    def test_data_entry_cannot_print_someone_elses(self):
        with self.assertRaises(HTTPException) as ctx:
            self.sheet(self.theirs, self.clerk)
        self.assertEqual(ctx.exception.status_code, 404)

    def test_documents_and_admin_print_everyone(self):
        for role in ("documents", "admin"):
            user = make_user(role)
            self.assertTrue(self.allowed(user), role)
            self.assertTrue(self.sheet(self.theirs, user).body.startswith(b"%PDF"), role)

    def test_who_may_print(self):
        self.assertTrue(self.allowed(self.clerk))
        # A dealer may print their own customers' sheet (scoped like data entry).
        self.assertTrue(self.allowed(make_user("dealer")))
        for roles in (("installation",), ()):
            self.assertFalse(self.allowed(make_user(*roles)), roles or "pending")


if __name__ == "__main__":
    unittest.main()
