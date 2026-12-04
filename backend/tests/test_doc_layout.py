"""
Document layout: short markers, in-place marker replacement in the DOCX
engine, the organisation stamp, and marker finding in the PDF builder.
Run from backend/:  python -m unittest tests.test_doc_layout
"""
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://localhost:27017/test")
os.environ.setdefault("JWT_SECRET", "test-secret")

import fitz  # noqa: E402
from docx import Document  # noqa: E402

from app.services import doc_generation as dg  # noqa: E402
from app.services import pdf_fill  # noqa: E402

STAMPED = ("WCR", "Annexure_1", "Aadhar", "NP_Agreement")


class ShortMarkerTest(unittest.TestCase):
    def test_replacements_include_short_markers(self):
        r = dg.build_replacements({"SOLAR_CAPACITY": 5.4, "AGREEMENT_SYSTEM_COST": 240000,
                                   "SYSTEM_COST": 275000, "CONSUMER_APP_DATE": "2026-01-15"})
        self.assertEqual(r["${KW}$"], "5.4")
        self.assertEqual(r["${COST}$"], "2,40,000")      # the agreement amount, never SYSTEM_COST
        self.assertEqual(r["${APPDT}$"], "15-01-2026")
        self.assertNotIn("${IKW}$", r)                   # no value, no marker

    def test_template_scan_resolves_short_markers(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "t.docx"
            d = Document()
            d.add_paragraph("Capacity ${KW}$ kWp on ${APPDT}$ ${VENDOR_STAMP}$")
            d.save(p)
            self.assertEqual(dg._placeholders_in_template(p), {"SOLAR_CAPACITY", "CONSUMER_APP_DATE"})

    def test_every_short_marker_names_a_real_field(self):
        from app.models.customer import FIELD_LABELS
        for short, key in dg.SHORT_MARKERS.items():
            self.assertIn(key, FIELD_LABELS, short)
            self.assertNotIn(short, FIELD_LABELS, f"{short} clashes with a field name")


class InPlaceReplacementTest(unittest.TestCase):
    def _para(self):
        d = Document()
        p = d.add_paragraph()
        p.add_run("We ")
        r = p.add_run("Rajlaxmi Agency")
        r.bold = r.underline = True
        p.add_run(" & ${CONSU")
        p.add_run("MER_NAME}$ [Consumer] no ${CONNO}$.")
        return p

    def test_other_runs_keep_their_formatting(self):
        p = self._para()
        dg.process_paragraph(p, dg.build_replacements({"CONSUMER_NAME": "Ramesh", "CONSUMER_NO": "401234567890"}), {})
        self.assertEqual(p.text, "We Rajlaxmi Agency & Ramesh [Consumer] no 401234567890.")
        vendor = next(r for r in p.runs if r.text == "Rajlaxmi Agency")
        self.assertTrue(vendor.bold and vendor.underline)
        self.assertTrue(next(r for r in p.runs if r.text == "Ramesh").bold)
        self.assertFalse(next(r for r in p.runs if "[Consumer]" in r.text).bold)

    def test_unknown_marker_is_left_alone(self):
        p = self._para()
        dg.process_paragraph(p, {}, {})
        self.assertIn("${CONNO}$", p.text)


class StampTest(unittest.TestCase):
    def test_stamp_file_is_square(self):
        from PIL import Image
        with Image.open(dg.VENDOR_STAMP_PATH) as im:
            self.assertEqual(im.size[0], im.size[1])
            self.assertEqual(im.mode in ("RGBA", "P", "LA"), True)   # transparent background

    def test_stamp_box_is_the_same_on_every_document(self):
        for k in STAMPED:
            with self.subTest(template=k):
                boxes = [f["box"] for f in pdf_fill.load_field_map(k)["fields"] if f["key"] == "VENDOR_STAMP"]
                self.assertEqual(len(boxes), 1)
                x0, y0, x1, y1 = boxes[0]
                self.assertAlmostEqual(x1 - x0, 72, delta=0.1)
                self.assertAlmostEqual(y1 - y0, 72, delta=0.1)

    def test_pdf_engine_prints_the_stamp(self):
        for k in STAMPED:
            with self.subTest(template=k):
                data, _ = dg.fill_pdf_document(k, {}, {})
                doc = fitz.open(stream=data, filetype="pdf")
                self.assertTrue(any(p.get_images() for p in doc), "stamp not printed")

    def test_docx_engine_floats_the_stamp(self):
        with tempfile.TemporaryDirectory() as tmp:
            for k in STAMPED:
                with self.subTest(template=k):
                    out = Path(tmp) / f"{k}.docx"
                    dg.fill_template(dg.TEMPLATE_DIR / dg.TEMPLATES[k], out, {}, {})
                    xml = Document(out).element.xml
                    self.assertIn("<wp:anchor", xml)            # floats: never moves the text
                    self.assertNotIn("${VENDOR_STAMP}$", xml)


class BuilderWrapTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
        import build_pdf_templates
        cls.b = build_pdf_templates

    def test_marker_broken_after_dollar_is_found_once(self):
        doc = fitz.open()
        page = doc.new_page()
        page.insert_text((72, 100), "make ${TPC}$ MONO model, $", fontname="helv", fontsize=11)
        page.insert_text((72, 114), "{WP}$ WP capacity", fontname="helv", fontsize=11)
        keys = [m[0] for m in self.b._find_markers(page)]
        self.assertEqual(sorted(keys), ["TPC", "WP"])
        wp = next(m for m in self.b._find_markers(page) if m[0] == "WP")
        self.assertLess(wp[1].y0, 114)        # anchored on the second line, where the value goes
        self.assertGreater(wp[1].y0, 100)


class NameCellWrapTest(unittest.TestCase):
    def test_two_line_cell_wraps_a_long_name(self):
        page = fitz.open().new_page()
        ok = pdf_fill.fit_text(page, fitz.Rect(371, 68, 518, 93.5), "DNYANESHWAR PANDURANG KSHIRSAGAR",
                               fontname="hebo", size=11, baseline=78.4)
        self.assertTrue(ok)
        spans = [s for b in page.get_text("dict")["blocks"] for ln in b["lines"] for s in ln["spans"]]
        self.assertGreaterEqual(len(spans), 2)
        self.assertGreater(min(s["size"] for s in spans), 8.5)


if __name__ == "__main__":
    unittest.main()
