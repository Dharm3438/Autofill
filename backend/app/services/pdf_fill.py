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
         "font": "sans" | "serif", "size": 11.0, "min_size": 6.5,
         "marker": "KW"},              # only for a short marker (see doc_generation.SHORT_MARKERS)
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
import threading
from functools import lru_cache
from pathlib import Path

import fitz  # PyMuPDF

PDF_TEMPLATE_DIR = Path(__file__).parent.parent.parent / "DOCS" / "pdf"

# Filled values are bold (the DOCX pipeline bolds them too). Serif values use
# the base-14 Times-Bold, which matches Times New Roman. Sans values use
# Carlito Bold, metric-identical to Calibri (the templates' sans font), so a
# value takes the same width as in Word; it is embedded as a subset (~20 KB).
# Without the font file, Helvetica-Bold is used (wider than Calibri).
FONT_FILES = {"carb": PDF_TEMPLATE_DIR / "fonts" / "Carlito-Bold.ttf"}
_SANS_BOLD = "carb" if FONT_FILES["carb"].exists() else "hebo"
_FONTS = {
    ("sans", True): _SANS_BOLD,
    ("sans", False): "helv",   # Helvetica
    ("serif", True): "tibo",   # Times-Bold
    ("serif", False): "tiro",  # Times-Roman
}


@lru_cache(maxsize=None)
def _font(fontname: str) -> fitz.Font:
    path = FONT_FILES.get(fontname)
    return fitz.Font(fontfile=str(path)) if path else fitz.Font(fontname)


def text_length(text: str, fontname: str, size: float) -> float:
    """Width of `text` in points (base-14 names or an embedded FONT_FILES font)."""
    return _font(fontname).text_length(text, fontsize=size)


def _fontfile(fontname: str):
    path = FONT_FILES.get(fontname)
    return str(path) if path else None


TEXT_COLOR = (0, 0, 0)

# PyMuPDF must not run on several threads at once, and generation runs in
# executor threads (two customers generating together = two threads). Every
# PyMuPDF use on the generation path takes this lock. Each hold is a few ms
# and PyMuPDF keeps the GIL while working anyway, so it costs no throughput.
FITZ_LOCK = threading.Lock()
DEFAULT_MIN_SIZE = 6.5
_LINE_HEIGHT = 1.2          # wrapped-line spacing, as a multiple of font size


def template_pdf_path(doc_type: str) -> Path:
    return PDF_TEMPLATE_DIR / f"{doc_type}.pdf"


def template_map_path(doc_type: str) -> Path:
    return PDF_TEMPLATE_DIR / f"{doc_type}.fields.json"


# Cached: templates don't change while the server runs, and a disk check per
# document per generation would run on the event loop.
@lru_cache(maxsize=None)
def has_pdf_template(doc_type: str) -> bool:
    return template_pdf_path(doc_type).exists() and template_map_path(doc_type).exists()


@lru_cache(maxsize=None)
def load_field_map(doc_type: str) -> dict:
    return json.loads(template_map_path(doc_type).read_text(encoding="utf-8"))


@lru_cache(maxsize=None)
def _template_bytes(doc_type: str) -> bytes:
    return template_pdf_path(doc_type).read_bytes()


# ── Text fitting (shared with customer_sheet.py) ──────────────────────────────

def _wrap(text: str, fontname: str, size: float, width: float) -> list[str] | None:
    """Greedy word wrap to `width`; None if a single word is wider than it."""
    lines: list[str] = []
    line = ""
    for word in text.split(" "):
        if text_length(word, fontname, size) > width:
            return None
        trial = f"{line} {word}" if line else word
        if text_length(trial, fontname, size) <= width:
            line = trial
        else:
            lines.append(line)
            line = word
    lines.append(line)
    return lines


def fit_text(canvas, rect: fitz.Rect, text: str, *, fontname: str,
             size: float, min_size: float = DEFAULT_MIN_SIZE,
             baseline: float | None = None, pad: float = 0.0) -> bool:
    """
    Write `text` into `rect` on `canvas` (a Page, or a Shape that is
    committed later: one commit per page is much cheaper than one per value).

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

    def put(y: float, body: str, s: float) -> None:
        canvas.insert_text((x0, y), body, fontname=fontname, fontfile=_fontfile(fontname),
                           fontsize=s, lineheight=_LINE_HEIGHT, color=TEXT_COLOR)

    def one_line(floor: float) -> bool:
        s = size
        while s > floor and text_length(text, fontname, s) > width:
            s = max(floor, s - 0.25)
        if text_length(text, fontname, s) > width:
            return False
        put(baseline if baseline is not None else (rect.y0 + rect.y1) / 2 + s * 0.35, text, s)
        return True

    if one_line(max(min_size, size * 0.85)):
        return True

    s = size
    while s >= min_size:
        # A box sized for two lines a touch smaller than the marker (a name
        # cell with one blank line under it) may wrap at up to 75% size.
        if rect.height < 2 * s * _LINE_HEIGHT and s < 0.75 * size:
            break
        lines = _wrap(text, fontname, s, width)
        # First baseline one ascent below the top; last line's descent inside.
        needed = 0.9 * s + (len(lines or []) - 1) * s * _LINE_HEIGHT + 0.25 * s
        if lines and len(lines) > 1 and needed <= rect.height:
            put(rect.y0 + 0.9 * s, "\n".join(lines), s)
            return True
        s -= 0.25

    if one_line(min_size):
        return True
    put(baseline if baseline is not None else (rect.y0 + rect.y1) / 2 + min_size * 0.35, text, min_size)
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
    with FITZ_LOCK:
        return _fill(doc_type, values, images or {}, draw_boxes)


def _fill(doc_type: str, values: dict, images: dict, draw_boxes: bool) -> tuple[bytes, list[str]]:
    fmap = load_field_map(doc_type)
    warnings: list[str] = []

    doc = fitz.open(stream=_template_bytes(doc_type), filetype="pdf")
    shapes: dict[int, fitz.Shape] = {}   # all text for a page, committed once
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

            # A short marker (${KW}$ in "${KW}$ kWp") has its own text: the
            # bare number, where the full field prints "5.4 kW".
            value = values.get(f.get("marker", f["key"]), values.get(f["key"]))
            text = "" if value is None else " ".join(str(value).split())
            fontname = _FONTS[(f.get("font", "sans"), f.get("bold", True))]
            if f["page"] not in shapes:
                shapes[f["page"]] = page.new_shape()
            ok = fit_text(shapes[f["page"]], rect, text, fontname=fontname, size=f["size"],
                          min_size=f.get("min_size", DEFAULT_MIN_SIZE),
                          baseline=f.get("baseline"))
            if not ok:
                warnings.append(f"{f['key']} on page {f['page'] + 1}: value too long for its box")

        for shape in shapes.values():
            shape.commit()
        if shapes and any(f.get("font", "sans") == "sans" for f in fmap["fields"] if f["type"] == "text") \
                and _SANS_BOLD in FONT_FILES:
            doc.subset_fonts()     # embed only the glyphs used
        return doc.tobytes(garbage=3, deflate=True), warnings
    finally:
        doc.close()
