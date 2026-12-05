"""
PDF-template engine tests. Run from backend/:

    venv\\Scripts\\python -m unittest discover -s tests -v

The prebuilt templates in DOCS/pdf/ are made by scripts/build_pdf_templates.py
from the DOCX templates. If a DOCX is edited without rebuilding, the
"up to date" test fails (and production refuses to generate until rebuilt).
"""
import io
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://localhost:27017/test")
os.environ.setdefault("JWT_SECRET", "test-secret")

import fitz  # noqa: E402

from app.services import doc_generation as dg  # noqa: E402
from app.services import pdf_fill  # noqa: E402

BUILT = [k for k in dg.TEMPLATES if pdf_fill.has_pdf_template(k)]

SAMPLE = {
    "CONSUMER_NAME": "Ramesh Kumar Patel",
    "CONSUMER_NO": "39201234567",
    "CONSUMER_ADDRESS": "12 Sunrise Society, Near Water Tank, Maninagar, Ahmedabad - 380008",
    "SOLAR_CAPACITY": "5.4 kW",
}


def _png() -> bytes:
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (60, 20), (200, 0, 0)).save(buf, "PNG")
    return buf.getvalue()


class PdfTemplatesTest(unittest.TestCase):
    def test_every_template_is_built(self):
        for k in dg.TEMPLATES:
            self.assertIn(k, BUILT, f"{k} has no PDF template in DOCS/pdf/")

    def test_built_templates_are_up_to_date_with_docx(self):
        for k in BUILT:
            with self.subTest(template=k):
                self.assertTrue(dg.pdf_template_ready(k),
                                f"DOCS/pdf/{k}.pdf is older than its DOCX: "
                                "run scripts/build_pdf_templates.py")

    def test_fields_match_docx_placeholders(self):
        for k in BUILT:
            with self.subTest(template=k):
                docx_fields = dg._placeholders_in_template(dg.TEMPLATE_DIR / dg.TEMPLATES[k])
                self.assertEqual(pdf_fill.text_fields(k), set(docx_fields))

    def test_no_marker_text_left_in_templates(self):
        for k in BUILT:
            with self.subTest(template=k):
                doc = fitz.open(pdf_fill.template_pdf_path(k))
                self.assertNotIn("${", "".join(p.get_text() for p in doc))

    def test_fill_writes_values_and_images(self):
        for k in BUILT:
            with self.subTest(template=k):
                fields = pdf_fill.text_fields(k)
                values = {f: SAMPLE.get(f, f"V_{f}") for f in fields}
                pdf, _ = pdf_fill.fill_pdf_template(k, values, {"CUSTOMER_SIGN": _png()})
                doc = fitz.open(stream=pdf, filetype="pdf")
                text = " ".join(" ".join(p.get_text().split()) for p in doc)
                for f in fields:
                    if f in SAMPLE:
                        # Wrapped values may break across lines, so check words.
                        for word in SAMPLE[f].split():
                            self.assertIn(word, text, f"{f} not written")
                    else:
                        self.assertIn(f"V_{f}", text)
                has_sign = any(f["key"] == "CUSTOMER_SIGN"
                               for f in pdf_fill.load_field_map(k)["fields"])
                if has_sign:
                    self.assertTrue(any(p.get_images() for p in doc), "signature not embedded")

    def test_blank_values_leave_blanks(self):
        for k in BUILT:
            with self.subTest(template=k):
                blank, _ = pdf_fill.fill_pdf_template(k, {})
                base = fitz.open(pdf_fill.template_pdf_path(k))
                doc = fitz.open(stream=blank, filetype="pdf")
                self.assertEqual("".join(p.get_text() for p in doc),
                                 "".join(p.get_text() for p in base))


class FitTextTest(unittest.TestCase):
    def setUp(self):
        self.doc = fitz.open()
        self.page = self.doc.new_page()

    def test_short_text_one_line_at_baseline(self):
        ok = pdf_fill.fit_text(self.page, fitz.Rect(50, 50, 300, 62), "Hello",
                               fontname="hebo", size=11, baseline=60)
        self.assertTrue(ok)
        span = self.page.get_text("dict")["blocks"][0]["lines"][0]["spans"][0]
        self.assertAlmostEqual(span["origin"][1], 60, delta=0.5)
        self.assertAlmostEqual(span["size"], 11, delta=0.01)

    def test_long_text_wraps_in_tall_box(self):
        text = "12 Sunrise Society, Near Water Tank, Maninagar, Ahmedabad - 380008"
        ok = pdf_fill.fit_text(self.page, fitz.Rect(50, 50, 200, 110), text,
                               fontname="hebo", size=11)
        self.assertTrue(ok)
        lines = [ln for b in self.page.get_text("dict")["blocks"] for ln in b["lines"]]
        self.assertGreater(len(lines), 1)

    def test_too_long_for_box_reports_overflow(self):
        ok = pdf_fill.fit_text(self.page, fitz.Rect(50, 50, 80, 62), "A very long value indeed",
                               fontname="hebo", size=11)
        self.assertFalse(ok)
        self.assertIn("very long", self.page.get_text())  # still written, never lost


class BuildScriptTest(unittest.TestCase):
    """Marker finding in scripts/build_pdf_templates.py (no Word needed)."""

    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
        import build_pdf_templates
        cls.b = build_pdf_templates

    def _page(self, lines):
        doc = fitz.open()
        page = doc.new_page()
        for (x, y), text in lines:
            page.insert_text((x, y), text, fontname="helv", fontsize=11)
        return doc, page

    def test_marker_and_box_up_to_next_word(self):
        doc, page = self._page([((72, 100), "Name: ${CONSUMER_NAME}$"), ((400, 100), "[Consumer]")])
        fields = self.b.find_fields(page, 0, set())
        self.assertEqual([f["key"] for f in fields], ["CONSUMER_NAME"])
        x0, _, x1, _ = fields[0]["box"]
        self.assertLess(x1, 400)          # stops before the next word...
        self.assertGreater(x1, 390)       # ...but uses the blank gap up to it
        self.assertAlmostEqual(fields[0]["baseline"], 100, delta=0.5)

    def test_marker_wrapped_over_two_lines_is_found(self):
        doc, page = self._page([((72, 100), "${CUSTOMER_S"), ((72, 114), "IGN}$"), ((72, 160), "Signature")])
        markers = self.b._find_markers(page)
        self.assertEqual([m[0] for m in markers], ["CUSTOMER_SIGN"])
        self.assertEqual(len(markers[0][3]), 2)   # both pieces get erased

    def test_side_by_side_images_do_not_overlap(self):
        doc, page = self._page([((72, 300), "${AADHAR_FRONT}$ ${AADHAR_BACK}$")])
        fields = self.b.find_fields(page, 0, {"AADHAR_FRONT", "AADHAR_BACK"})
        self.b.apply_overrides(fields, {})
        front, back = (fitz.Rect(f["box"]) for f in fields)
        self.assertFalse(front.intersects(back))


class EngineSelectionTest(unittest.TestCase):
    def test_engine_setting_controls_pdf_path(self):
        old = dg.settings.DOCGEN_ENGINE
        try:
            dg.settings.DOCGEN_ENGINE = "docx"
            self.assertFalse(dg.use_pdf_engine("WCR"))
            dg.settings.DOCGEN_ENGINE = "pdf"
            self.assertTrue(dg.use_pdf_engine("WCR"))
            # A template without a built PDF can't use it (and generation
            # refuses: templates_not_ready, tests/test_render_runtime.py).
            with mock.patch.object(dg.pdf_fill, "has_pdf_template", return_value=False):
                self.assertFalse(dg.use_pdf_engine("WCR"))
                self.assertIn("WCR", dg.templates_not_ready())
        finally:
            dg.settings.DOCGEN_ENGINE = old


if __name__ == "__main__":
    unittest.main()
