"""
Read only what a page uses (Atlas sends less, the server holds less). Run from
backend/:

    pip install mongomock
    python -m unittest discover -s tests -v

The customer list leaves out the big imported data (portal, loan, history)
and the steps / payments the Customers page doesn't show; the Installations
detail and write endpoints read only the fields they need. Skipped if
mongomock isn't installed.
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

from unittest import mock  # noqa: E402

from app.core import database  # noqa: E402
from app.models.installation import InstallationStepUpdate, PaymentUpdate  # noqa: E402
from app.routers import customers, installations  # noqa: E402
from app.services import activity  # noqa: E402

from test_permissions import make_user, run  # noqa: E402


class _Cursor:
    def __init__(self, cursor):
        self._c = cursor

    def sort(self, spec):
        self._c = self._c.sort(spec)
        return self

    def skip(self, n):
        self._c = self._c.skip(n)
        return self

    def limit(self, n):
        self._c = self._c.limit(n)
        return self

    def collation(self, _):
        return self

    def __aiter__(self):
        self._it = iter(self._c)
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration


class _Collection:
    """Enough of motor's collection API, recording each projection asked for."""

    def __init__(self, coll):
        self._coll = coll
        self.projections = []

    def find(self, flt=None, projection=None):
        self.projections.append(projection)
        return _Cursor(self._coll.find(flt or {}, projection))

    async def find_one(self, flt, projection=None):
        self.projections.append(projection)
        return self._coll.find_one(flt, projection)

    async def count_documents(self, flt):
        return self._coll.count_documents(flt)

    async def update_one(self, flt, update):
        return self._coll.update_one(flt, update)


class _DB:
    def __init__(self, db):
        self.customers = _Collection(db.customers)
        self.catalog_items = _Collection(db.catalog_items)   # the Workers list
        self.counters = db.counters  # receipts numbering (sync is fine: patched below)


BIG = {"portal": {"panel_serials": ["S"] * 50}, "loan": {"bank": "SBI"}, "import_history": [{"x": 1}]}


@unittest.skipIf(mongomock is None, "mongomock not installed")
class ProjectionTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.db = _DB(self.raw)
        database.db = self.db
        self.cid = self.raw.customers.insert_one({
            "CONSUMER_NAME": "Ramesh", "CONSUMER_PHONE": "9876543210", "SYSTEM_COST": 100000,
            "DEALER_NAME": "Sai Solar",
            "customer_category": "new", "created_at": "2026-11-01T00:00:00+00:00",
            "installation_steps": [{"key": "structure", "status": "done", "completed_date": "2026-11-02"}],
            "received_payments": [{"amount": 30000, "date": "2026-11-02", "mode": "cash"}],
            "signing_token": "secret", **BIG,
        }).inserted_id
        self.admin = make_user("admin")
        patcher = mock.patch.object(activity, "record", mock.AsyncMock())
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_customer_list_leaves_out_what_the_page_does_not_use(self):
        res = run(customers.list_customers(search="", page=1, limit=20, sort="newest",
                                           category="", date_from="", date_to="", user=self.admin))
        row = res["data"][0]
        self.assertEqual(row["CONSUMER_NAME"], "Ramesh")
        self.assertEqual(row["SYSTEM_COST"], 100000)
        for f in ("portal", "loan", "import_history", "signing_token", "installation_steps", "received_payments"):
            self.assertNotIn(f, row)
        # Left out by the query itself, not just trimmed before sending.
        self.assertEqual(self.db.customers.projections[-1].get("portal"), 0)

    def test_customer_detail_still_has_everything_the_form_and_role_allow(self):
        res = run(customers.get_customer(str(self.cid), user=self.admin))
        self.assertIn("installation_steps", res["data"])
        self.assertNotIn("portal", res["data"])

    def test_installation_detail_reads_only_its_fields(self):
        res = run(installations.get_installation(str(self.cid), user=self.admin))["data"]
        self.assertEqual(res["received_payment"], 30000)
        self.assertEqual(res["done_count"], 1)
        self.assertEqual(res["receipt_customer"]["CONSUMER_PHONE"], "9876543210")
        self.assertEqual(res["DEALER_NAME"], "Sai Solar")  # the Payment card shows it
        self.assertIsNone(res["BANK_LOAN"])  # no loan: the card offers Set
        self.assertIn("BANK_LOAN", self.db.customers.projections[-1])
        projection = self.db.customers.projections[-1]
        self.assertNotIn("portal", projection)
        self.assertIn("installation_steps", projection)

    def test_step_and_payment_saves_read_only_what_they_use(self):
        run(installations.update_installation_step(
            str(self.cid), "painting", InstallationStepUpdate(status="done"), user=self.admin))
        read = set(self.db.customers.projections[-1]) - {"_id"}
        site_read = {f for f in read if f.startswith("site.")}   # which steps can't be un-ticked
        self.assertEqual(read - site_read, {"CONSUMER_NAME", "installation_steps", "today_assign"})
        self.assertTrue(all(f.endswith((".sent_at", ".worker")) for f in site_read))
        stored = self.raw.customers.find_one({"_id": self.cid})
        self.assertEqual({s["key"] for s in stored["installation_steps"] if s["status"] == "done"},
                         {"structure", "painting"})

        async def numbered(_db, _stored, entries):
            return entries
        with mock.patch.object(installations, "number_receipts", numbered):
            res = run(installations.update_installation_payment(
                str(self.cid),
                PaymentUpdate(received_payments=[{"amount": 50000, "date": "2026-11-03", "mode": "cash"}]),
                user=self.admin))
        self.assertEqual(res["data"]["received_payment"], 50000)
        self.assertEqual(res["data"]["total_payment"], 100000)
        self.assertNotIn("portal", self.db.customers.projections[-1])


if __name__ == "__main__":
    unittest.main()
