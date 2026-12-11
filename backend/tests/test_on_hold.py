"""
On hold: an admin takes a customer out of the New / Old installation lists.
Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_on_hold.py" -v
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
from app.models.installation import HoldUpdate, InstallationStepUpdate, WORK_STEP_KEYS  # noqa: E402
from app.routers import customers, installations, inventory  # noqa: E402
from test_new_customer_focus import _Coll, steps  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


@unittest.skipIf(mongomock is None, "pip install mongomock")
class OnHoldTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "inventory": _Coll(self.raw.inventory),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Pranav", "active": True})
        self.admin = make_user("admin")
        self.installer = make_user("installation")
        for name, cat in [("Amit", "new"), ("Bharat", "old"), ("Chetan", "new")]:
            self.raw.customers.insert_one({
                "CONSUMER_NAME": name, "customer_category": cat, "installation_steps": steps([]),
                "INVERTER_MAKE": "Growatt", "INVERTER_CAPACITY": 3.0,
            })

    def cid(self, name):
        return str(self.raw.customers.find_one({"CONSUMER_NAME": name})["_id"])

    def overview(self, user=None, **kw):
        params = dict(search="", status="", pending_step="", done_step="", payment="", dealer="", category="",
                      date_from="", date_to="", missing="", sort="progress", page=1, limit=20, fetch_all=False)
        params.update(kw)
        return run(installations.installations_overview(**params, user=user or self.admin))["data"]

    def names(self, **kw):
        return sorted(r["CONSUMER_NAME"] for r in self.overview(**kw))

    def hold(self, name, on=True, reason=None):
        return run(installations.update_installation_hold(
            self.cid(name), HoldUpdate(on_hold=on, reason=reason), user=self.admin))

    def test_only_admins_hold(self):
        self.assertTrue(has_perm(self.admin, P.CUSTOMERS_HOLD))
        for role in ("installation", "documents", "data_entry"):
            self.assertFalse(has_perm(make_user(role), P.CUSTOMERS_HOLD), role)
        with self.assertRaises(HTTPException) as ctx:
            self.overview(user=self.installer, category="on_hold")
        self.assertEqual(ctx.exception.status_code, 403)

    def customer_list(self, user=None, **kw):
        params = dict(search="", page=1, limit=100, sort="name", category="", date_from="", date_to="")
        params.update(kw)
        return run(customers.list_customers(**params, user=user or self.admin))["data"]

    def test_customers_page_follows_the_same_rule(self):
        self.hold("Amit", reason="Not answering")
        self.hold("Bharat")
        names = lambda **kw: sorted(r["CONSUMER_NAME"] for r in self.customer_list(**kw))
        self.assertEqual(names(category="new"), ["Chetan"])
        self.assertEqual(names(category="old"), [])
        self.assertEqual(names(category="on_hold"), ["Amit", "Bharat"])
        # All and a search show everyone, marked; who / why only for admins.
        self.assertEqual(names(), ["Amit", "Bharat", "Chetan"])
        amit = self.customer_list(search="amit")[0]
        self.assertTrue(amit["on_hold"])
        self.assertEqual(amit["hold"]["reason"], "Not answering")
        documents = make_user("documents")
        row = self.customer_list(user=documents, search="amit")[0]
        self.assertEqual((row["on_hold"], "hold" in row), (True, False))
        self.assertFalse(self.customer_list(search="chetan")[0]["on_hold"])
        with self.assertRaises(HTTPException) as ctx:
            self.customer_list(user=documents, category="on_hold")
        self.assertEqual(ctx.exception.status_code, 403)

    def test_hold_moves_out_of_new_and_old_and_back(self):
        res = self.hold("Amit", reason="  Not answering calls  ")
        self.assertTrue(res["data"]["on_hold"])
        self.assertEqual(res["data"]["hold"]["reason"], "Not answering calls")
        self.hold("Bharat")
        self.assertEqual(self.names(category="new"), ["Chetan"])
        self.assertEqual(self.names(category="old"), [])
        self.assertEqual(self.names(category="on_hold"), ["Amit", "Bharat"])
        # All and search still show them, marked.
        self.assertEqual(self.names(), ["Amit", "Bharat", "Chetan"])
        row = self.overview(search="amit")[0]
        self.assertTrue(row["on_hold"])
        self.assertEqual(row["hold"]["by_name"], "u")
        # Installers see the badge but not who / why.
        row = self.overview(user=self.installer, search="amit")[0]
        self.assertTrue(row["on_hold"])
        self.assertNotIn("hold", row)

        self.hold("Amit", on=False)
        self.assertNotIn("on_hold", self.raw.customers.find_one({"CONSUMER_NAME": "Amit"}))
        self.assertEqual(self.names(category="new"), ["Amit", "Chetan"])
        self.assertFalse(self.overview(search="amit")[0]["on_hold"])

    def test_ticking_steps_keeps_the_hold(self):
        self.hold("Amit")
        cid = self.cid("Amit")
        self.raw.customers.update_one({"_id": self.raw.customers.find_one({"CONSUMER_NAME": "Amit"})["_id"]},
                                      {"$set": {"INVERTER_SR_NO": "INV1"}})
        for key in WORK_STEP_KEYS:
            run(installations.update_installation_step(cid, key, InstallationStepUpdate(status="done"), user=None))
        doc = self.raw.customers.find_one({"CONSUMER_NAME": "Amit"})
        self.assertNotEqual(doc.get("customer_category"), "old")   # finishing the work keeps a customer New
        self.assertIsNotNone(doc["on_hold"])
        self.assertNotIn("Amit", self.names(category="new"))
        self.hold("Amit", on=False)
        self.assertIn("Amit", self.names(category="new"))

    def test_inverter_needs_its_serial_first(self):
        cid = self.cid("Chetan")
        for user in (None, self.installer):
            with self.assertRaises(HTTPException) as ctx:
                run(installations.update_installation_step(cid, "inverter", InstallationStepUpdate(status="done"),
                                                           user=user))
            self.assertEqual(ctx.exception.status_code, 422)
        self.raw.customers.update_one({"CONSUMER_NAME": "Chetan"}, {"$set": {"INVERTER_SR_NO": "INV1"}})
        run(installations.update_installation_step(cid, "inverter", InstallationStepUpdate(
            status="done", performed_by="Pranav"), user=None))
        step = next(s for s in self.raw.customers.find_one({"CONSUMER_NAME": "Chetan"})["installation_steps"]
                    if s["key"] == "inverter")
        self.assertEqual((step["status"], step["performed_by"]), ("done", "Pranav"))
        self.assertTrue(step["completed_date"])

    def test_admin_may_mark_the_inverter_without_a_serial(self):
        self.assertTrue(has_perm(self.admin, P.INVERTER_NO_SERIAL))
        for role in ("installation", "documents", "data_entry", "dealer"):
            self.assertFalse(has_perm(make_user(role), P.INVERTER_NO_SERIAL), role)
        cid = self.cid("Chetan")
        run(installations.update_installation_step(cid, "inverter", InstallationStepUpdate(
            status="done", performed_by="Pranav"), user=self.admin))
        doc = self.raw.customers.find_one({"CONSUMER_NAME": "Chetan"})
        step = next(s for s in doc["installation_steps"] if s["key"] == "inverter")
        self.assertEqual(step["status"], "done")
        self.assertFalse(doc.get("INVERTER_SR_NO"))

    def test_can_hold_after_work_has_started(self):
        self.raw.customers.update_one({"CONSUMER_NAME": "Chetan"},
                                      {"$set": {"installation_steps": steps(WORK_STEP_KEYS[:1])}})
        self.hold("Chetan")
        self.assertIsNotNone(self.raw.customers.find_one({"CONSUMER_NAME": "Chetan"})["on_hold"])
        # The Manage screen gets the hold details too.
        self.hold("Amit", reason="Waiting for loan")
        res = run(installations.get_installation(self.cid("Amit"), user=self.admin))["data"]
        self.assertTrue(res["on_hold"])
        self.assertEqual(res["hold"]["reason"], "Waiting for loan")

    def test_on_hold_customers_are_not_required(self):
        # Inventory & Orders counts customers whose structure is done.
        self.raw.customers.update_many({}, {"$set": {"installation_steps": steps(["structure"])}})

        def required():
            lines = run(inventory.inventory_orders(user={"roles": ["admin"]}))["data"]["lines"]
            return sum(r["need"] for r in lines if r["category"] == "inverter")
        self.assertEqual(required(), 3)
        self.hold("Amit")
        self.assertEqual(required(), 2)

    def test_unknown_customer_and_long_reason(self):
        with self.assertRaises(HTTPException) as ctx:
            run(installations.update_installation_hold("0" * 24, HoldUpdate(on_hold=True), user=self.admin))
        self.assertEqual(ctx.exception.status_code, 404)
        with self.assertRaises(ValidationError):
            HoldUpdate(on_hold=True, reason="x" * 201)


if __name__ == "__main__":
    unittest.main()
