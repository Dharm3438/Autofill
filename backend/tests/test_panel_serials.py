"""Which panel serials print on the bank documents and the invoice (typed, DCR,
site link, portal). Run from backend/:  python -m unittest discover -s tests
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

from bson import ObjectId  # noqa: E402

from app.routers.bank_letter import letter_data  # noqa: E402
from app.services.panel_serials import inverter_note, pick_panel_serials, serial_warnings  # noqa: E402

A = ["WS1000000001", "WS1000000002", "WS1000000003"]
B = ["WS1000000001", "WS1000000002", "WS1000000009"]


def customer(site=None, unread=0, dcr=None, portal=None, **extra):
    c = {"_id": ObjectId(), "NO_OF_PANEL": 3, **extra}
    if site is not None:
        c["site_panel_serials"] = site
        c["site"] = {"panels": {"worker": "Test Worker", "work_day": "2026-12-01",
                                "serials": [{"value": v} for v in site] + [{"value": None}] * unread}}
    if dcr is not None:
        c["dcr"] = {"serials": dcr}
    if portal is not None:
        c["portal"] = {"panel_serials": portal}
    return c


class PickTest(unittest.TestCase):
    def pick(self, *args, **kw):
        return pick_panel_serials(customer(*args, **kw))

    def test_dcr_wins_when_both_are_full(self):
        c = customer(site=B, dcr=A)
        self.assertEqual(pick_panel_serials(c), (A, "dcr"))
        text = " ".join(serial_warnings(c))
        self.assertIn("the DCR is used", text)
        self.assertIn(f"Only in the DCR: {A[2]}.", text)
        self.assertIn(f"Only from site: {B[2]}.", text)

    def test_same_serials_give_no_warning_whatever_the_order_or_dashes(self):
        site = ["WS-1000000003", A[1], A[0]]
        self.assertEqual(serial_warnings(customer(site=site, dcr=A)), [])

    def test_site_link_without_a_dcr(self):
        c = customer(site=A, portal=B)
        self.assertEqual(pick_panel_serials(c), (A, "site"))
        self.assertEqual(serial_warnings(c), [])

    def test_full_site_list_beats_an_incomplete_dcr(self):
        c = customer(site=A, dcr=A[:2])
        self.assertEqual(pick_panel_serials(c), (A, "site"))
        self.assertIn("not complete", " ".join(serial_warnings(c)))

    def test_half_read_site_list_falls_back(self):
        self.assertEqual(self.pick(site=A[:2], unread=1, dcr=A), (A, "dcr"))
        self.assertEqual(self.pick(site=A[:2], unread=1, dcr=A[1:]), (A[1:], "dcr"))
        self.assertEqual(self.pick(site=A[:2], unread=1, portal=A), (A, "portal"))
        c = customer(site=A[:2], unread=1)
        self.assertEqual(pick_panel_serials(c), (A[:2], "site"))
        self.assertIn("1 of 3 panel labels", " ".join(serial_warnings(c)))
        # What it hasn't read yet is not a difference.
        self.assertEqual(serial_warnings(customer(site=A[:2], unread=1, dcr=A)), [])

    def test_unread_labels_count_even_without_a_panel_count(self):
        self.assertEqual(self.pick(site=A[:2], unread=1, portal=A, NO_OF_PANEL=None), (A, "portal"))

    def test_typed_serials_win(self):
        c = customer(site=A, dcr=B)
        c["dcr"]["edited_at"] = "now"
        self.assertEqual(pick_panel_serials(c), (B, "manual"))
        self.assertIn("the typed list is used", " ".join(serial_warnings(c)))

    def test_nothing_at_all(self):
        self.assertEqual(self.pick(), ([], None))
        self.assertEqual(serial_warnings(customer()), [])

    def test_letter_carries_the_source_and_who_sent_it(self):
        data = letter_data(customer(site=A))
        self.assertEqual((data["serials"], data["serials_source"]), (A, "site"))
        self.assertEqual(data["site_panels"], {"worker": "Test Worker", "day": "2026-12-01", "read": 3, "sent": 3})
        self.assertNotIn("site", data)


class InverterNoteTest(unittest.TestCase):
    def note(self, saved=None, inverter=None):
        return inverter_note({"INVERTER_SR_NO": saved, "site": {"inverter": inverter}})

    def test_saved_serial(self):
        self.assertIsNone(self.note("S1, S2"))
        self.assertIsNone(self.note("S1, S2", {"serial": {"value": "S2"}}))
        self.assertIn("S9", self.note("S1", {"serial": {"value": "S9"}}))

    def test_blank_serial_says_why(self):
        self.assertIn("label photo", self.note(None, {"serial": {"how": "photo", "value": None}}))
        self.assertIn("without a serial", self.note(None, {"serial": None, "worker": "Test Worker"}))
        self.assertIn("not come from site", self.note())


if __name__ == "__main__":
    unittest.main()
