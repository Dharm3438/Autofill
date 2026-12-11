"""
Zone (U / R1 / R2…), the compulsory system type, phase, district, city and
DISCOM office, and how they print on the Customer Details sheet. Run from backend/:

    python -m unittest tests.test_zone -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

import fitz  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from app.core import database  # noqa: E402
from app.models.customer import CustomerCreate, CustomerUpdate, missing_required_fields  # noqa: E402
from app.routers import customers  # noqa: E402
from app.services.customer_sheet import build_customer_details_pdf  # noqa: E402
from test_permissions import _body, make_user, run, seeded_db  # noqa: E402


class ZoneModelTest(unittest.TestCase):
    def test_zone_is_tidied_and_optional(self):
        self.assertEqual(CustomerCreate(ZONE="  r1 ").ZONE, "R1")
        self.assertEqual(CustomerCreate(ZONE="urban").ZONE, "URBAN")
        self.assertIsNone(CustomerCreate(ZONE="  ").ZONE)
        self.assertNotIn("Zone", missing_required_fields({}))

    def test_zone_too_long_is_refused(self):
        with self.assertRaises(ValidationError):
            CustomerCreate(ZONE="X" * 21)

    def test_type_phase_and_place_are_required(self):
        missing = missing_required_fields({})
        for label in ("Residential / Commercial", "Phase", "Installation District",
                      "Installation City", "DISCOM Registered Office"):
            self.assertIn(label, missing)


class ZoneRouterTest(unittest.TestCase):
    def setUp(self):
        self.db = seeded_db()
        database.db = self.db
        self.admin = make_user("admin")

    def test_create_without_phase_is_refused(self):
        with self.assertRaises(HTTPException) as ctx:
            run(customers.create_customer(_body("A", "Z1").model_copy(update={"PHASE": None}), user=self.admin))
        self.assertEqual(ctx.exception.status_code, 422)
        self.assertIn("Phase", ctx.exception.detail)

    def test_edit_cannot_blank_the_district(self):
        c = run(customers.create_customer(_body("A", "Z2"), user=self.admin))["data"]
        with self.assertRaises(HTTPException) as ctx:
            run(customers.update_customer(c["id"], CustomerUpdate(INSTALLATION_DISTRICT=""), user=self.admin))
        self.assertEqual(ctx.exception.status_code, 422)

    def test_saved_zones_are_suggested(self):
        self.assertEqual(run(customers.zone_suggestions(_=self.admin))["data"], ["U", "R1", "R2"])
        run(customers.create_customer(_body("A", "Z3").model_copy(update={"ZONE": "R3"}), user=self.admin))
        run(customers.create_customer(_body("B", "Z4").model_copy(update={"ZONE": "R1"}), user=self.admin))
        self.assertEqual(run(customers.zone_suggestions(_=self.admin))["data"], ["U", "R1", "R2", "R3"])


class SheetTest(unittest.TestCase):
    def text(self, customer):
        doc = fitz.open(stream=build_customer_details_pdf(customer), filetype="pdf")
        return doc[0].get_text()

    def test_zone_and_system_type_print(self):
        t = self.text({"CONSUMER_NO": "123456789012", "ZONE": "R1",
                       "INSTALLATION_TYPE": "Residential", "PHASE": "Single Phase"})
        self.assertIn("123456789012", t)
        self.assertIn("Zone:", t)
        self.assertIn("R1", t)
        self.assertIn("Residential - Single Phase", t)

    def test_zone_label_prints_even_when_blank(self):
        t = self.text({"CONSUMER_NO": "123456789012", "INSTALLATION_TYPE": "Commercial"})
        self.assertIn("Zone:", t)
        self.assertIn("Commercial", t)
        self.assertNotIn(" - ", t)


if __name__ == "__main__":
    unittest.main()
