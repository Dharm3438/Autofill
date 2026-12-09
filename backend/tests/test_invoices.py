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

    def test_default_lines_split_the_total_exactly(self):
        c = {"SOLAR_CAPACITY": 3.3, "PANEL_COMPANY": "WAAREE", "PANEL_WATT": 550, "NO_OF_PANEL": 6,
             "INVERTER_MAKE": "SOLIS", "INVERTER_CAPACITY": 3, "INVERTER_SR_NO": "S3A1",
             "INVERTER_GUARANTEE": 10, "PANEL_GUARANTEE": 30}
        lines = default_lines(c, 180450)
        self.assertEqual(sum(l["amount"] for l in lines), 180450)
        self.assertEqual([l["key"] for l in lines], ["kit", "bos"])     # two rows only
        self.assertEqual(lines[0]["amount"], 126300)                    # 70%, to Rs 100
        self.assertEqual([l["gst_rate"] for l in lines], [5, 18])
        self.assertIn("WAAREE 550 Wp DCR x 6", lines[0]["description"])
        self.assertIn("SOLIS 3 kW", lines[0]["description"])
        self.assertIn("S3A1", lines[0]["note"])
        self.assertIn("installation", lines[1]["note"])
        self.assertTrue(all(len(l["description"]) <= 160 for l in default_lines({"PANEL_COMPANY": "X" * 200}, 1)))
        self.assertEqual(sum(l["amount"] for l in default_lines({}, 0)), 0)


def _body(total=180000, **kw):
    lines = kw.pop("lines", None) or [
        {"description": "Solar PV modules", "qty": 6, "unit": "Nos", "hsn": "8541 43", "amount": total - 20000, "gst_rate": 5},
        {"description": "Installation", "qty": 1, "unit": "Job", "hsn": "9954", "amount": 20000, "gst_rate": 18},
    ]
    return InvoiceIn(invoice_no=kw.pop("invoice_no", "INV/26-27/0001"), date=kw.pop("date", TODAY),
                     total=total, lines=lines, **kw)


class ValidationTest(unittest.TestCase):
    def test_lines_must_add_up_to_the_total(self):
        with self.assertRaises(ValidationError):
            _body(total=180000, lines=[{"description": "x", "qty": 1, "amount": 100, "gst_rate": 5}])

    def test_only_known_gst_rates(self):
        with self.assertRaises(ValidationError):
            _body(total=100, lines=[{"description": "x", "qty": 1, "amount": 100, "gst_rate": 7}])

    def test_invoice_number_is_required(self):
        for bad in (None, "", "   ", "INV#1", "/starts-with-slash", "x" * 41):
            with self.assertRaises(ValidationError, msg=repr(bad)):
                _body(invoice_no=bad)
        self.assertEqual(_body(invoice_no="  RA/26-27   0012 ").invoice_no, "RA/26-27 0012")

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
        self.assertIsNone(d["draft"]["invoice_no"])      # the admin types it
        self.assertEqual(d["draft"]["total"], 195000)
        self.assertEqual(d["draft"]["total_source"], "agreement")
        self.assertEqual(sum(l["amount"] for l in d["draft"]["lines"]), 195000)
        self.assertEqual(d["received"], 50000)

    def test_the_typed_number_is_saved_and_can_be_changed(self):
        d = self.save(_body(invoice_no="INV/26-27/0042"))
        inv = d["invoice"]
        self.assertEqual(inv["invoice_no"], "INV/26-27/0042")
        self.assertIsNone(d["draft"])
        self.assertEqual(d["totals"]["taxable"] + d["totals"]["tax"], 180000 * 100)
        d = self.save(_body(invoice_no="INV/26-27/0043", total=190000, base_updated_at=inv["updated_at"]))
        self.assertEqual(d["invoice"]["invoice_no"], "INV/26-27/0043")
        self.assertEqual(d["invoice"]["total"], 190000)
        # Re-saving with its own number is fine.
        self.save(_body(invoice_no="INV/26-27/0043", base_updated_at=d["invoice"]["updated_at"]))

    def test_a_number_used_for_another_customer_is_refused(self):
        self.save(_body(invoice_no="INV/26-27/0001"))
        other = str(self.raw.customers.insert_one({"CONSUMER_NAME": "B"}).inserted_id)
        for taken in ("INV/26-27/0001", "inv/26-27/0001"):
            with self.assertRaises(HTTPException) as ctx:
                run(invoices.save_invoice(other, _body(invoice_no=taken), user=self.admin))
            self.assertEqual(ctx.exception.status_code, 409)
        self.assertNotIn("invoice", self.raw.customers.find_one({"CONSUMER_NAME": "B"}))
        d = run(invoices.save_invoice(other, _body(invoice_no="INV/26-27/0002"), user=self.admin))["data"]
        self.assertEqual(d["invoice"]["invoice_no"], "INV/26-27/0002")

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
        self.assertEqual(d["invoice"]["invoice_no"], "INV/26-27/0001")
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
