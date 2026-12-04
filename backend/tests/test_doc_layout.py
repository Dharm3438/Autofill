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
        self.assertEqual(r["${KW}$"], "5.4")              # "${KW}$ kWp": the template has the unit
        self.assertEqual(r["${SOLAR_CAPACITY}$"], "5.4 kW")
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


class UnitTest(unittest.TestCase):
    """Capacities and watts print with their unit wherever the template
    doesn't already carry one."""
    C = {"SOLAR_CAPACITY": 3.0, "SANCTIONED_CAPACITY": 3.3, "INVERTER_CAPACITY": 3.0,
         "PANEL_WATT": 600, "NO_OF_PANEL": 6, "TOTAL_PANEL_CAPACITY": 3600}

    def test_table_cells_carry_units(self):
        r = dg.build_replacements(self.C)
        self.assertEqual(r["${SOLAR_CAPACITY}$"], "3 kW")
        self.assertEqual(r["${SANCTIONED_CAPACITY}$"], "3.3 kW")
        self.assertEqual(r["${INVERTER_CAPACITY}$"], "3 kW")
        self.assertEqual(r["${PANEL_WATT}$"], "600 W")
        self.assertEqual(r["${TOTAL_PANEL_CAPACITY}$"], "3.6 kWp")
        self.assertEqual(r["${NO_OF_PANEL}$"], "6")              # a count, no unit

    def test_short_markers_in_sentences(self):
        r = dg.build_replacements(self.C)
        self.assertEqual((r["${KW}$"], r["${IKW}$"], r["${WP}$"]), ("3", "3", "600"))
        self.assertEqual(r["${TPC}$"], "3.6 kWp")                # template has no unit after it

    def test_every_number_on_a_document_has_a_unit(self):
        """No capacity / watt prints as a bare number unless the template's
        own text right after the marker is the unit."""
        import re
        unit_fields = {"SOLAR_CAPACITY", "SANCTIONED_CAPACITY", "INVERTER_CAPACITY",
                       "PANEL_WATT", "TOTAL_PANEL_CAPACITY"}
        for doc_type, f in dg.TEMPLATES.items():
            d = Document(dg.TEMPLATE_DIR / f)
            paras = list(d.paragraphs) + [p for t in d.tables for row in t.rows
                                          for c in row.cells for p in c.paragraphs]
            for p in paras:
                text = "".join(r.text for r in p.runs)
                for m in re.finditer(r"\$\{([A-Z_]+)\}\$", text):
                    marker = m.group(1)
                    if dg.field_key(marker) not in unit_fields:
                        continue
                    after = text[m.end():].replace("\xa0", " ").lstrip().lower()
                    has_unit_after = re.match(r"(kwp|kw|wp|w|kilowatt)\b", after) is not None
                    prints_unit = marker == dg.field_key(marker) or marker in dg.SHORT_MARKERS_WITH_UNIT
                    self.assertTrue(has_unit_after or prints_unit, f"{doc_type}: ${{{marker}}}$ prints a bare number")
                    self.assertFalse(has_unit_after and prints_unit, f"{doc_type}: ${{{marker}}}$ unit printed twice")

    def test_pdf_maps_mark_short_unit_markers(self):
        """The PDF engine looks a short marker up by its own name (bare number)."""
        for doc_type in ("Annexure_1", "Annexure_3", "NP_Agreement"):
            fmap = pdf_fill.load_field_map(doc_type)
            markers = {f.get("marker") for f in fmap["fields"]}
            self.assertIn("KW", markers, doc_type)
        data, _ = dg.fill_pdf_document("NP_Agreement", self.C, {})
        page = fitz.open(stream=data, filetype="pdf")[0]
        printed = {}
        for f in pdf_fill.load_field_map("NP_Agreement")["fields"]:
            if f["type"] == "text" and f["page"] == 0 and f["key"] in self.C:
                words = page.get_text("words", clip=fitz.Rect(f["box"]))
                printed.setdefault(f.get("marker", f["key"]), []).append(" ".join(w[4] for w in words))
        self.assertEqual(printed["KW"], ["3"])            # "minimum ${KW}$ kWp"
        self.assertEqual(printed["TPC"], ["3.6 kWp"])     # "make ${TPC}$ MONO HALF CUT"
        self.assertEqual(printed["WP"], ["600"])          # "${WP}$ WP capacity"
        self.assertEqual(printed["IKW"], ["3", "3"])      # "${IKW}$ KW model"


class PreviewOverlayTest(unittest.TestCase):
    """The signing page draws the signature / Aadhaar onto the (unsigned)
    preview at the boxes the PDF engine fills."""

    def test_doc_type_from_file_name(self):
        self.assertEqual(dg.doc_type_of("Ramesh Patil_WCR_Aadhar.pdf"), "WCR_Aadhar")
        self.assertEqual(dg.doc_type_of("Ramesh Patil_Aadhar.pdf"), "Aadhar")
        self.assertEqual(dg.doc_type_of("Ramesh Patil_NP_Agreement.pdf"), "NP_Agreement")
        self.assertIsNone(dg.doc_type_of("dcr.pdf"))

    def test_every_signed_document_has_its_boxes(self):
        wcr_aadhar = dg.preview_image_layout("WCR_Aadhar")
        fields = [(b["field"], b["page"]) for b in wcr_aadhar["boxes"]]
        wcr_pages = dg.preview_image_layout("WCR")["pages"]
        self.assertIn(("CUSTOMER_SIGN", 0), fields)                  # WCR page
        self.assertIn(("AADHAR_FRONT", wcr_pages), fields)           # Aadhaar declaration after it
        self.assertIn(("AADHAR_BACK", wcr_pages), fields)
        for t in ("Annexure_1", "Annexure_3", "NP_Agreement"):
            self.assertIn("CUSTOMER_SIGN", {b["field"] for b in dg.preview_image_layout(t)["boxes"]}, t)
        self.assertIsNone(dg.preview_image_layout(None))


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
