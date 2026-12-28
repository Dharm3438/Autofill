"""Panel serial numbers read from the government DCR PDF, and the bank letter's
data. Run from backend/:

    python -m unittest discover -s tests
"""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

import fitz  # noqa: E402

from app.core import database  # noqa: E402
from app.routers import bank_letter, uploads  # noqa: E402
from app.services import activity, compress, storage  # noqa: E402
from app.services.dcr_extract import clean_serials, dcr_warnings, extract_dcr, extract_from_text  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402

SERIALS = ["WS07269074010932", "WS07269074036570", "WS09269076851608",
           "WS09269076851647", "WS09269076851673", "WS09269076852911"]

# Laid out like the portal's DCR: the summary on page 1, the totals and the
# "Panel Sr Numbers" list on page 2, the serials again in the warranty table.
PAGES = [
    "DCR Certificate Number : 1111-2222-3333-4444 (B2C) Revision : 00\nDate :\n23-Oct-2026\n"
    "Application Number # NP-MHSED26-10000001\n"
    "Solar Module Manufactured By : Waaree Energies  LimitedAddress : Survey No. 1, Gujarat\n",
    "Invoice / E-Way Ref\nDate\nKW (Kilowatt)\nQuantity\n898\n23-Oct-2026\n3.24\n6\n"
    "BI-55-540(DCR) (Wp : 540, Efficiency : 20.98, Cell Technology : Mono Perc)\n"
    "Panel Sr Numbers\n" + "\n".join(f"{s} (540 Wp)" for s in SERIALS) + "\nPrinted on : 23-Oct-2026 09:53\n2/5\n",
    "Section C - Module Details\n" + "\n".join(f"{s}\nBI-55-540(DCR)\n540\nMono Perc" for s in SERIALS),
    "Section D -  Warranty Terms\nWarranty Type\nManufacturer Offered Period\n"
    "Product / Workmanship Warranty\n10 years\n23-Oct-2026\nPower Output / Performance Warranty\n30 years\n",
]


def make_dcr(pages=PAGES) -> bytes:
    doc = fitz.open()
    for text in pages:
        page = doc.new_page()
        page.insert_text((40, 60), text, fontsize=8)
    return doc.tobytes()


class ExtractTest(unittest.TestCase):
    def test_reads_serials_once_in_order_and_the_checks(self):
        info = extract_dcr(make_dcr())
        self.assertEqual(info["serials"], SERIALS)
        self.assertEqual(info["certificate_no"], "1111-2222-3333-4444")
        self.assertEqual(info["app_no"], "NP-MHSED26-10000001")
        self.assertEqual(info["quantity"], 6)
        self.assertEqual(info["kw"], 3.24)
        self.assertEqual(info["panel_wp"], [540])
        self.assertEqual(info["cell_technology"], "Mono Perc")
        self.assertEqual(info["module_maker"], "Waaree Energies Limited")
        # Section D of the warranty certificate (for the guarantee certificate).
        self.assertEqual(info["product_warranty_years"], 10)
        self.assertEqual(info["performance_warranty_years"], 30)

    def test_returned_panels_are_not_this_customers(self):
        """"Panel Sr Numbers Return" lists panels sent back: they get fitted at
        another customer's, whose list must be able to take them."""
        back = "WS09269076859999"
        page = PAGES[1].replace("\nPrinted on", "\nDCR Return\nItem Description\nQuantity\nKW\nBI-55-540\n1\n0.54\n"
                                                f"Panel Sr Numbers Return\n{back} (540 Wp)\nPrinted on")
        # At the end of the DCR, and with the warranty certificate after it.
        for pages in ([PAGES[0], page], [PAGES[0], page, *PAGES[2:]]):
            info = extract_dcr(make_dcr(pages))
            self.assertEqual(info["serials"], SERIALS)
            self.assertEqual(info["returned"], [back])
            self.assertEqual(info["quantity"], 6)
        # A list after the returned one still counts.
        more = extract_from_text(f"Panel Sr Numbers Return\n{back} (540 Wp)\nPanel Sr Numbers\n{SERIALS[0]} (540 Wp)")
        self.assertEqual((more["serials"], more["returned"]), ([SERIALS[0]], [back]))
        self.assertEqual(extract_from_text(PAGES[1])["returned"], [])

    def test_serials_on_any_page_and_more_of_them(self):
        many = [f"WS0926907685{n:04d}" for n in range(14)]
        info = extract_dcr(make_dcr(["cover page", "Panel Sr Numbers\n" + "\n".join(many[:9]),
                                     "\n".join(many[9:])]))
        self.assertEqual(info["serials"], many)

    def test_serials_with_letters_and_digits_mixed(self):
        # UTL / Fujiyama DCR: serials like "UMHDB10FJZ600B029643", three to a
        # line in the list, in another order in the warranty table.
        utl = ["UMHDB10FJZ600B029643", "UMHDB10FJZ600B029907", "UMHDB10FJZ600B029913",
               "UMHDB10FJZ600B029919", "UMHDB10FJZ600B029935", "UMHDB10FJZ600B029961"]
        listed = " ".join(f"{s} (600 Wp)" for s in utl[:3]) + "\n" + " ".join(f"{s} (600 Wp)" for s in utl[3:])
        info = extract_dcr(make_dcr([
            "Invoice / E-Way Ref\nDate\nKW (Kilowatt)\nQuantity\n992\n12-Dec-2026\n3.60\n6\n"
            "UTL600-156BM (Wp : 600, Efficiency : 23.26, Cell Technology : Mono Perc)\n"
            "Cell Model : UT-182M, Cell Technology : Mono Perc, Wp : 7.69\n"
            "Panel Sr Numbers\n" + listed + "\nPrinted on : 12-Dec-2026 11:18\n2/5\n",
            "Section C - Module Details\n" + "\n".join(f"{s}\nUTL600-156BM\n600\nMono Perc"
                                                     for s in reversed(utl)),
        ]))
        self.assertEqual(info["serials"], utl)
        self.assertEqual(info["panel_wp"], [600])
        self.assertEqual(info["quantity"], 6)
        self.assertEqual(dcr_warnings(info, {"NO_OF_PANEL": 6, "PANEL_WATT": 600}), [])

    def test_unreadable_pdf(self):
        with self.assertRaises(ValueError):
            extract_dcr(b"%PDF-1.4 broken")

    def test_other_numbers_are_not_serials(self):
        info = extract_from_text("GST: 27CKFPK3379F1ZZ PAN CKFPK3379F 2376-0728-7220-9486 9975701977 NP-MHSED26-15692193")
        self.assertEqual(info["serials"], [])

    def test_warnings(self):
        info = extract_from_text(PAGES[0] + PAGES[1])
        customer = {"NO_OF_PANEL": 6, "PANEL_WATT": 540, "SUBSIDY_APP_NO": "NP-MHSED26-10000001"}
        self.assertEqual(dcr_warnings(info, customer), [])
        bad = dcr_warnings({**info, "serials": SERIALS[:5] + ["WS0926907685218"]},
                           {"NO_OF_PANEL": 7, "PANEL_WATT": 550, "SUBSIDY_APP_NO": "NP-MHSED26-99999999"})
        text = " ".join(bad)
        self.assertIn("different length", text)
        self.assertIn("customer has 7 panels", text)
        self.assertIn("NP-MHSED26-99999999", text)
        self.assertIn("550 W", text)
        self.assertTrue(dcr_warnings({"serials": []}, {}))

    def test_clean_typed_serials(self):
        self.assertEqual(clean_serials("ws0926 9076851608, WS1\nws1;  "), ["WS0926", "9076851608", "WS1"])
        self.assertEqual(clean_serials(["ws-1", "WS1", ""]), ["WS1"])


@unittest.skipIf(mongomock is None, "pip install mongomock")
class BankLetterRoutesTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {"customers": _Coll(self.raw.customers)})()
        self.admin = make_user("admin")
        self.id = str(self.raw.customers.insert_one({
            "CONSUMER_NAME": "Asha Patil", "BANK_LOAN": "Bajaj Finance", "NO_OF_PANEL": 6,
            "PANEL_WATT": 540, "SUBSIDY_APP_NO": "NP-MHSED26-10000001", "PIN_CODE": "424101",
        }).inserted_id)
        self.patches = [
            mock.patch.object(storage, "upload_bytes", lambda *a, **k: None),
            mock.patch.object(storage, "delete_keys", lambda *a, **k: None),
            mock.patch.object(compress, "fit_pdf_under", lambda raw, limit: raw),
            mock.patch.object(activity, "record", mock.AsyncMock()),
        ]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()

    def upload(self, pdf):
        file = mock.Mock()
        file.read = mock.AsyncMock(return_value=pdf)
        return run(uploads.upload_dcr(self.id, file, user=self.admin))

    def letter(self):
        return run(bank_letter.get_letter(self.id))["data"]

    def test_upload_reads_serials_for_the_letter(self):
        res = self.upload(make_dcr())
        self.assertEqual(res["data"]["serials"], SERIALS)
        self.assertEqual(res["data"]["warnings"], [])
        self.assertIn("6 panel serial numbers read", res["message"])
        data = self.letter()
        self.assertTrue(data["is_bajaj"])
        self.assertEqual(data["serials"], SERIALS)
        self.assertEqual(data["serials_source"], "dcr")
        self.assertEqual(data["dcr"]["certificate_no"], "1111-2222-3333-4444")
        self.assertEqual(data["PIN_CODE"], "424101")
        self.assertEqual(data["dcr"]["product_warranty_years"], 10)
        self.assertIn("INVERTER_GUARANTEE", data)

    def test_unreadable_dcr_still_uploads(self):
        res = self.upload(b"%PDF-1.4 not really")
        self.assertTrue(res["success"])
        self.assertEqual(res["data"]["serials"], [])
        self.assertTrue(res["data"]["warnings"])

    def test_typed_serials_win_and_survive_dcr_removal(self):
        self.upload(make_dcr())
        body = bank_letter.SerialsIn(serials="ws07269074010932\nWS1234567890123")
        data = run(bank_letter.save_serials(self.id, body, user=self.admin))["data"]
        self.assertEqual(data["serials"], ["WS07269074010932", "WS1234567890123"])
        self.assertEqual(data["serials_source"], "manual")
        run(uploads.delete_upload(self.id, "dcr", user=self.admin))
        self.assertEqual(self.letter()["serials_source"], "manual")
        # A new DCR reads them afresh.
        self.upload(make_dcr())
        self.assertEqual(self.letter()["serials"], SERIALS)
        self.assertEqual(self.letter()["serials_source"], "dcr")

    def test_removing_the_dcr_removes_what_it_read(self):
        self.upload(make_dcr())
        run(uploads.delete_upload(self.id, "dcr", user=self.admin))
        self.assertEqual(self.letter()["serials"], [])

    def test_portal_serials_when_there_is_no_dcr(self):
        self.raw.customers.update_one({}, {"$set": {"portal": {"panel_serials": SERIALS[:2]}}})
        data = self.letter()
        self.assertEqual(data["serials"], SERIALS[:2])
        self.assertEqual(data["serials_source"], "portal")


if __name__ == "__main__":
    unittest.main()
