"""Tax invoices: GST worked backwards, the typed invoice number, saving, marks, access.
Run from backend/:

    python -m unittest discover -s tests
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
from app.core.localtime import local_today  # noqa: E402
from app.core.permissions import P  # noqa: E402
from bson import ObjectId  # noqa: E402
from app.services.receipts import fy_label  # noqa: E402
from app.models.invoice import InvoiceIn, default_lines, invoice_totals, line_tax  # noqa: E402
from app.routers import installations, invoices  # noqa: E402
from app.routers.customers import customer_to_out  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402

TODAY = local_today().isoformat()


class TaxMathsTest(unittest.TestCase):
    def test_gst_is_worked_backwards_and_adds_up(self):
        t = line_tax(103950, 5)            # 99,000 + 5%
        self.assertEqual(t["taxable"], 9900000)
        self.assertEqual(t["tax"], 495000)
        self.assertEqual(t["cgst"] + t["sgst"], t["tax"])
        t = line_tax(17700, 18)            # 15,000 + 18%
        self.assertEqual((t["taxable"], t["tax"]), (1500000, 270000))

    def test_odd_amounts_still_add_up_to_the_paisa(self):
        for amount in (1, 7, 99999, 123457):
            for rate in (0, 5, 12, 18, 28):
                t = line_tax(amount, rate)
                self.assertEqual(t["taxable"] + t["tax"], amount * 100)
                self.assertLessEqual(abs(t["cgst"] - t["sgst"]), 1)

    def test_summary_per_rate(self):
        s = invoice_totals([{"amount": 103950, "gst_rate": 5}, {"amount": 17700, "gst_rate": 18},
                            {"amount": 21000, "gst_rate": 5}])
        self.assertEqual(list(s["by_rate"]), [5, 18])
        self.assertEqual(s["taxable"] + s["tax"], (103950 + 17700 + 21000) * 100)

    def test_default_lines_are_two_and_split_70_30(self):
        c = {"SOLAR_CAPACITY": 3.3, "PANEL_COMPANY": "WAAREE", "PANEL_WATT": 550, "NO_OF_PANEL": 6,
             "INVERTER_MAKE": "UTL", "INVERTER_CAPACITY": 3.6, "INVERTER_SR_NO": "S3A1",
             "INVERTER_GUARANTEE": 10, "PANEL_GUARANTEE": 30}
        lines = default_lines(c, 180450, ["P1", "P2"])
        self.assertEqual([l["key"] for l in lines], ["kit", "install"])       # two rows only
        self.assertEqual([l["description"] for l in lines],
                         ["Solar Power Generation System", "Solar Panel Installation"])
        self.assertEqual([l["hsn"] for l in lines], ["854143", "995461"])
        self.assertEqual(lines[0]["amount"], 126315)                          # 70% of 180450
        self.assertEqual(sum(l["amount"] for l in lines), 180450)
        self.assertEqual([l["gst_rate"] for l in lines], [5, 18])
        self.assertEqual(lines[0]["details"], [
            "UTL Inverter - 3.6 kW", "S3A1", "10 Years performance warranty",
            "WAAREE Panel - 550 W x 6 Nos", "30 Years performance warranty"])
        self.assertEqual(lines[0]["serials"], ["P1", "P2"])
        self.assertEqual(lines[1]["details"], [])

    def test_missing_serials_and_details_still_make_a_valid_invoice(self):
        lines = default_lines({}, 100000)
        self.assertEqual(lines[0]["details"], [])
        self.assertEqual(lines[0]["serials"], [])
        self.assertEqual(sum(l["amount"] for l in lines), 100000)
        # inverter without a serial, panel without a warranty
        only = default_lines({"INVERTER_MAKE": "UTL", "INVERTER_CAPACITY": 3, "INVERTER_GUARANTEE": 1,
                              "PANEL_COMPANY": "X", "PANEL_WATT": 540}, 1000)[0]["details"]
        self.assertEqual(only, ["UTL Inverter - 3 kW", "1 Year performance warranty", "X Panel - 540 W"])
        self.assertEqual(sum(l["amount"] for l in default_lines({}, 0)), 0)
        self.assertEqual(sum(l["amount"] for l in default_lines({}, 99999)), 99999)

    def test_serials_are_cleaned(self):
        from app.models.invoice import InvoiceLine
        l = InvoiceLine(description="x", qty=1, amount=1, gst_rate=5, serials="A1, a1;B2\nC3  ")
        self.assertEqual(l.serials, ["A1", "B2", "C3"])


def _body(total=180000, **kw):
    lines = kw.pop("lines", None) or [
        {"key": "kit", "description": "Solar Power Generation System", "qty": 1, "unit": "Set", "hsn": "854143",
         "amount": total - 20000, "gst_rate": 5, "details": ["UTL Inverter - 3 kW"], "serials": ["A1", "A2"]},
        {"key": "install", "description": "Solar Panel Installation", "qty": 1, "unit": "Job", "hsn": "995461",
         "amount": 20000, "gst_rate": 18},
    ]
    return InvoiceIn(invoice_no=kw.pop("invoice_no", None), date=kw.pop("date", TODAY),
                     total=total, lines=lines, **kw)


class ValidationTest(unittest.TestCase):
    def test_lines_must_add_up_to_the_total(self):
        with self.assertRaises(ValidationError):
            _body(total=180000, lines=[{"description": "x", "qty": 1, "amount": 100, "gst_rate": 5}])

    def test_only_known_gst_rates(self):
        with self.assertRaises(ValidationError):
            _body(total=100, lines=[{"description": "x", "qty": 1, "amount": 100, "gst_rate": 7}])

    def test_invoice_number_is_optional_in_the_request(self):
        self.assertIsNone(_body(invoice_no=None).invoice_no)
        for bad in ("INV#1", "/starts-with-slash", "x" * 41):
            with self.assertRaises(ValidationError, msg=repr(bad)):
                _body(invoice_no=bad)

    def test_customer_gstin_format(self):
        self.assertEqual(_body(customer_gstin="27abcde1234f1z5").customer_gstin, "27ABCDE1234F1Z5")
        with self.assertRaises(ValidationError):
            _body(customer_gstin="12345")


@unittest.skipIf(mongomock is None, "pip install mongomock")
class SaveTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "counters": _Coll(self.raw.counters),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        self.admin = make_user("admin")
        self.id = str(self.raw.customers.insert_one({
            "CONSUMER_NAME": "Amit", "SYSTEM_COST": 180000, "AGREEMENT_SYSTEM_COST": 195000,
            "received_payments": [{"amount": 50000, "date": "2026-11-05"}],
        }).inserted_id)

    def save(self, body, user=None):
        return run(invoices.save_invoice(self.id, body, user=user or self.admin))["data"]

    def test_draft_uses_the_agreement_cost(self):
        d = run(invoices.get_invoice(self.id, _=self.admin))["data"]
        self.assertIsNone(d["invoice"])
        self.assertTrue(d["draft"]["invoice_no"].endswith("/5000"))      # automatic
        self.assertEqual(d["draft"]["total"], 195000)
        self.assertEqual(d["draft"]["total_source"], "agreement")
        self.assertEqual(sum(l["amount"] for l in d["draft"]["lines"]), 195000)
        self.assertEqual(d["received"], 50000)

    def test_numbers_are_automatic_from_5000_and_never_change(self):
        d = run(invoices.get_invoice(self.id, _=self.admin))["data"]
        self.assertEqual(d["draft"]["invoice_no"], f"INV/{fy_label(local_today())}/5000")   # a preview
        fy = fy_label(local_today())
        d = self.save(_body(invoice_no="INV/typed/1"))           # a typed number is ignored
        inv = d["invoice"]
        self.assertEqual(inv["invoice_no"], f"INV/{fy}/5000")
        self.assertEqual(d["totals"]["taxable"] + d["totals"]["tax"], 180000 * 100)
        # Editing keeps the number, and uses up no new one.
        d = self.save(_body(total=190000, base_updated_at=inv["updated_at"]))
        self.assertEqual(d["invoice"]["invoice_no"], f"INV/{fy}/5000")
        self.assertEqual(d["invoice"]["total"], 190000)
        other = str(self.raw.customers.insert_one({"CONSUMER_NAME": "B"}).inserted_id)
        d = run(invoices.save_invoice(other, _body(), user=self.admin))["data"]
        self.assertEqual(d["invoice"]["invoice_no"], f"INV/{fy}/5001")
        preview = run(invoices.get_invoice(str(self.raw.customers.insert_one({"CONSUMER_NAME": "C"}).inserted_id),
                                           _=self.admin))["data"]
        self.assertEqual(preview["draft"]["invoice_no"], f"INV/{fy}/5002")

    def test_a_hand_typed_number_in_the_way_is_skipped(self):
        fy = fy_label(local_today())
        self.raw.customers.insert_one({"CONSUMER_NAME": "Old", "invoice": {"invoice_no": f"INV/{fy}/5000"}})
        d = self.save(_body())
        self.assertEqual(d["invoice"]["invoice_no"], f"INV/{fy}/5001")

    def test_old_invoices_keep_their_typed_number(self):
        self.raw.customers.update_one({"_id": ObjectId(self.id)}, {"$set": {"invoice": {
            "invoice_no": "RA-112", "date": TODAY, "total": 180000, "updated_at": "t0",
            "lines": [{"description": "Solar PV", "qty": 1, "amount": 180000, "gst_rate": 5}]}}})
        d = self.save(_body(base_updated_at="t0"))
        self.assertEqual(d["invoice"]["invoice_no"], "RA-112")

    def test_draft_serials_follow_the_bank_documents_order(self):
        def draft(**fields):
            self.raw.customers.update_one({"_id": ObjectId(self.id)}, {"$set": {"NO_OF_PANEL": 2, **fields}})
            return run(invoices.get_invoice(self.id, _=self.admin))["data"]["draft"]["lines"][0]["serials"]
        self.assertEqual(draft(site_panel_serials=["S1", "S2"]), ["S1", "S2"])
        # A label photo still to be read: the site list isn't complete.
        slots = [{"value": "S1"}, {"value": None}]
        self.assertEqual(draft(site_panel_serials=["S1"], site={"panels": {"serials": slots}},
                               dcr={"serials": ["D1"]}), ["D1"])
        self.assertEqual(draft(site_panel_serials=["S1", "S2"], dcr={"serials": ["D1", "D2"]}), ["D1", "D2"])

    def test_a_stale_form_is_refused(self):
        self.save(_body())
        with self.assertRaises(HTTPException) as ctx:
            self.save(_body(total=150000))          # opened before the first save
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertEqual(self.raw.customers.find_one()["invoice"]["total"], 180000)

    def test_invoice_date_cannot_be_in_the_future(self):
        with self.assertRaises(HTTPException) as ctx:
            self.save(_body(date="2999-01-01"))
        self.assertEqual(ctx.exception.status_code, 422)

    def test_marks(self):
        with self.assertRaises(HTTPException):
            run(invoices.mark_invoice(self.id, invoices.InvoiceMark(what="printed"), user=self.admin))
        self.save(_body())
        d = run(invoices.mark_invoice(self.id, invoices.InvoiceMark(what="printed"), user=self.admin))["data"]
        self.assertTrue(d["invoice"]["printed_at"])
        self.assertIsNone(d["invoice"]["sent_at"])

    def test_payment_card_summary_only_for_invoice_users(self):
        self.save(_body())
        d = run(installations.get_installation(self.id, user=self.admin))["data"]
        self.assertTrue(d["invoice"]["invoice_no"].startswith("INV/"))
        staff = run(installations.get_installation(self.id, user=make_user("installation")))["data"]
        self.assertNotIn("invoice", staff)

    def test_customer_answers_leave_it_out_for_others(self):
        self.save(_body())
        c = self.raw.customers.find_one()
        self.assertIn("invoice", customer_to_out(c, self.admin))
        self.assertNotIn("invoice", customer_to_out(c, make_user("documents")))


class AccessTest(unittest.TestCase):
    def test_every_invoice_route_is_admin_only(self):
        for route in invoices.router.routes:
            perms = set()
            for dep in route.dependant.dependencies:
                perms |= set(getattr(dep.call, "__required_permissions__", ()))
            self.assertEqual(perms, {P.INVOICES_MANAGE}, route.path)
        for role in ("installation", "documents", "data_entry", "dealer"):
            from app.core.permissions import user_permissions
            self.assertNotIn(P.INVOICES_MANAGE, user_permissions(make_user(role)))


if __name__ == "__main__":
    unittest.main()
