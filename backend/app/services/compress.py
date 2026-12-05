"""
Keep every customer document small: each PDF the customer or the office gets
(generated documents, the installation photo, the DCR and the stamped NP page)
stays under DOC_MAX_BYTES (300 KB), so they open fast on a phone, attach to
WhatsApp/email and cost little to store and send.

Photos are what make a PDF big, so the work is done on images:
  • `jpeg_under`        — encode a photo as a JPEG no bigger than a budget
                          (lowers quality first, then the size).
  • `image_to_pdf`      — one photo -> a one-page PDF under the budget.
  • `fit_pdf_under`     — an existing PDF (generated, or uploaded by the admin)
                          is re-saved with its photos recompressed, step by
                          step, until it fits. Text and drawings are untouched,
                          and a PDF already small enough is returned as it is.

PyMuPDF isn't safe across threads: every function takes pdf_fill.FITZ_LOCK.
"""
import io

import fitz  # PyMuPDF
from PIL import Image, ImageOps

from .pdf_fill import FITZ_LOCK

DOC_MAX_BYTES = 300 * 1024
# The stamped NP page is delivered in front of the NP Agreement (one PDF), so it
# gets what the agreement leaves of the 300 KB.
NP_STAMP_MAX_BYTES = 100 * 1024

# (resolution the photo is kept at where it is printed, JPEG quality); tried in
# order until the PDF fits. 150 dpi is crisp on paper; 72 dpi still reads.
_STEPS = ((200, 75), (150, 65), (120, 55), (100, 50), (85, 45), (72, 40))
# Images this small are left alone (logos, the stamp, the signature).
_SMALL_IMAGE_BYTES = 12 * 1024


def jpeg_under(img: Image.Image, max_bytes: int, max_px: int = 1600) -> bytes:
    """`img` as a JPEG of at most `max_bytes`: quality 80 → 45, then 80 % of
    the size at a time. Always returns something (the smallest tried)."""
    img = img.convert("RGB") if img.mode not in ("RGB", "L") else img
    if max(img.size) > max_px:
        img = img.copy()
        img.thumbnail((max_px, max_px), Image.LANCZOS)
    best = None
    while True:
        for quality in (80, 70, 60, 50, 45):
            out = io.BytesIO()
            img.save(out, format="JPEG", quality=quality, optimize=True)
            data = out.getvalue()
            if best is None or len(data) < len(best):
                best = data
            if len(data) <= max_bytes:
                return data
        if max(img.size) <= 400:
            return best
        img = img.resize((max(1, int(img.width * 0.8)), max(1, int(img.height * 0.8))), Image.LANCZOS)


def open_photo(raw: bytes, max_px: int) -> Image.Image:
    """Decode a phone photo, upright (EXIF rotation applied), RGB, at most
    `max_px` on its long side. Raises ValueError when it isn't an image."""
    try:
        img = Image.open(io.BytesIO(raw))
        img.draft("RGB", (max_px, max_px))   # big JPEGs decode at reduced size
        img = ImageOps.exif_transpose(img)
    except Exception as e:
        raise ValueError("not an image") from e
    if img.mode != "RGB":
        background = Image.new("RGB", img.size, "white")
        rgba = img.convert("RGBA")
        background.paste(rgba, mask=rgba.split()[-1])
        img = background
    img.thumbnail((max_px, max_px), Image.LANCZOS)
    return img


# The installation photo page: the photo fills an A4 page (portrait or
# landscape, as the photo is) with a small margin.
_A4 = (595, 842)
_MARGIN = 24


def image_to_pdf(raw: bytes, max_bytes: int = DOC_MAX_BYTES, max_px: int = 1600) -> bytes:
    """One photo -> a one-page A4 PDF of at most `max_bytes`."""
    img = open_photo(raw, max_px)
    jpeg = jpeg_under(img, max_bytes - 4 * 1024, max_px)   # ~1 KB of PDF around it
    w, h = _A4 if img.height >= img.width else _A4[::-1]
    with FITZ_LOCK:
        doc = fitz.open()
        try:
            page = doc.new_page(width=w, height=h)
            page.insert_image(fitz.Rect(_MARGIN, _MARGIN, w - _MARGIN, h - _MARGIN),
                              stream=jpeg, keep_proportion=True)
            return doc.tobytes(garbage=3, deflate=True)
        finally:
            doc.close()


def _shown_width_pt(doc: fitz.Document, xref: int) -> float:
    """The widest the image is drawn anywhere in the document, in points."""
    widest = 0.0
    for page in doc:
        try:
            for rect in page.get_image_rects(xref):
                widest = max(widest, rect.width, rect.height)
        except Exception:
            pass
    return widest


def _recompress_images(doc: fitz.Document, dpi: int, quality: int) -> None:
    done = set()
    for page in doc:
        for info in page.get_images(full=True):
            xref, smask = info[0], info[1]
            if xref in done:
                continue
            done.add(xref)
            # Images with transparency (signature, vendor stamp) are small and
            # would lose their see-through background as a JPEG: leave them.
            if smask:
                continue
            try:
                raw_len = len(doc.xref_stream_raw(xref))
                if raw_len < _SMALL_IMAGE_BYTES:
                    continue
                pix = fitz.Pixmap(doc, xref)
                if pix.alpha or pix.n not in (1, 3, 4):
                    continue
                if pix.n == 4:                       # CMYK -> RGB
                    pix = fitz.Pixmap(fitz.csRGB, pix)
                mode = "L" if pix.n == 1 else "RGB"
                img = Image.frombytes(mode, (pix.width, pix.height), pix.samples)
                shown = _shown_width_pt(doc, xref)
                long_px = max(img.size)
                if shown:
                    long_px = min(long_px, max(1, int(shown / 72 * dpi)))
                if long_px < max(img.size):
                    img.thumbnail((long_px, long_px), Image.LANCZOS)
                out = io.BytesIO()
                img.save(out, format="JPEG", quality=quality, optimize=True)
                if out.tell() < raw_len:
                    page.replace_image(xref, stream=out.getvalue())
            except Exception as e:   # one odd image never fails the whole file
                print(f"compress: image {xref} left as it is ({e})")


def fit_pdf_under(data: bytes, max_bytes: int = DOC_MAX_BYTES) -> bytes:
    """`data` re-saved under `max_bytes` when it can be: first a clean re-save
    (drops duplicate fonts/images, e.g. after a merge), then photos
    recompressed at falling resolution/quality. Returns the original when it
    already fits, else the smallest version made (which may still be over the
    budget for a PDF that is big without its photos)."""
    if len(data) <= max_bytes:
        return data
    best = data
    with FITZ_LOCK:
        try:
            doc = fitz.open(stream=data, filetype="pdf")
        except Exception:
            return data
        try:
            out = doc.tobytes(garbage=4, deflate=True, deflate_images=True, deflate_fonts=True)
        finally:
            doc.close()
        if len(out) < len(best):
            best = out
        for dpi, quality in _STEPS:
            if len(best) <= max_bytes:
                break
            doc = fitz.open(stream=data, filetype="pdf")
            try:
                _recompress_images(doc, dpi, quality)
                out = doc.tobytes(garbage=4, deflate=True, deflate_images=True, deflate_fonts=True)
            finally:
                doc.close()
            if len(out) < len(best):
                best = out
    if len(best) > max_bytes:
        print(f"compress: PDF is {len(best) // 1024} KB, over the {max_bytes // 1024} KB budget")
    return best
