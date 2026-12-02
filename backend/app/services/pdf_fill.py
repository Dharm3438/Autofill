"""
PDF-template filling: write customer values and images straight onto a
prebuilt PDF, with no DOCX round-trip and no LibreOffice at request time.

How the templates are made (offline, see scripts/build_pdf_templates.py):
  DOCX template (edited in Word, with ${FIELD}$ markers and blank space after
  each one) -> exported to PDF -> markers located and erased -> saved as
  DOCS/pdf/<KEY>.pdf plus DOCS/pdf/<KEY>.fields.json, which lists where each
  value goes.

Field map format (<KEY>.fields.json):
    {
      "version": 1,
      "source": "WCR.docx",
      "source_sha256": "...",          # the DOCX this PDF was built from
      "fields": [
        {"key": "CONSUMER_NAME", "type": "text", "page": 0,
         "box": [x0, y0, x1, y1],      # writable area, PDF points
         "baseline": 80.2,             # the marker's baseline (aligns with labels)
         "font": "sans" | "serif", "size": 11.0, "min_size": 6.5},
        {"key": "CUSTOMER_SIGN", "type": "image", "page": 0, "box": [...]},
        ...
      ]
    }

Filling a text field: one line at the marker's own baseline and size, shrunk
down to `min_size` if needed; if it still doesn't fit and the box has room for
more lines, it wraps inside the box. Images are fitted into their box keeping
their aspect ratio. A blank value or missing image leaves the area blank.
"""
from __future__ import annotations

import json
from functools import lru_cache
from pathlib import Path

import fitz  # PyMuPDF

PDF_TEMPLATE_DIR = Path(__file__).parent.parent.parent / "DOCS" / "pdf"

# Filled values are bold (the DOCX pipeline bolds them too). Base-14 fonts need
# no embedding, so output stays small and identical on Windows and Linux.
_FONTS = {
    ("sans", True): "hebo",    # Helvetica-Bold
    ("sans", False): "helv",   # Helvetica
    ("serif", True): "tibo",   # Times-Bold
    ("serif", False): "tiro",  # Times-Roman
}
TEXT_COLOR = (0, 0, 0)
DEFAULT_MIN_SIZE = 6.5
_LINE_HEIGHT = 1.2          # wrapped-line spacing, as a multiple of font size


def template_pdf_path(doc_type: str) -> Path:
    return PDF_TEMPLATE_DIR / f"{doc_type}.pdf"


def template_map_path(doc_type: str) -> Path:
    return PDF_TEMPLATE_DIR / f"{doc_type}.fields.json"


def has_pdf_template(doc_type: str) -> bool:
    return template_pdf_path(doc_type).exists() and template_map_path(doc_type).exists()


@lru_cache(maxsize=None)
def load_field_map(doc_type: str) -> dict:
    return json.loads(template_map_path(doc_type).read_text(encoding="utf-8"))


@lru_cache(maxsize=None)
def _template_bytes(doc_type: str) -> bytes:
    return template_pdf_path(doc_type).read_bytes()


# ── Text fitting (shared with customer_sheet.py) ──────────────────────────────

def fit_text(page: fitz.Page, rect: fitz.Rect, text: str, *, fontname: str,
             size: float, min_size: float = DEFAULT_MIN_SIZE,
             baseline: float | None = None, pad: float = 0.0) -> bool:
    """
    Write `text` into `rect`.

    1. One line, shrinking slightly (to 85% of `size`). Written at `baseline`
       when given, else vertically centred.
    2. Wrapped inside the rect, at the largest size that fits (only when the
       rect is at least two lines tall).
    3. One line, shrinking further down to `min_size`.
    4. Otherwise write one line at `min_size` and let it overflow, so the
       value is never silently lost.

    Returns False only in case 4, so callers can report a too-small box.
    """
    if not text:
        return True
    x0 = rect.x0 + pad
    width = rect.width - 2 * pad

    def one_line(floor: float) -> bool:
        s = size
        while s > floor and fitz.get_text_length(text, fontname, s) > width:
            s = max(floor, s - 0.25)
        if fitz.get_text_length(text, fontname, s) > width:
            return False
        y = baseline if baseline is not None else (rect.y0 + rect.y1) / 2 + s * 0.35
        page.insert_text((x0, y), text, fontname=fontname, fontsize=s, color=TEXT_COLOR)
        return True

    if one_line(max(min_size, size * 0.85)):
        return True

    inner = fitz.Rect(x0, rect.y0, x0 + width, rect.y1)
    s = size
    while s >= min_size and inner.height >= 2 * s * _LINE_HEIGHT:
        # insert_textbox writes nothing and returns < 0 when the text doesn't fit.
        if page.insert_textbox(inner, text, fontname=fontname, fontsize=s,
                               lineheight=_LINE_HEIGHT, color=TEXT_COLOR) >= 0:
            return True
        s -= 0.25

    if one_line(min_size):
        return True
    y = baseline if baseline is not None else (rect.y0 + rect.y1) / 2 + min_size * 0.35
    page.insert_text((x0, y), text, fontname=fontname, fontsize=min_size, color=TEXT_COLOR)
    return False


def _insert_image(page: fitz.Page, rect: fitz.Rect, image) -> None:
    if isinstance(image, (str, Path)):
        page.insert_image(rect, filename=str(image), keep_proportion=True)
    else:
        page.insert_image(rect, stream=image, keep_proportion=True)


# ── Public API ────────────────────────────────────────────────────────────────

def text_fields(doc_type: str) -> set[str]:
    """Data field keys the PDF template writes (image fields excluded)."""
    return {f["key"] for f in load_field_map(doc_type)["fields"] if f["type"] == "text"}


def fill_pdf_template(doc_type: str, values: dict, images: dict | None = None,
                      *, draw_boxes: bool = False) -> tuple[bytes, list[str]]:
    """
    Fill the prebuilt PDF template `doc_type`.

    `values` maps field key -> text ("CONSUMER_NAME" -> "Ramesh"), `images`
    maps field key -> image bytes or a file path ("CUSTOMER_SIGN" -> b"...").
    `draw_boxes` outlines every field box in red, for checking templates.

    Returns (pdf_bytes, warnings): a warning per value that overflowed its box.
    """
    images = images or {}
    fmap = load_field_map(doc_type)
    warnings: list[str] = []

    doc = fitz.open(stream=_template_bytes(doc_type), filetype="pdf")
    try:
        for f in fmap["fields"]:
            page = doc[f["page"]]
            rect = fitz.Rect(f["box"])
            if draw_boxes:
                page.draw_rect(rect, color=(1, 0, 0), width=0.6)

            if f["type"] == "image":
                img = images.get(f["key"])
                if img:
                    try:
                        _insert_image(page, rect, img)
                    except Exception as e:  # a bad upload must not sink the document
                        warnings.append(f"{f['key']}: image not embedded ({e})")
                continue

            value = values.get(f["key"])
            text = "" if value is None else " ".join(str(value).split())
            fontname = _FONTS[(f.get("font", "sans"), f.get("bold", True))]
            ok = fit_text(page, rect, text, fontname=fontname, size=f["size"],
                          min_size=f.get("min_size", DEFAULT_MIN_SIZE),
                          baseline=f.get("baseline"))
            if not ok:
                warnings.append(f"{f['key']} on page {f['page'] + 1}: value too long for its box")

        return doc.tobytes(garbage=3, deflate=True), warnings
    finally:
        doc.close()
