"""
Inverter + panel datasheet in Download Documents (services/datasheets.py,
scripts/build_datasheets.py). Run from backend/:

    python -m unittest tests.test_datasheets -v
"""
import importlib.util
import json
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(BACKEND / "tests"))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

import fitz  # noqa: E402
from bson import ObjectId  # noqa: E402

from app.routers import documents  # noqa: E402
from app.services import datasheets as ds, storage  # noqa: E402

from test_direct_downloads import FULL_FOLDER, PREFIX, FakeStorage, _collect, _pdf  # noqa: E402
from test_permissions import FakeDB, run  # noqa: E402

_spec = importlib.util.spec_from_file_location("build_datasheets", BACKEND / "scripts" / "build_datasheets.py")
build = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(build)


def _sheet(kind, make, lo, hi):
    key = ds.make_key(make)
    return {"kind": kind, "make": make, "key": key, "min": lo, "max": hi,
            "r2_key": f"datasheets/{kind}_{key}_{lo:g}-{hi:g}.pdf"}


INDEX = (
    _sheet("inverter", "UTL", 1.5, 3.6),
    _sheet("inverter", "UTL", 4, 6),
    _sheet("inverter", "KSOLARE", 3, 6),
    _sheet("panel", "Adani", 520, 555),
    _sheet("panel", "Adani", 605, 640),
    _sheet("panel", "UTL", 500, 600),
    _sheet("panel", "UTL", 600, 630),
    _sheet("panel", "vikram", 540, 565),
)

CUSTOMER = {"CONSUMER_NAME": "Ramesh Patel", "INVERTER_MAKE": "UTL", "INVERTER_CAPACITY": 3.0,
            "PANEL_COMPANY": "ADANI", "PANEL_WATT": 550}


class FileNameTests(unittest.TestCase):
    def test_names_give_kind_make_and_range(self):
        cases = {
            "Adani 520 to 555": ("panel", "Adani", 520, 555),
            "Premier 525 - 555": ("panel", "Premier", 525, 555),
            "SMA 3-6 KW": ("inverter", "SMA", 3, 6),
            "goodwe 3kw to 6kw": ("inverter", "GOODWE", 3, 6),
            "waaree 600 635": ("panel", "waaree", 600, 635),
            "UTL 500 to 600KW": ("panel", "UTL", 500, 600),     # watts, whatever the unit says
            "UTL 1.5 to 3.6": ("inverter", "UTL", 1.5, 3.6),
            "Polyvab 2 to 6 ": ("inverter", "Polycab", 2, 6),   # spelling fixed by MAKE_ALIASES
            "UTL 5kw": ("inverter", "UTL", 5, 5),               # one size only
        }
        for stem, (kind, make, lo, hi) in cases.items():
            info = build.parse_name(stem)
            self.assertEqual((info["kind"], info["make"], info["min"], info["max"]), (kind, make, lo, hi), stem)

    def test_unreadable_names_stop_the_build(self):
        for stem in ("datasheet", "UTL 5 to 550", "550"):
            with self.assertRaises(ValueError, msg=stem):
                build.parse_name(stem)


class MatchTests(unittest.TestCase):
    def find(self, kind, make, size):
        hit = ds.find_sheet(kind, make, size, INDEX)
        return hit and (hit["min"], hit["max"])

    def test_make_ignores_case_spaces_and_a_longer_name(self):
        self.assertEqual(self.find("inverter", "K Solare", 5), (3, 6))
        self.assertEqual(self.find("panel", "ADANI", 550), (520, 555))
        self.assertEqual(self.find("panel", "Vikram Solar", 545), (540, 565))
        self.assertIsNone(self.find("panel", "Waaree", 550))

    def test_range_edges_count(self):
        self.assertEqual(self.find("inverter", "UTL", 1.5), (1.5, 3.6))
        self.assertEqual(self.find("inverter", "UTL", 3.6), (1.5, 3.6))
        self.assertEqual(self.find("inverter", "UTL", "3.3"), (1.5, 3.6))
        self.assertEqual(self.find("panel", "Adani", 640), (605, 640))
        self.assertIsNone(self.find("inverter", "UTL", 3.8))
        self.assertIsNone(self.find("panel", "Adani", 580))      # the gap between the two sheets

    def test_overlap_takes_the_higher_range(self):
        self.assertEqual(self.find("panel", "UTL", 600), (600, 630))
        self.assertEqual(self.find("panel", "UTL", 590), (500, 600))

    def test_a_panel_sheet_never_answers_for_an_inverter(self):
        self.assertIsNone(self.find("inverter", "Adani", 550))
        self.assertIsNone(self.find("panel", "UTL", 3))

    def test_blank_values_find_nothing(self):
        self.assertIsNone(self.find("panel", None, 550))
        self.assertIsNone(self.find("panel", "Adani", None))
        self.assertIsNone(self.find("panel", "Adani", "abc"))


class PickTests(unittest.TestCase):
    def test_both_found_inverter_first(self):
        picked = ds.pick(CUSTOMER, INDEX)
        self.assertEqual(picked["name"], "5_Ramesh Patel_Datasheet.pdf")
        self.assertEqual(picked["keys"], ["datasheets/inverter_utl_1.5-3.6.pdf",
                                          "datasheets/panel_adani_520-555.pdf"])

    def test_one_missing_gives_nothing_and_says_which(self):
        picked = ds.pick({**CUSTOMER, "PANEL_WATT": 580}, INDEX)
        self.assertNotIn("keys", picked)
        self.assertEqual(picked["missing"], "Datasheet not added: no sheet for ADANI 580 W panel.")

    def test_both_missing_named(self):
        picked = ds.pick({**CUSTOMER, "INVERTER_MAKE": "SMA", "INVERTER_CAPACITY": 8,
                          "PANEL_COMPANY": None, "PANEL_WATT": None}, INDEX)
        self.assertEqual(picked["missing"], "Datasheet not added: no sheet for SMA 8 kW inverter; "
                                            "panel make and size not set.")

    def test_without_a_name_the_file_is_just_datasheet(self):
        self.assertEqual(ds.pick({**CUSTOMER, "CONSUMER_NAME": None}, INDEX)["name"], "5_Datasheet.pdf")

    def test_no_index_means_no_datasheet(self):
        self.assertIn("missing", ds.pick(CUSTOMER, ()))


class EndpointTests(unittest.TestCase):
    def setUp(self):
        self.db = FakeDB()
        self.cid = ObjectId()
        run(self.db.customers.insert_one({"_id": self.cid, "r2_prefix": PREFIX, "signing_status": "signed", **CUSTOMER}))
        self._index = mock.patch.object(ds, "load_index", lambda: INDEX)
        self._index.start()
        self.addCleanup(self._index.stop)

    def test_links_carry_the_two_sheet_links(self):
        with FakeStorage(FULL_FOLDER), mock.patch.object(documents, "get_db", lambda: self.db):
            data = run(documents.download_links(str(self.cid), None))["data"]
        sheet = data["datasheet"]
        self.assertEqual(sheet["name"], "5_Ramesh Patel_Datasheet.pdf")
        self.assertEqual(len(sheet["urls"]), 2)
        self.assertIn("inverter_utl", sheet["urls"][0])
        self.assertIn("panel_adani", sheet["urls"][1])
        self.assertFalse(any("Datasheet" in f["name"] for f in data["files"]))   # never in the bundle plan

    def test_links_say_why_when_missing(self):
        run(self.db.customers.update_one({"_id": self.cid}, {"$set": {"PANEL_WATT": 580}}))
        with FakeStorage(FULL_FOLDER), mock.patch.object(documents, "get_db", lambda: self.db):
            data = run(documents.download_links(str(self.cid), None))["data"]
        self.assertIn("ADANI 580 W", data["datasheet"]["missing"])
        self.assertEqual(len(data["files"]), 5)

    def _zip_names(self, blobs):
        import zipfile, io
        with FakeStorage(FULL_FOLDER, blobs), mock.patch.object(documents, "get_db", lambda: self.db):
            res = run(documents.download_zip(str(self.cid), None))
            body = b"".join(run(_collect(res.body_iterator)))
        z = zipfile.ZipFile(io.BytesIO(body))
        return z, z.namelist()

    def test_server_zip_joins_the_sheets_inverter_first(self):
        blobs = {o["key"]: _pdf(1, o["name"]) for o in FULL_FOLDER}
        blobs["datasheets/inverter_utl_1.5-3.6.pdf"] = _pdf(1, "inverter sheet")
        blobs["datasheets/panel_adani_520-555.pdf"] = _pdf(1, "panel sheet")
        z, names = self._zip_names(blobs)
        self.assertIn("5_Ramesh Patel_Datasheet.pdf", names)
        pdf = fitz.open(stream=z.read("5_Ramesh Patel_Datasheet.pdf"), filetype="pdf")
        self.assertEqual([p.get_text().strip() for p in pdf], ["inverter sheet 1", "panel sheet 1"])

    def test_server_zip_still_goes_out_when_r2_lacks_a_sheet(self):
        blobs = {o["key"]: _pdf(1, o["name"]) for o in FULL_FOLDER}
        _, names = self._zip_names(blobs)
        self.assertEqual(len(names), 5)


class IndexFileTests(unittest.TestCase):
    """The committed DOCS/datasheets/index.json, once there is one."""

    def test_index_is_valid_and_every_pair_fits(self):
        if not ds.INDEX_PATH.exists():
            self.skipTest("no datasheets uploaded yet")
        index = json.loads(ds.INDEX_PATH.read_text(encoding="utf-8"))
        for s in index:
            self.assertIn(s["kind"], ("inverter", "panel"))
            self.assertLessEqual(s["min"], s["max"])
            self.assertEqual(s["key"], ds.make_key(s["make"]))
            self.assertTrue(s["r2_key"].startswith("datasheets/"))
        for kind in ("inverter", "panel"):
            self.assertTrue(any(s["kind"] == kind for s in index), kind)
        biggest = sum(max(s["bytes"] for s in index if s["kind"] == k) for k in ("inverter", "panel"))
        self.assertLessEqual(biggest, build.PAIR_MAX_BYTES)

    def test_cathode_power_inverters_get_the_cathode_sheet(self):
        for kw in (2.3, 3.3, 3.6, 4):
            hit = ds.find_sheet("inverter", "CATHODE POWER", kw)     # the make as the dropdown has it
            self.assertEqual(hit and hit["r2_key"], "datasheets/inverter_cathode_2-4.pdf", kw)
        self.assertIsNone(ds.find_sheet("inverter", "CATHODE POWER", 5))

    def test_polycab_three_phase_sheet_only_from_8_kw(self):
        # The 3-phase sheet also lists 5 and 6 kW, but those sizes stay on the single phase sheet.
        for kw, key in ((3.6, "2-6"), (5, "2-6"), (5.5, "2-6"), (6, "2-6"), (8, "8-10"), (10, "8-10")):
            hit = ds.find_sheet("inverter", "Polycab", kw)
            self.assertEqual(hit and hit["r2_key"], f"datasheets/inverter_polycab_{key}.pdf", kw)

    def test_utl_sheets_by_size(self):
        # Same as Polycab: the 3-phase sheet's 5 and 6 kW stay on the single phase sheet.
        for kw, key in ((3.6, "1.5-3.6"), (4.6, "4-6"), (5, "4-6"), (6, "4-6"),
                        (8, "8-15"), (10, "8-15"), (12, "8-15"), (15, "8-15"),
                        (20, "20-60"), (25, "20-60"), (60, "20-60")):
            hit = ds.find_sheet("inverter", "UTL", kw)
            self.assertEqual(hit and hit["r2_key"], f"datasheets/inverter_utl_{key}.pdf", kw)


if __name__ == "__main__":
    unittest.main()
