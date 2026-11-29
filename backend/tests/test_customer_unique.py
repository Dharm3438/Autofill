"""
Consumer no, phone, Aadhaar, application no and subsidy portal application no
are unique across customers. Run from backend/:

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
                         "This consumer number already belongs to another customer")
        self.assertEqual(self._refused(CONSUMER_PHONE=a1["CONSUMER_PHONE"]),
                         "This phone number already belongs to another customer")
        self.assertEqual(self._refused(CONSUMER_AADHAR=a1["CONSUMER_AADHAR"]),
                         "This Aadhaar number already belongs to another customer")
        self.assertEqual(self._refused(CONSUMER_APP_NO=a1["CONSUMER_APP_NO"]),
                         "This application number already belongs to another customer")
        self.assertEqual(self._refused(SUBSIDY_APP_NO="NP-MHSED26-1"),
                         "This subsidy portal application number already belongs to another customer")
        self.assertEqual(len(self.db.customers.docs), 1)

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


if __name__ == "__main__":
    unittest.main()
