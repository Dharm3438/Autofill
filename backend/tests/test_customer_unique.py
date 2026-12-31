"""
Consumer no, phone, Aadhaar, application no and subsidy portal application no
are unique across customers, the first three within a type: the same person may
be a customer once as Residential and once as Commercial. Run from backend/:

    venv\Scripts\python -m unittest tests.test_customer_unique -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.models.customer import CustomerUpdate  # noqa: E402
from app.routers import customers  # noqa: E402
from test_permissions import _body, make_user, run, seeded_db, test_ids  # noqa: E402


class UniqueTest(unittest.TestCase):
    def setUp(self):
        self.db = seeded_db()
        database.db = self.db
        self.admin = make_user("admin")
        self.first = run(customers.create_customer(
            _body("First", "A1").model_copy(update={"SUBSIDY_APP_NO": "NP-MHSED26-1"}), user=self.admin))["data"]

    def _create(self, **fields):
        return run(customers.create_customer(_body("Second", "B1").model_copy(update=fields), user=self.admin))

    def _refused(self, **fields):
        with self.assertRaises(HTTPException) as ctx:
            self._create(**fields)
        self.assertEqual(ctx.exception.status_code, 409)
        return ctx.exception.detail

    def test_each_unique_field_is_refused_on_create(self):
        a1 = test_ids("A1")
        self.assertEqual(self._refused(CONSUMER_NO=a1["CONSUMER_NO"]),
                         "This consumer number already belongs to another Residential customer")
        self.assertEqual(self._refused(CONSUMER_PHONE=a1["CONSUMER_PHONE"]),
                         "This phone number already belongs to another Residential customer")
        self.assertEqual(self._refused(CONSUMER_AADHAR=a1["CONSUMER_AADHAR"]),
                         "This Aadhaar number already belongs to another Residential customer")
        self.assertEqual(self._refused(CONSUMER_APP_NO=a1["CONSUMER_APP_NO"]),
                         "This application number already belongs to another customer")
        self.assertEqual(self._refused(SUBSIDY_APP_NO="NP-MHSED26-1"),
                         "This subsidy portal application number already belongs to another customer")
        self.assertEqual(len(self.db.customers.docs), 1)

    def test_every_clash_reported_from_one_query(self):
        a1 = test_ids("A1")
        calls = []
        real_find, real_find_one = self.db.customers.find, self.db.customers.find_one
        self.db.customers.find = lambda *a, **k: calls.append("find") or real_find(*a, **k)

        async def counting_find_one(*a, **k):
            calls.append("find_one")
            return await real_find_one(*a, **k)
        self.db.customers.find_one = counting_find_one
        with self.assertRaises(customers.DuplicateFields) as ctx:
            self._create(CONSUMER_PHONE=a1["CONSUMER_PHONE"], CONSUMER_AADHAR=a1["CONSUMER_AADHAR"])
        self.assertEqual(ctx.exception.fields, ["CONSUMER_PHONE", "CONSUMER_AADHAR"])
        self.assertEqual(ctx.exception.detail,
                         "This phone number and Aadhaar number already belong to another Residential customer")
        self.assertEqual(calls, ["find"])  # one lookup for all five fields

    def test_409_body_names_the_fields(self):
        try:
            import httpx  # noqa: F401  (fastapi.testclient needs it)
        except ImportError:  # pragma: no cover
            self.skipTest("pip install httpx")
        from fastapi.testclient import TestClient
        from app.main import app
        from app.core.deps import get_current_user
        app.dependency_overrides[get_current_user] = lambda: self.admin
        self.addCleanup(app.dependency_overrides.clear)
        body = {**_body("Second", "B1").model_dump(mode="json"), "CONSUMER_PHONE": test_ids("A1")["CONSUMER_PHONE"]}
        res = TestClient(app).post("/api/customers", json=body)  # no lifespan: no real DB
        self.assertEqual(res.status_code, 409)
        self.assertEqual(res.json(), {"detail": "This phone number already belongs to another Residential customer",
                                      "fields": ["CONSUMER_PHONE"]})

    def test_subsidy_app_no_compares_upper_case(self):
        body = _body("Second", "B1").model_validate({**_body("Second", "B1").model_dump(), "SUBSIDY_APP_NO": "np-mhsed26-1"})
        with self.assertRaises(HTTPException):
            run(customers.create_customer(body, user=self.admin))

    def test_blank_values_never_clash(self):
        self._create(CONSUMER_APP_NO=None, SUBSIDY_APP_NO=None)
        run(customers.create_customer(_body("Third", "C1").model_copy(
            update={"CONSUMER_APP_NO": None, "SUBSIDY_APP_NO": None}), user=self.admin))
        self.assertEqual(len(self.db.customers.docs), 3)

    def test_update(self):
        second = self._create()["data"]
        # Saving a customer's own values back (the edit form sends every field) is fine.
        own = CustomerUpdate(**{k: second[k] for k in ("CONSUMER_NO", "CONSUMER_PHONE", "CONSUMER_AADHAR")})
        run(customers.update_customer(second["id"], own, user=self.admin))
        # Taking another customer's phone isn't.
        with self.assertRaises(HTTPException) as ctx:
            run(customers.update_customer(second["id"], CustomerUpdate(CONSUMER_PHONE=self.first["CONSUMER_PHONE"]),
                                          user=self.admin))
        self.assertEqual(ctx.exception.status_code, 409)

    def test_check_unique_endpoint(self):
        a1 = test_ids("A1")
        check = lambda field, value, exclude=None: run(customers.check_unique(  # noqa: E731
            field=field, value=value, exclude_id=exclude, _=None))["exists"]
        self.assertTrue(check("consumer_no", a1["CONSUMER_NO"]))
        self.assertTrue(check("phone", a1["CONSUMER_PHONE"]))
        self.assertTrue(check("aadhaar", " ".join([a1["CONSUMER_AADHAR"][i:i + 4] for i in (0, 4, 8)])))
        self.assertTrue(check("app_no", a1["CONSUMER_APP_NO"]))
        self.assertTrue(check("subsidy_app_no", "np-mhsed26-1"))
        self.assertFalse(check("phone", "9000000000"))
        self.assertFalse(check("phone", a1["CONSUMER_PHONE"], exclude=self.first["id"]))
        with self.assertRaises(HTTPException):
            check("name", "x")

    # ── the same person as Residential and as Commercial ─────────────────────

    def _person(self):
        a1 = test_ids("A1")
        return {f: a1[f] for f in ("CONSUMER_NO", "CONSUMER_PHONE", "CONSUMER_AADHAR")}

    def _update(self, cid, **fields):
        return run(customers.update_customer(cid, CustomerUpdate(**fields), user=self.admin))["data"]

    def test_same_person_once_per_type(self):
        self._create(**self._person(), INSTALLATION_TYPE="Commercial")
        for kind in ("Commercial", "Residential"):
            with self.assertRaises(customers.DuplicateFields) as ctx:
                run(customers.create_customer(_body("Third", "C1").model_copy(
                    update={**self._person(), "INSTALLATION_TYPE": kind}), user=self.admin))
            self.assertEqual(ctx.exception.fields, list(self._person()))
            self.assertIn(f"another {kind} customer", ctx.exception.detail)
        self.assertEqual(len(self.db.customers.docs), 2)

    def test_application_numbers_are_unique_across_types(self):
        with self.assertRaises(customers.DuplicateFields) as ctx:
            self._create(**self._person(), INSTALLATION_TYPE="Commercial",
                         CONSUMER_APP_NO=test_ids("A1")["CONSUMER_APP_NO"], SUBSIDY_APP_NO="NP-MHSED26-1")
        self.assertEqual(ctx.exception.fields, ["CONSUMER_APP_NO", "SUBSIDY_APP_NO"])
        self.assertEqual(ctx.exception.detail, "This application number and subsidy portal application number "
                                               "already belong to another customer")

    def test_mixed_clash_says_both(self):
        self.assertEqual(
            self._refused(CONSUMER_PHONE=test_ids("A1")["CONSUMER_PHONE"], SUBSIDY_APP_NO="NP-MHSED26-1"),
            "This phone number already belongs to another Residential customer. "
            "This subsidy portal application number already belongs to another customer")

    def test_blank_type_counts_as_residential(self):
        self.db.customers.docs[0]["INSTALLATION_TYPE"] = None
        self._refused(**self._person())
        self._create(**self._person(), INSTALLATION_TYPE="Commercial")

    def test_changing_the_type_checks_the_stored_numbers(self):
        second = self._create(**self._person(), INSTALLATION_TYPE="Commercial")["data"]
        with self.assertRaises(customers.DuplicateFields) as ctx:
            self._update(second["id"], INSTALLATION_TYPE="Residential")
        self.assertEqual(ctx.exception.fields, list(self._person()))
        # Other edits, and a type change nobody else is in the way of, go through.
        self._update(second["id"], CONSUMER_NAME="Second Shop")
        third = run(customers.create_customer(_body("Third", "C1"), user=self.admin))["data"]
        self.assertEqual(self._update(third["id"], INSTALLATION_TYPE="Commercial")["INSTALLATION_TYPE"], "Commercial")
        # A number alone is checked against the stored type.
        with self.assertRaises(customers.DuplicateFields):
            self._update(third["id"], CONSUMER_PHONE=second["CONSUMER_PHONE"])

    def test_check_unique_looks_at_the_type(self):
        a1 = test_ids("A1")
        check = lambda field, value, kind: run(customers.check_unique(  # noqa: E731
            field=field, value=value, exclude_id=None, installation_type=kind, _=None))["exists"]
        self.assertTrue(check("phone", a1["CONSUMER_PHONE"], "Residential"))
        self.assertFalse(check("phone", a1["CONSUMER_PHONE"], "Commercial"))
        self.assertTrue(check("app_no", a1["CONSUMER_APP_NO"], "Commercial"))

    def test_database_indexes(self):
        import mongomock
        from pymongo.errors import DuplicateKeyError
        col = mongomock.MongoClient().db.customers
        for coll, keys, opts in database.INDEXES:
            if coll == "customers" and opts.get("unique") and isinstance(keys, list):
                col.create_index(keys, **opts)
        person = self._person()
        col.insert_one({**person, "INSTALLATION_TYPE": "Residential"})
        col.insert_one({**person, "INSTALLATION_TYPE": "Commercial"})
        for f, v in person.items():
            with self.assertRaises(DuplicateKeyError):
                col.insert_one({f: v, "INSTALLATION_TYPE": "Commercial"})
        for f in person:   # the old one-per-number indexes go
            self.assertIn(("customers", f"{f}_1"), database.DROPPED_INDEXES)

    def test_old_index_that_cannot_be_dropped_is_reported(self):
        """Then the startup marker isn't saved, and the next start tries again."""
        class Coll:
            async def list_indexes(self):
                yield {"name": "CONSUMER_NO_1"}

            async def drop_index(self, name):
                raise RuntimeError("busy")

            async def count_documents(self, *a, **k):
                return 1

        class Db:
            activity_log = Coll()

            def __getitem__(self, name):
                return Coll()
        self.assertEqual(run(database._drop_retired(Db())), ["customers.CONSUMER_NO_1"])


class PortalLineTest(unittest.TestCase):
    """A consumer number on two customers: whose portal line is it?"""

    def match(self, lines, *people):
        from app.services.subsidy_check import match_all
        people = [{"CONSUMER_NO": "123456789012", **p} for p in people]
        lines = [{"consumer_no": "123456789012", "app_no": a} for a in lines]
        return [(c and c["_id"], how) for _, c, how in match_all(lines, people)]

    def test_application_number_then_residential(self):
        shop = {"_id": "shop", "INSTALLATION_TYPE": "Commercial", "SUBSIDY_APP_NO": "NP-2"}
        home = {"_id": "home", "INSTALLATION_TYPE": None, "SUBSIDY_APP_NO": "NP-1"}
        self.assertEqual(self.match(["NP-1", "NP-2"], shop, home), [("home", "consumer_no"), ("shop", "consumer_no")])
        self.assertEqual(self.match(["NP-9"], shop, home), [("home", "consumer_no")])
        # A Commercial one without its application number never takes the other's line.
        shop["SUBSIDY_APP_NO"] = None
        self.assertEqual(self.match(["NP-1", "NP-2"], shop, home), [("home", "consumer_no"), ("home", "second")])

    def test_only_one_customer_as_before(self):
        self.assertEqual(self.match(["NP-9"], {"_id": "shop", "INSTALLATION_TYPE": "Commercial"}),
                         [("shop", "consumer_no")])

    def test_mark_portal_found_script(self):
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
        import mark_portal_found
        home = {"_id": 1, "CONSUMER_NO": "123456789012"}
        shop = {"_id": 2, "CONSUMER_NO": "123456789012", "INSTALLATION_TYPE": "Commercial"}
        res = mark_portal_found.match([{"consumer_no": "123456789012", "app_no": "NP-1"},
                                       {"consumer_no": "999999999999", "app_no": "NP-3"}], [shop, home])
        self.assertEqual((res["found"], res["missing"], len(res["portal_only"])), ([home], [shop], 1))


if __name__ == "__main__":
    unittest.main()
