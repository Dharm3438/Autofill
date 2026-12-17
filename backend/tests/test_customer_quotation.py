"""
A customer's quotation (bank loans): built from the customer record for the
document Download, never saved, no date. Run from backend/:

    python -m unittest discover -s tests -p test_customer_quotation.py -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

from app.models.quotation import DEFAULT_PANEL_TYPE, FIXED_HEADER, customer_quotation  # noqa: E402

CUSTOMER = {
    "CONSUMER_NAME": "Ramesh Patil", "CONSUMER_ADDRESS": "At Post Waghli", "PIN_CODE": "424101",
    "CONSUMER_PHONE": "9876543210", "SOLAR_CAPACITY": 3.3, "INSTALLATION_TYPE": "Residential",
    "PHASE": "Single Phase", "INVERTER_MAKE": "UTL", "INVERTER_CAPACITY": 3.0, "INVERTER_GUARANTEE": 10,
    "PANEL_COMPANY": "Waaree", "PANEL_WATT": 550, "NO_OF_PANEL": 6, "PANEL_GUARANTEE": 30,
    "SYSTEM_COST": 200000, "AGREEMENT_SYSTEM_COST": 150000,
}


class CustomerQuotationTest(unittest.TestCase):
    def test_fields_from_the_customer(self):
        q = customer_quotation(CUSTOMER)
        self.assertIsNone(q["date"])
        self.assertEqual(q["total_pay"], 200000)            # SYSTEM_COST, never the agreement cost
        self.assertEqual(q["subsidy"], 78000)               # 3 kW and above
        self.assertEqual(q["price_after_subsidy"], 122000)
        self.assertEqual(q["monthly_units"], 396)           # 3.3 × 120
        self.assertEqual(q["panel_type"], DEFAULT_PANEL_TYPE)
        self.assertEqual(q["address"], "At Post Waghli - 424101")
        self.assertEqual((q["inverter_warranty"], q["panel_warranty"]), ("10 YEAR", "30 YEAR"))
        self.assertEqual(q["cable_size"], "2.5 sq mm")
        for k, v in FIXED_HEADER.items():
            self.assertEqual(q[k], v)

    def test_commercial_has_no_subsidy_and_portal_amount_wins(self):
        self.assertEqual(customer_quotation({**CUSTOMER, "INSTALLATION_TYPE": "Commercial"})["subsidy"], 0)
        self.assertEqual(customer_quotation({**CUSTOMER, "portal": {"subsidy_amount": 60000}})["subsidy"], 60000)

    def test_missing_details_say_why(self):
        q = customer_quotation({**CUSTOMER, "SYSTEM_COST": None, "PANEL_WATT": None})
        self.assertEqual(set(q), {"missing"})
        self.assertIn("System Cost", q["missing"])
        self.assertIn("Panel Watt", q["missing"])

    def test_pin_not_doubled(self):
        q = customer_quotation({**CUSTOMER, "CONSUMER_ADDRESS": "Chalisgaon 424101"})
        self.assertEqual(q["address"], "Chalisgaon 424101")


if __name__ == "__main__":
    unittest.main()
