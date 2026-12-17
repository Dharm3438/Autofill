"""Dealer & equipment option lists (catalog). Run from backend/:

    python -m unittest discover -s tests
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from bson import ObjectId  # noqa: E402
from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.core.permissions import P, require  # noqa: E402
from app.models.catalog import (  # noqa: E402
    DEFAULTS, CatalogItemCreate, CatalogItemUpdate, normalize_value, normalize_warranty,
)
from app.routers import catalog  # noqa: E402
from test_permissions import FakeCollection, FakeDB, make_user, run  # noqa: E402

ADMIN = make_user("admin")


class CatalogDB(FakeDB):
    def __init__(self):
        super().__init__()
        self.catalog_items = FakeCollection()


def _items(res, type_):
    return res["data"]["items"][type_]


class NormalizeTest(unittest.TestCase):
    def test_capacity_formats_collapse_to_one(self):
        for raw in ("7", "7kw", "7 KW", " 7.0 kW ", "7.00"):
            self.assertEqual(normalize_value("inverter_capacity", raw), "7 kW")
        self.assertEqual(normalize_value("inverter_capacity", "3.30"), "3.3 kW")

    def test_watt_is_a_plain_number(self):
        for raw in ("550", "550W", "550 wp"):
            self.assertEqual(normalize_value("panel_watt", raw), "550")

    def test_bad_numbers_rejected(self):
        for type_, raw in (("inverter_capacity", "seven"), ("inverter_capacity", "7 W"),
                           ("panel_watt", "550 kW"), ("panel_watt", "0"), ("dealer", "   ")):
            with self.assertRaises(ValueError):
                normalize_value(type_, raw)

    def test_text_whitespace_collapsed(self):
        self.assertEqual(normalize_value("dealer", "  Ramesh   Patil "), "Ramesh Patil")

    def test_warranty(self):
        for raw in ("10", "10 years", "10 YEAR", "10yr"):
            self.assertEqual(normalize_warranty(raw), "10 YEAR")
        for raw in ("", "ten", "0"):
            with self.assertRaises(ValueError):
                normalize_warranty(raw)

    def test_defaults_are_already_canonical(self):
        # The seed must not rewrite values existing customers already carry.
        for type_, entries in DEFAULTS.items():
            for e in entries:
                value = e if isinstance(e, str) else e[0]
                self.assertEqual(normalize_value(type_, value), value)


class SeedTest(unittest.TestCase):
    def setUp(self):
        self.db = CatalogDB()
        database.db = self.db

    def test_seeds_defaults(self):
        run(database.seed_catalog(self.db))
        res = run(catalog.list_catalog(user=ADMIN))
        self.assertEqual(len(_items(res, "dealer")), len(DEFAULTS["dealer"]))
        polycab = next(i for i in _items(res, "inverter_make") if i["value"] == "Polycab")
        self.assertEqual(polycab["warranty"], "8 YEAR")
        # Retired lists (e.g. generation meter makes) are not offered.
        self.assertNotIn("generation_meter_make", res["data"]["items"])
        # Numeric lists sort by number, not text.
        watts = [i["value"] for i in _items(res, "panel_watt")]
        self.assertEqual(watts, sorted(watts, key=float))

    def test_seed_is_idempotent_and_respects_admin_changes(self):
        run(database.seed_catalog(self.db))
        n = len(self.db.catalog_items.docs)
        office = next(d for d in self.db.catalog_items.docs if d["value"] == "Office")
        office["active"] = False
        run(database.seed_catalog(self.db))
        self.assertEqual(len(self.db.catalog_items.docs), n)
        self.assertFalse(next(d for d in self.db.catalog_items.docs if d["value"] == "Office")["active"])


class CatalogRouterTest(unittest.TestCase):
    def setUp(self):
        self.db = CatalogDB()
        database.db = self.db
        run(database.seed_catalog(self.db))
        self.admin = make_user("admin")

    def _add(self, type_, value, warranty=None):
        return run(catalog.add_catalog_item(
            CatalogItemCreate(type=type_, value=value, warranty=warranty), user=self.admin))["data"]

    def test_admin_adds_capacity_in_canonical_form(self):
        item = self._add("inverter_capacity", "7kw")
        self.assertEqual(item["value"], "7 kW")
        values = [i["value"] for i in _items(run(catalog.list_catalog(user=ADMIN)), "inverter_capacity")]
        self.assertEqual(values.index("7 kW"), values.index("6 kW") + 1)

    def test_make_needs_a_warranty(self):
        with self.assertRaises(HTTPException) as ctx:
            self._add("inverter_make", "Luminous")
        self.assertEqual(ctx.exception.status_code, 400)
        item = self._add("inverter_make", "Luminous", "12 years")
        self.assertEqual(item["warranty"], "12 YEAR")

    def test_dealer_ignores_warranty(self):
        item = self._add("dealer", "New Dealer", "5")
        self.assertNotIn("warranty", item)
        stored = next(d for d in self.db.catalog_items.docs if d["value"] == "New Dealer")
        self.assertNotIn("warranty", stored)
        self.assertEqual(stored["created_by"], str(self.admin["_id"]))

    def test_duplicates_rejected_case_insensitively(self):
        for value in ("polycab", "POLYCAB "):
            with self.assertRaises(HTTPException) as ctx:
                self._add("inverter_make", value, "8")
            self.assertEqual(ctx.exception.status_code, 409)
        with self.assertRaises(HTTPException):
            self._add("inverter_capacity", "6")  # "6 kW" already seeded

    def test_same_value_allowed_in_different_lists(self):
        self._add("panel_company", "Polycab", "25")  # Polycab is also an inverter make

    def test_hidden_duplicate_points_to_reactivation(self):
        office = next(d for d in self.db.catalog_items.docs if d["value"] == "Office")
        run(catalog.update_catalog_item(str(office["_id"]), CatalogItemUpdate(active=False), user=None))
        with self.assertRaises(HTTPException) as ctx:
            self._add("dealer", "office")
        self.assertIn("hidden", ctx.exception.detail)

    def test_deactivate_keeps_item_listed_but_flagged(self):
        office = next(d for d in self.db.catalog_items.docs if d["value"] == "Office")
        run(catalog.update_catalog_item(str(office["_id"]), CatalogItemUpdate(active=False), user=None))
        row = next(i for i in _items(run(catalog.list_catalog(user=ADMIN)), "dealer") if i["value"] == "Office")
        self.assertFalse(row["active"])

    def test_update_warranty(self):
        utl = next(d for d in self.db.catalog_items.docs
                   if d["type"] == "panel_company" and d["value"] == "UTL")
        res = run(catalog.update_catalog_item(str(utl["_id"]), CatalogItemUpdate(warranty="25"), user=None))
        self.assertEqual(res["data"]["warranty"], "25 YEAR")

    def test_warranty_on_list_without_one_rejected(self):
        dealer = next(d for d in self.db.catalog_items.docs if d["type"] == "dealer")
        with self.assertRaises(HTTPException) as ctx:
            run(catalog.update_catalog_item(str(dealer["_id"]), CatalogItemUpdate(warranty="5"), user=None))
        self.assertEqual(ctx.exception.status_code, 400)

    def test_dealer_phone(self):
        item = run(catalog.add_catalog_item(
            CatalogItemCreate(type="dealer", value="Phone Dealer", phone="+91 98765-43210"), user=self.admin))["data"]
        self.assertEqual(item["phone"], "9876543210")
        upd = lambda body: run(catalog.update_catalog_item(item["id"], CatalogItemUpdate(**body), user=None))["data"]
        self.assertEqual(upd({"phone": "09123456789"})["phone"], "9123456789")
        self.assertIsNone(upd({"phone": ""})["phone"])   # cleared
        with self.assertRaises(HTTPException) as ctx:
            upd({"phone": "12345"})
        self.assertEqual(ctx.exception.status_code, 400)
        # Only dealers carry a phone.
        utl = next(d for d in self.db.catalog_items.docs
                   if d["type"] == "panel_company" and d["value"] == "UTL")
        with self.assertRaises(HTTPException):
            run(catalog.update_catalog_item(str(utl["_id"]), CatalogItemUpdate(phone="9876543210"), user=None))
        types = {t["key"]: t for t in run(catalog.list_catalog(user=ADMIN))["data"]["types"]}
        self.assertTrue(types["dealer"]["has_phone"])
        self.assertFalse(types["bank"]["has_phone"])

    def test_unknown_id_404(self):
        for bad in ("nope", str(ObjectId())):
            with self.assertRaises(HTTPException) as ctx:
                run(catalog.update_catalog_item(bad, CatalogItemUpdate(active=False), user=None))
            self.assertEqual(ctx.exception.status_code, 404)

    def test_quotation_only_user_sees_only_the_quotation_lists(self):
        # A role with nothing but quotations (no customer form / installations).
        from app.core import permissions as perms
        perms.ROLE_PERMISSIONS["_quotes"] = frozenset({perms.P.QUOTATIONS_MANAGE})
        try:
            data = run(catalog.list_catalog(user=make_user("_quotes")))["data"]
        finally:
            del perms.ROLE_PERMISSIONS["_quotes"]
        self.assertEqual(set(data["items"]), set(catalog.QUOTATION_TYPES))
        self.assertEqual({t["key"] for t in data["types"]}, set(catalog.QUOTATION_TYPES))
        full = run(catalog.list_catalog(user=make_user("data_entry")))["data"]
        self.assertIn("dealer", full["items"])

    def test_dealer_gets_form_lists_without_others_or_phones(self):
        mine = self._add("dealer", "Shree Solar")
        self._add("dealer", "Other Dealer")
        dealer = {**make_user("dealer"), "dealer_id": mine["id"], "dealer_name": "Shree Solar"}
        data = run(catalog.list_catalog(user=dealer))["data"]
        self.assertIn("district", data["items"])           # the customer form's lists
        self.assertNotIn("worker", data["items"])          # no workers
        self.assertEqual([i["value"] for i in data["items"]["dealer"]], ["Shree Solar"])
        self.assertTrue(all("phone" not in i for rows in data["items"].values() for i in rows))


class CatalogAccessTest(unittest.TestCase):
    """Who can read the lists vs. change them."""

    def test_only_admin_manages(self):
        dep = require(P.CATALOG_MANAGE)
        run(dep(user=make_user("admin")))
        for role in ("data_entry", "installation", "documents"):
            with self.assertRaises(HTTPException) as ctx:
                run(dep(user=make_user(role)))
            self.assertEqual(ctx.exception.status_code, 403)

    def test_every_working_role_can_read(self):
        dep = require(*catalog._READERS, any_of=True)
        for role in ("admin", "data_entry", "installation", "documents", "dealer"):
            run(dep(user=make_user(role)))
        with self.assertRaises(HTTPException):
            run(dep(user=make_user()))  # pending user


class PickOnlyListTest(unittest.TestCase):
    """Dealer, district, city and bank: the customer form only picks; admins add."""

    def setUp(self):
        from test_permissions import _body, seeded_db
        from app.routers import customers
        self.db = seeded_db()
        database.db = self.db
        self.customers = customers
        self.body = _body
        self.user = make_user("data_entry")

    def _create(self, no="C1", **fields):
        body = self.body("Ramesh", no).model_copy(update=fields)
        return run(self.customers.create_customer(body, user=self.user))["data"]

    def _item(self, type_, value):
        return next((d for d in self.db.catalog_items.docs
                     if d["type"] == type_ and d["key"] == value.lower()), None)

    def test_seeded_cities_belong_to_their_district(self):
        self.assertEqual(self._item("city", "Bhusawal")["parent"], "Jalgaon")
        self.assertEqual(self._item("city", "Satana")["parent"], "Nashik")
        districts = {d["value"] for d in self.db.catalog_items.docs if d["type"] == "district"}
        self.assertEqual(districts, {"Jalgaon", "Dhule", "Nashik", "Chhatrapati Sambhajinagar", "Jalna"})
        for d in self.db.catalog_items.docs:
            if d["type"] == "city":
                self.assertIn(d["parent"], districts)

    def test_values_not_in_the_list_are_refused(self):
        n = len(self.db.catalog_items.docs)
        for field, value in (("DEALER_NAME", "New Dealer"), ("INSTALLATION_DISTRICT", "Pune"),
                             ("INSTALLATION_CITY", "Hadapsar"), ("BANK_LOAN", "Some Local Bank")):
            with self.assertRaises(HTTPException) as ctx:
                self._create(**{field: value})
            self.assertEqual(ctx.exception.status_code, 422)
            self.assertIn("isn't in the", ctx.exception.detail)
        self.assertEqual(len(self.db.catalog_items.docs), n)
        self.assertEqual(len(self.db.customers.docs), 0)

    def test_existing_value_takes_list_spelling_and_adds_nothing(self):
        n = len(self.db.catalog_items.docs)
        out = self._create(INSTALLATION_CITY="bhusawal", BANK_LOAN="state bank of india")
        self.assertEqual((out["INSTALLATION_CITY"], out["BANK_LOAN"]), ("Bhusawal", "State Bank of India"))
        self.assertEqual(len(self.db.catalog_items.docs), n)

    def test_hidden_value_cannot_be_newly_picked(self):
        run(self.db.catalog_items.update_one({"type": "bank", "key": "yes bank"}, {"$set": {"active": False}}))
        with self.assertRaises(HTTPException) as ctx:
            self._create(BANK_LOAN="YES BANK")
        self.assertEqual(ctx.exception.status_code, 422)

    def test_no_bank_loan_by_default(self):
        out = self._create()
        self.assertIsNone(out["BANK_LOAN"])
        self.assertIs(out["NAME_CHANGE"], False)

    def test_resaving_old_free_text_is_kept_but_not_added(self):
        from app.models.customer import CustomerUpdate
        out = self._create()
        run(self.db.customers.update_one({}, {"$set": {"INSTALLATION_CITY": "Old Typed City"}}))
        run(self.customers.update_customer(
            out["id"], CustomerUpdate(INSTALLATION_CITY="Old Typed City", BANK_LOAN="HDFC Bank"),
            user=self.user))
        self.assertIsNone(self._item("city", "Old Typed City"))
        stored = self.db.customers.docs[0]
        self.assertEqual((stored["INSTALLATION_CITY"], stored["BANK_LOAN"]), ("Old Typed City", "HDFC Bank"))

    def test_equipment_is_pick_only_too(self):
        with self.assertRaises(HTTPException) as ctx:
            self._create(INVERTER_MAKE="Brand New Make")
        self.assertEqual(ctx.exception.status_code, 422)
        self.assertIsNone(self._item("inverter_make", "Brand New Make"))


class CityParentTest(unittest.TestCase):
    def setUp(self):
        self.db = CatalogDB()
        database.db = self.db
        run(database.seed_catalog(self.db))
        self.admin = make_user("admin")

    def test_admin_adds_city_under_district_spelling(self):
        item = run(catalog.add_catalog_item(
            CatalogItemCreate(type="city", value="Faizpur", parent="jalgaon"), user=self.admin))["data"]
        self.assertEqual(item["parent"], "Jalgaon")

    def test_admin_moves_or_clears_city_district(self):
        city = next(d for d in self.db.catalog_items.docs if d["type"] == "city" and d["value"] == "Sakri")
        res = run(catalog.update_catalog_item(str(city["_id"]), CatalogItemUpdate(parent="Nashik"), user=None))
        self.assertEqual(res["data"]["parent"], "Nashik")
        res = run(catalog.update_catalog_item(str(city["_id"]), CatalogItemUpdate(parent=""), user=None))
        self.assertIsNone(res["data"]["parent"])

    def test_district_only_on_cities(self):
        bank = next(d for d in self.db.catalog_items.docs if d["type"] == "bank")
        with self.assertRaises(HTTPException) as ctx:
            run(catalog.update_catalog_item(str(bank["_id"]), CatalogItemUpdate(parent="Jalgaon"), user=None))
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertNotIn("parent", run(catalog.list_catalog(user=ADMIN))["data"]["items"]["bank"][0])


if __name__ == "__main__":
    unittest.main()


class RenameValuesTest(unittest.TestCase):
    """Old spellings (models/catalog.RENAMED_VALUES) move to the standard one."""
    OLD = "CH. Sambhaji Nagar"
    NEW = "Chhatrapati Sambhajinagar"
    OLD_BANK = "CH. Sambhaji Nagar District Central Co-operative Bank"
    NEW_BANK = "Chhatrapati Sambhajinagar District Central Co-operative Bank"

    def setUp(self):
        # A database seeded before the rename, with a customer using the old text.
        self.db = CatalogDB()
        for type_, value, extra in [
            ("district", self.OLD, {}), ("district", "Jalgaon", {}),
            ("city", self.OLD, {"parent": self.OLD}), ("city", "Paithan", {"parent": self.OLD}),
            ("city", "Bhusawal", {"parent": "Jalgaon"}), ("bank", self.OLD_BANK, {}),
        ]:
            self.db.catalog_items.docs.append(
                {"_id": ObjectId(), "type": type_, "value": value, "key": value.lower(), "active": True, **extra})
        self.db.customers.docs.append({
            "_id": ObjectId(), "INSTALLATION_DISTRICT": self.OLD,
            "INSTALLATION_CITY": "Paithan", "BANK_LOAN": self.OLD_BANK,
        })
        self.db.customers.docs.append({"_id": ObjectId(), "INSTALLATION_CITY": self.OLD})

    def _values(self, type_):
        return {d["value"]: d for d in self.db.catalog_items.docs if d["type"] == type_}

    def test_lists_cities_and_customers_are_renamed(self):
        run(database.rename_catalog_values(self.db))
        districts, cities, banks = self._values("district"), self._values("city"), self._values("bank")
        self.assertEqual(set(districts), {self.NEW, "Jalgaon"})
        self.assertEqual(districts[self.NEW]["key"], self.NEW.lower())
        self.assertEqual(set(cities), {self.NEW, "Paithan", "Bhusawal"})
        self.assertEqual(cities["Paithan"]["parent"], self.NEW)
        self.assertEqual(cities[self.NEW]["parent"], self.NEW)
        self.assertEqual(cities["Bhusawal"]["parent"], "Jalgaon")
        self.assertEqual(set(banks), {self.NEW_BANK})
        first, second = self.db.customers.docs
        self.assertEqual(first["INSTALLATION_DISTRICT"], self.NEW)
        self.assertEqual(first["INSTALLATION_CITY"], "Paithan")
        self.assertEqual(first["BANK_LOAN"], self.NEW_BANK)
        self.assertEqual(second["INSTALLATION_CITY"], self.NEW)
        # Running again changes nothing.
        before = [dict(d) for d in self.db.catalog_items.docs]
        run(database.rename_catalog_values(self.db))
        self.assertEqual(before, self.db.catalog_items.docs)

    def test_old_item_dropped_when_standard_spelling_exists(self):
        self.db.catalog_items.docs.append(
            {"_id": ObjectId(), "type": "district", "value": self.NEW, "key": self.NEW.lower(), "active": True})
        run(database.rename_catalog_values(self.db))
        self.assertEqual(set(self._values("district")), {self.NEW, "Jalgaon"})
        self.assertEqual(self.db.customers.docs[0]["INSTALLATION_DISTRICT"], self.NEW)

    def test_fresh_seed_uses_standard_spelling(self):
        db = CatalogDB()
        run(database.seed_catalog(db))
        values = {d["value"] for d in db.catalog_items.docs}
        self.assertIn(self.NEW, values)
        self.assertIn(self.NEW_BANK, values)
        self.assertFalse(any("CH. Sambhaji" in v for v in values))
