"""Dealer accounts: see their own dealer's customers (Customers, Installations,
the Payment card) view only, and add new customers filed under their dealer.

Run from backend/: python -m unittest tests.test_dealer_access (needs mongomock).
"""
import inspect
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.core.permissions import P, customer_scope, is_dealer_scoped, require  # noqa: E402
from app.models.catalog import CatalogItemUpdate  # noqa: E402
from app.models.user import UserAccessUpdate  # noqa: E402
from app.routers import catalog, customers, installations, users  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


class _Cursor:
    def __init__(self, cur):
        self.cur = cur

    def __getattr__(self, name):   # sort / skip / limit / collation
        fn = getattr(self.cur, name)

        def call(*a, **k):
            self.cur = fn(*a, **k)
            return self
        return call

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


class _Async:
    """Motor-like async face over a mongomock collection."""

    def __init__(self, coll):
        self.c = coll

    def find(self, q=None, projection=None, *a, **k):
        return _Cursor(self.c.find(q or {}, projection))

    def aggregate(self, pipeline):
        return _Cursor(self.c.aggregate(pipeline))

    def __getattr__(self, name):
        fn = getattr(self.c, name)

        async def call(*a, **k):
            return fn(*a, **k)
        return call


NAMES = ("customers", "catalog_items", "activity_log", "app_meta", "counters", "users")


@unittest.skipIf(mongomock is None, "pip install mongomock")
class DealerAccessTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.db = type("DB", (), {n: _Async(self.raw[n]) for n in NAMES})()
        database.db = self.db
        self.admin = make_user("admin")
        self.raw.users.insert_one(self.admin)
        self.shree_id = str(self.raw.catalog_items.insert_one(
            {"type": "dealer", "value": "Shree Solar", "key": "shree solar", "active": True}).inserted_id)
        self.raw.catalog_items.insert_one(
            {"type": "dealer", "value": "Other Dealer", "key": "other dealer", "active": True})
        self.dealer = {**make_user("dealer"), "dealer_id": self.shree_id, "dealer_name": "Shree Solar"}
        self.raw.users.insert_one(self.dealer)
        self.mine = self.customer("Amit Patil", "Shree Solar")
        self.mine_lower = self.customer("Old Import", "SHREE SOLAR")   # older text, other case
        self.theirs = self.customer("Bharat Shinde", "Other Dealer")
        self.added = self.customer("Self Added", None, created_by=str(self.dealer["_id"]))

    def customer(self, name, dealer, **extra):
        return str(self.raw.customers.insert_one({
            "CONSUMER_NAME": name, "DEALER_NAME": dealer, "SYSTEM_COST": 200000,
            "received_payments": [{"amount": 50000, "date": "2026-05-01", "mode": "online"}],
            "REGISTERED_DATE": "2026-05-01", "customer_category": "new", **extra,
        }).inserted_id)

    def allowed(self, fn, user):
        dep = inspect.signature(fn).parameters["user"].default.dependency
        try:
            run(dep(user=user))
            return True
        except HTTPException as e:
            self.assertEqual(e.status_code, 403)
            return False

    # ── who sees what ────────────────────────────────────────────────────────
    def test_customers_list_shows_only_their_customers(self):
        res = run(customers.list_customers(
            search="", page=1, limit=50, sort="registered_desc", category="",
            date_from="", date_to="", user=self.dealer))
        names = {c["CONSUMER_NAME"] for c in res["data"]}
        self.assertEqual(names, {"Amit Patil", "Old Import", "Self Added"})

    def test_customer_detail_of_another_dealer_is_404(self):
        self.assertEqual(run(customers.get_customer(self.mine, user=self.dealer))["data"]["CONSUMER_NAME"], "Amit Patil")
        with self.assertRaises(HTTPException) as ctx:
            run(customers.get_customer(self.theirs, user=self.dealer))
        self.assertEqual(ctx.exception.status_code, 404)

    def overview(self, user, **kw):
        args = dict(search="", status="", pending_step="", done_step="", payment="", dealer="",
                    category="", date_from="", date_to="", missing="", flag="", sort="progress",
                    page=1, limit=50, fetch_all=False, summary=True, meta=False, rows=True, user=user)
        args.update(kw)
        return run(installations.installations_overview(**args))

    def test_installations_overview_shows_only_their_customers(self):
        res = self.overview(self.dealer)
        self.assertEqual({r["CONSUMER_NAME"] for r in res["data"]}, {"Amit Patil", "Old Import", "Self Added"})
        self.assertEqual(res["total"], 3)
        # No ₹ on the list (that is payments:list); a dealer filter can't widen it.
        self.assertNotIn("total_received", res["data"][0])
        self.assertEqual(self.overview(self.dealer, dealer="Other Dealer")["total"], 0)
        # Staff still see everyone.
        self.assertEqual(self.overview(make_user("installation"))["total"], 4)

    def test_documents_staff_see_everyone_with_amounts_and_change_nothing(self):
        docs = make_user("documents")
        res = self.overview(docs, fetch_all=True)   # what both prints ask for
        self.assertEqual(res["total"], 4)
        self.assertEqual(res["data"][0]["received_payment"], 50000)
        self.assertIn("subsidy", res["data"][0])
        self.assertEqual(self.overview(docs, sort="money_received")["total"], 4)
        data = run(installations.get_installation(self.theirs, user=docs))["data"]
        self.assertEqual(data["received_payments"][0]["amount"], 50000)
        self.assertNotIn("assign", data)
        self.assertNotIn("invoice", data)
        with self.assertRaises(HTTPException) as ctx:
            self.overview(docs, category="on_hold")
        self.assertEqual(ctx.exception.status_code, 403)
        writes = [r for r in installations.router.routes if r.methods & {"POST", "PUT", "PATCH", "DELETE"}]
        self.assertGreater(len(writes), 5)
        for r in writes:
            param = next(p.default.dependency for p in inspect.signature(r.endpoint).parameters.values()
                         if hasattr(getattr(p.default, "dependency", None), "__required_permissions__"))
            with self.assertRaises(HTTPException, msg=r.path) as ctx:
                run(param(user=docs))
            self.assertEqual(ctx.exception.status_code, 403)

    def test_manage_window_shows_payments_view_only(self):
        data = run(installations.get_installation(self.mine, user=self.dealer))["data"]
        self.assertEqual(data["received_payments"][0]["amount"], 50000)
        self.assertNotIn("assign", data)
        with self.assertRaises(HTTPException) as ctx:
            run(installations.get_installation(self.theirs, user=self.dealer))
        self.assertEqual(ctx.exception.status_code, 404)

    def test_nothing_can_be_changed(self):
        for fn in (customers.update_customer, customers.delete_customer,
                   installations.update_installation_step, installations.update_installation_group,
                   installations.update_installation_payment, installations.update_installation_serials,
                   installations.update_installation_hold):
            self.assertFalse(self.allowed(fn, self.dealer), fn.__name__)
        self.assertTrue(self.allowed(customers.create_customer, self.dealer))

    def test_no_dealer_linked_sees_only_what_they_added(self):
        unlinked = {**make_user("dealer"), "_id": self.dealer["_id"]}
        self.assertEqual(customer_scope(unlinked), {"created_by": str(self.dealer["_id"])})

    def test_staff_roles_on_the_same_account_see_everyone(self):
        both = {**self.dealer, "roles": ["dealer", "installation"]}
        self.assertFalse(is_dealer_scoped(both))
        self.assertEqual(customer_scope(both), {})
        # data entry + dealer: still only the dealer's customers (and own adds).
        self.assertTrue(is_dealer_scoped({**self.dealer, "roles": ["dealer", "data_entry"]}))

    # ── linking and renames ─────────────────────────────────────────────────
    def test_admin_links_a_dealer_and_renames_follow(self):
        user = make_user("dealer")
        self.raw.users.insert_one(user)
        res = run(users.update_user_access(str(user["_id"]), UserAccessUpdate(dealer_id=self.shree_id),
                                           current_user=self.admin))
        self.assertEqual(res["data"]["dealer_name"], "Shree Solar")
        run(catalog.update_catalog_item(self.shree_id, CatalogItemUpdate(value="Shree Solar Pachora"),
                                        user=self.admin))
        self.assertEqual(self.raw.users.find_one({"_id": user["_id"]})["dealer_name"], "Shree Solar Pachora")
        # Unlink.
        res = run(users.update_user_access(str(user["_id"]), UserAccessUpdate(dealer_id=""),
                                           current_user=self.admin))
        self.assertIsNone(res["data"]["dealer_name"])

    def test_linking_needs_a_dealer_item(self):
        user = make_user("dealer")
        self.raw.users.insert_one(user)
        district = str(self.raw.catalog_items.insert_one({"type": "district", "value": "Jalgaon"}).inserted_id)
        with self.assertRaises(HTTPException) as ctx:
            run(users.update_user_access(str(user["_id"]), UserAccessUpdate(dealer_id=district),
                                         current_user=self.admin))
        self.assertEqual(ctx.exception.status_code, 400)


class DealerPermissionTest(unittest.TestCase):
    def test_payment_card_is_read_only(self):
        dealer = make_user("dealer")
        for perm in (P.PAYMENTS_RECORD, P.PAYMENTS_MANAGE, P.INSTALLATIONS_WRITE,
                     P.CUSTOMERS_UPDATE, P.CUSTOMERS_DELETE):
            with self.assertRaises(HTTPException):
                run(require(perm)(user=dealer))


if __name__ == "__main__":
    unittest.main()
