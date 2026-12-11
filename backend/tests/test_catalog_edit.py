"""Dropdown options: rename (customers follow), delete (only when unused),
warranty change (guarantees follow), and where an option is used.

Run from backend/: python -m unittest tests.test_catalog_edit (needs mongomock).
"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.models.catalog import CatalogItemCreate, CatalogItemUpdate  # noqa: E402
from app.routers import catalog  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


class _Cursor:
    def __init__(self, cur):
        self.cur = cur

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


class _Async:
    """Motor-like async face over a mongomock collection."""

    def __init__(self, coll):
        self.c = coll

    def find(self, q=None, projection=None):
        return _Cursor(self.c.find(q or {}, projection))

    def __getattr__(self, name):
        fn = getattr(self.c, name)

        async def call(*a, **k):
            return fn(*a, **k)
        return call


@unittest.skipIf(mongomock is None, "pip install mongomock")
class _Base(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.db = type("DB", (), {n: _Async(self.raw[n]) for n in
                                  ("customers", "catalog_items", "activity_log", "app_meta", "counters")})()
        database.db = self.db
        self.admin = make_user("admin")

    def item(self, type_, value, **extra):
        doc = {"type": type_, "value": value, "key": value.lower(), "active": True, **extra}
        doc["_id"] = self.raw.catalog_items.insert_one(doc).inserted_id
        return str(doc["_id"])

    def customer(self, **fields):
        return self.raw.customers.insert_one({"CONSUMER_NAME": "Amit", **fields}).inserted_id

    def stored(self, oid, field):
        return self.raw.customers.find_one({"_id": oid}).get(field)

    def update(self, item_id, **body):
        return run(catalog.update_catalog_item(item_id, CatalogItemUpdate(**body), user=self.admin))

    def usage(self, item_id):
        return run(catalog.catalog_item_usage(item_id, user=self.admin))["data"]

    def delete(self, item_id):
        return run(catalog.delete_catalog_item(item_id, user=self.admin))

    def actions(self):
        return [a["action"] for a in self.raw.activity_log.find()]


class RenameTest(_Base):
    def test_rename_moves_every_customer(self):
        dealer = self.item("dealer", "Sagar Rajput")
        self.item("dealer", "Office")
        a = self.customer(DEALER_NAME="Sagar Rajput")
        b = self.customer(DEALER_NAME="sagar rajput")   # old data, other case
        c = self.customer(DEALER_NAME="Office")
        res = self.update(dealer, value="  Sagar  Rajput Pachora ")
        self.assertEqual(res["data"]["value"], "Sagar Rajput Pachora")
        self.assertIn("2 customers", res["message"])
        self.assertEqual(self.stored(a, "DEALER_NAME"), "Sagar Rajput Pachora")
        self.assertEqual(self.stored(b, "DEALER_NAME"), "Sagar Rajput Pachora")
        self.assertEqual(self.stored(c, "DEALER_NAME"), "Office")
        item = self.raw.catalog_items.find_one({"type": "dealer", "value": "Sagar Rajput Pachora"})
        self.assertEqual(item["key"], "sagar rajput pachora")
        log = self.raw.activity_log.find_one({"action": "catalog_renamed"})
        self.assertEqual((log["detail"]["from"], log["detail"]["to"], log["detail"]["customers"]),
                         ("Sagar Rajput", "Sagar Rajput Pachora", 2))
        self.assertEqual(sorted(log["detail"]["customer_ids"]), sorted([str(a), str(b)]))

    def test_district_rename_moves_its_cities(self):
        district = self.item("district", "Jalgoan")
        self.item("city", "Bhusawal", parent="Jalgoan")
        self.item("city", "Dhule", parent="Dhule")
        cust = self.customer(INSTALLATION_DISTRICT="Jalgoan", INSTALLATION_CITY="Bhusawal")
        self.update(district, value="Jalgaon")
        self.assertEqual(self.raw.catalog_items.find_one({"value": "Bhusawal"})["parent"], "Jalgaon")
        self.assertEqual(self.raw.catalog_items.find_one({"value": "Dhule", "type": "city"})["parent"], "Dhule")
        self.assertEqual(self.stored(cust, "INSTALLATION_DISTRICT"), "Jalgaon")

    def test_case_only_rename_is_allowed(self):
        make = self.item("inverter_make", "Polycab", warranty="8 YEAR")
        cust = self.customer(INVERTER_MAKE="Polycab")
        self.update(make, value="POLYCAB")
        self.assertEqual(self.stored(cust, "INVERTER_MAKE"), "POLYCAB")

    def test_rename_onto_another_option_is_refused(self):
        a = self.item("bank", "HDFC")
        self.item("bank", "HDFC Bank")
        cust = self.customer(BANK_LOAN="HDFC")
        with self.assertRaises(HTTPException) as ctx:
            self.update(a, value="hdfc bank")
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(self.stored(cust, "BANK_LOAN"), "HDFC")

    def test_numbers_and_workers_are_never_renamed(self):
        for type_, value, new in (("inverter_capacity", "3 kW", "3.3"), ("panel_watt", "550", "540"),
                                  ("worker", "Firoz Bhai", "Firoz")):
            item_id = self.item(type_, value)
            with self.assertRaises(HTTPException) as ctx:
                self.update(item_id, value=new)
            self.assertEqual(ctx.exception.status_code, 400)
            self.assertFalse(self.usage(item_id)["can_rename"])

    def test_same_value_changes_nothing(self):
        dealer = self.item("dealer", "Office")
        self.update(dealer, value="Office")
        self.assertNotIn("catalog_renamed", self.actions())


class UsageAndDeleteTest(_Base):
    def test_usage_counts_customers_and_documents(self):
        city = self.item("city", "Jamner", parent="Jalgaon")
        self.item("city", "Pachora", parent="Jalgaon")
        self.customer(CONSUMER_NAME="A", INSTALLATION_CITY="Jamner", doc_status="complete")
        self.customer(CONSUMER_NAME="B", INSTALLATION_CITY="Jamner")
        u = self.usage(city)
        self.assertEqual((u["customers"], u["with_documents"]), (2, 1))
        self.assertEqual(sorted(u["sample"]), ["A", "B"])
        self.assertTrue(u["can_rename"])
        self.assertFalse(u["can_delete"])
        self.assertIn("2 customers", u["delete_reason"])

    def test_used_option_cannot_be_deleted(self):
        watt = self.item("panel_watt", "550")
        self.item("panel_watt", "540")
        self.customer(PANEL_WATT=550)
        with self.assertRaises(HTTPException) as ctx:
            self.delete(watt)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("Hide it instead", ctx.exception.detail)
        self.assertEqual(self.raw.catalog_items.count_documents({"type": "panel_watt"}), 2)

    def test_capacity_matches_the_stored_number(self):
        kw = self.item("inverter_capacity", "3.3 kW")
        self.item("inverter_capacity", "3 kW")
        self.customer(INVERTER_CAPACITY=3.3)
        self.customer(INVERTER_CAPACITY=3)
        self.assertEqual(self.usage(kw)["customers"], 1)

    def test_unused_option_is_deleted_and_logged(self):
        bank = self.item("bank", "Typo Bnak")
        self.item("bank", "State Bank of India")
        self.delete(bank)
        self.assertIsNone(self.raw.catalog_items.find_one({"value": "Typo Bnak"}))
        log = self.raw.activity_log.find_one({"action": "catalog_deleted"})
        self.assertEqual(log["detail"]["value"], "Typo Bnak")
        self.assertEqual(log["detail"]["record"]["type"], "bank")

    def test_district_with_cities_and_last_option_are_kept(self):
        district = self.item("district", "Jalgaon")
        self.item("district", "Dhule")
        self.item("city", "Jamner", parent="Jalgaon")
        with self.assertRaises(HTTPException):
            self.delete(district)
        only = self.item("panel_company", "UTL", warranty="27 YEAR")
        u = self.usage(only)
        self.assertFalse(u["can_delete"])
        self.assertIn("last option", u["delete_reason"])

    def test_worker_in_use_through_steps_or_assignments(self):
        firoz = self.item("worker", "Firoz Bhai")
        anil = self.item("worker", "Anil Bachav")
        self.item("worker", "Swapnil Jane")
        self.customer(installation_steps=[{"key": "structure", "status": "done", "performed_by": "Firoz Bhai"}])
        self.customer(today_assign={"panels": {"name": "Anil Bachav"}})
        self.assertEqual(self.usage(firoz)["customers"], 1)
        self.assertEqual(self.usage(anil)["customers"], 1)
        with self.assertRaises(HTTPException):
            self.delete(firoz)

    def test_deleted_starting_worker_is_not_seeded_back(self):
        from app.models.installation import DEFAULT_SITE_WORKERS
        name = DEFAULT_SITE_WORKERS[0]
        run(database.seed_workers(self.db))
        item = self.raw.catalog_items.find_one({"type": "worker", "value": name})
        self.delete(str(item["_id"]))
        run(database.seed_workers(self.db))
        self.assertIsNone(self.raw.catalog_items.find_one({"type": "worker", "value": name}))
        # Added again by the admin: forgotten as deleted.
        run(catalog.add_catalog_item(CatalogItemCreate(type="worker", value=name), user=self.admin))
        self.assertEqual(self.raw.app_meta.find_one({"_id": "deleted_workers"})["keys"], [])

    def test_office_worker_gets_mobile_and_retired_one_is_hidden(self):
        # An earlier version seeded Indresh for DCR / RTS; Dharmesh does them now.
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Indresh", "key": "indresh",
                                           "active": True, "created_by": None})
        self.raw.customers.insert_one({"CONSUMER_NAME": "Asha", "today_assign": {
            "dcr_rts": {"name": "Indresh"}, "office": {"name": "Ayush"}}})
        run(database.seed_workers(self.db))
        self.assertEqual(self.raw.customers.find_one({"CONSUMER_NAME": "Asha"})["today_assign"],
                         {"office": {"name": "Ayush"}})
        dharmesh = self.raw.catalog_items.find_one({"type": "worker", "key": "dharmesh"})
        self.assertEqual((dharmesh["active"], dharmesh["phone"]), (True, "7588647905"))
        self.assertFalse(self.raw.catalog_items.find_one({"key": "indresh"})["active"])
        # A mobile the admin changed is kept.
        self.raw.catalog_items.update_one({"key": "dharmesh"}, {"$set": {"phone": "9000000000"}})
        run(database.seed_workers(self.db))
        self.assertEqual(self.raw.catalog_items.find_one({"key": "dharmesh"})["phone"], "9000000000")


class WarrantyTest(_Base):
    def test_warranty_change_updates_guarantees(self):
        make = self.item("panel_company", "WAAREE", warranty="30 YEAR")
        self.item("panel_company", "UTL", warranty="27 YEAR")
        a = self.customer(PANEL_COMPANY="WAAREE", PANEL_GUARANTEE=30)
        b = self.customer(PANEL_COMPANY="UTL", PANEL_GUARANTEE=27)
        res = self.update(make, warranty="25")
        self.assertEqual(self.stored(a, "PANEL_GUARANTEE"), 25)
        self.assertEqual(self.stored(b, "PANEL_GUARANTEE"), 27)
        self.assertIn("1 customer", res["message"])
        log = self.raw.activity_log.find_one({"action": "catalog_changed"})
        self.assertEqual(log["detail"]["customers"], 1)
        self.assertEqual(log["detail"]["changes"]["warranty"], {"from": "30 YEAR", "to": "25 YEAR"})

    def test_unchanged_warranty_touches_nothing(self):
        make = self.item("inverter_make", "UTL", warranty="10 YEAR")
        self.customer(INVERTER_MAKE="UTL", INVERTER_GUARANTEE=7)  # stale on purpose
        self.update(make, warranty="10 years")
        self.assertEqual(self.raw.customers.find_one()["INVERTER_GUARANTEE"], 7)
        self.assertEqual(self.actions(), [])


if __name__ == "__main__":
    unittest.main()
