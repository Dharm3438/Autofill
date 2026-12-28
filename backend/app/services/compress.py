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
import zlib

import fitz  # PyMuPDF
from PIL import Image, ImageChops, ImageOps

from .pdf_fill import FITZ_LOCK

DOC_MAX_BYTES = 300 * 1024
# The stamped NP page is delivered in front of the NP Agreement (one PDF), so it
# gets what the agreement leaves of the 300 KB.
NP_STAMP_MAX_BYTES = 100 * 1024
# ...so the generated NP Agreement keeps the rest: joined, they stay under 300 KB.
NP_AGREEMENT_MAX_BYTES = DOC_MAX_BYTES - NP_STAMP_MAX_BYTES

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


def _shown_sizes_pt(doc: fitz.Document) -> dict[tuple[int, int], float]:
    """{(width, height) in pixels: the longest side an image of that size is
    drawn at anywhere in the document, in points}. PyMuPDF can tie a drawn
    image to its object only by hashing its pixels every time it is drawn,
    which was 80 % of the work of compressing a DCR (its watermark is tiled
    down every page). Pixel size is enough: two images that share it both keep
    the resolution the larger one needs."""
    sizes: dict[tuple[int, int], float] = {}
    for page in doc:
        try:
            for info in page.get_image_info():
                rect = fitz.Rect(info["bbox"])
                key = (info["width"], info["height"])
                sizes[key] = max(sizes.get(key, 0.0), rect.width, rect.height)
        except Exception:
            pass
    return sizes


def _is_gray(img: Image.Image) -> bool:
    """An RGB image whose three channels are (nearly) the same — a scan or a
    grey watermark: stored as one grey channel it is a third of the size."""
    if img.mode != "RGB":
        return img.mode == "L"
    r, g, b = img.split()
    return max(ImageChops.difference(r, g).getextrema()[1],
               ImageChops.difference(g, b).getextrema()[1]) <= 8


def _store_image(doc: fitz.Document, xref: int, img: Image.Image, quality: int,
                 mask_xref: int = 0) -> int:
    """Write `img` into image object `xref` (same object, so every page that
    shows it keeps working) as a JPEG or Flate stream, whichever is smaller —
    JPEG for photos, Flate for text-like pictures (a watermark of digits).
    Returns the bytes stored."""
    jpeg = io.BytesIO()
    img.save(jpeg, format="JPEG", quality=quality, optimize=True)
    jpeg = jpeg.getvalue()
    flate = zlib.compress(img.tobytes(), 9)
    colour = "/DeviceGray" if img.mode == "L" else "/DeviceRGB"
    head = (f"<</Type/XObject/Subtype/Image/Width {img.width}/Height {img.height}"
            f"/ColorSpace{colour}/BitsPerComponent 8")
    if mask_xref:
        head += f"/SMask {mask_xref} 0 R"
    doc.update_object(xref, head + ">>")
    if len(jpeg) <= len(flate):
        doc.update_stream(xref, jpeg, compress=0)
        doc.xref_set_key(xref, "Filter", "/DCTDecode")
        return len(jpeg)
    doc.update_stream(xref, flate, compress=0)
    doc.xref_set_key(xref, "Filter", "/FlateDecode")
    return len(flate)


def _recompress_images(doc: fitz.Document, dpi: int, quality: int, sizes: dict[tuple[int, int], float]) -> None:
    done = set()
    for page in doc:
        for info in page.get_images(full=True):
            xref, smask = info[0], info[1]
            if xref in done:
                continue
            done.add(xref)
            try:
                head = doc.xref_object(xref, compressed=True)
                # Stencils and colour-key masks would lose their meaning when
                # rewritten: leave them (they are small anyway).
                if "/ImageMask true" in head or "/Mask" in head.replace("/SMask", ""):
                    continue
                raw_len = len(doc.xref_stream_raw(xref))
                if smask:
                    raw_len += len(doc.xref_stream_raw(smask))
                if raw_len < _SMALL_IMAGE_BYTES:
                    continue
                pix = fitz.Pixmap(doc, xref)
                if pix.alpha:
                    pix = fitz.Pixmap(pix, 0)
                if pix.n not in (1, 3, 4):
                    continue
                if pix.n == 4:                       # CMYK -> RGB
                    pix = fitz.Pixmap(fitz.csRGB, pix)
                img = Image.frombytes("L" if pix.n == 1 else "RGB", (pix.width, pix.height), pix.samples)
                mask = None
                if smask:
                    # Transparency (signature, stamp, logos, the DCR's
                    # watermark): the picture and its mask are both scaled
                    # down, and the see-through background is kept.
                    mpix = fitz.Pixmap(doc, smask)
                    if mpix.n != 1 or mpix.alpha:
                        continue
                    mask = Image.frombytes("L", (mpix.width, mpix.height), mpix.samples)
                shown = sizes.get(img.size, 0.0)
                long_px = max(img.size)
                if shown:
                    long_px = min(long_px, max(1, int(shown / 72 * dpi)))
                if long_px < max(img.size):
                    img.thumbnail((long_px, long_px), Image.LANCZOS)
                if _is_gray(img):
                    img = img.convert("L")
                if mask is not None and mask.size != img.size:
                    mask = mask.resize(img.size, Image.LANCZOS)
                stored = _store_image(doc, xref, img, quality, smask if mask is not None else 0)
                if mask is not None:
                    doc.update_object(smask, f"<</Type/XObject/Subtype/Image/Width {mask.width}"
                                             f"/Height {mask.height}/ColorSpace/DeviceGray/BitsPerComponent 8>>")
                    doc.update_stream(smask, mask.tobytes(), compress=1)
                    stored += len(doc.xref_stream_raw(smask))
                if stored >= raw_len:
                    print(f"compress: image {xref} did not shrink ({raw_len} -> {stored} bytes)")
            except Exception as e:   # one odd image never fails the whole file
                print(f"compress: image {xref} left as it is ({e})")


def _clean_save(doc: fitz.Document) -> bytes:
    return doc.tobytes(garbage=4, deflate=True, deflate_images=True, deflate_fonts=True)


def _subset_fonts(data: bytes) -> bytes:
    """`data` with every embedded font cut down to the letters it uses — a
    portal PDF (the DCR) carries 150-200 KB of fonts. Text and its look are
    unchanged. Returns `data` when it can't be done."""
    doc = fitz.open(stream=data, filetype="pdf")
    try:
        doc.subset_fonts()
        return _clean_save(doc)
    except Exception as e:
        print(f"compress: fonts left as they are ({e})")
        return data
    finally:
        doc.close()


def first_page_only(data: bytes) -> tuple[bytes, int]:
    """(`data` cut to its first page, how many pages it had). A one-page PDF is
    returned as it is. Raises ValueError when the PDF can't be opened (damaged,
    or locked with a password)."""
    with FITZ_LOCK:
        try:
            doc = fitz.open(stream=data, filetype="pdf")
        except Exception as e:
            raise ValueError("not a readable PDF") from e
        out = fitz.open()
        try:
            if doc.needs_pass or not doc.page_count:
                raise ValueError("not a readable PDF")
            pages = doc.page_count
            if pages == 1:
                return data, 1
            out.insert_pdf(doc, to_page=0)
            return _clean_save(out), pages
        finally:
            out.close()
            doc.close()


def fit_pdf_under(data: bytes, max_bytes: int = DOC_MAX_BYTES) -> bytes:
    """`data` re-saved under `max_bytes` when it can be, in this order (each
    only while still over): a clean re-save (drops duplicate fonts/images,
    e.g. after a merge), fonts cut to the letters used, then images —
    photos, logos, watermarks, transparent ones too — recompressed at falling
    resolution/quality. Returns the original when it already fits, else the
    smallest version made (which may still be over the budget for a PDF that
    is big without its images)."""
    if len(data) <= max_bytes:
        return data
    best = data
    with FITZ_LOCK:
        try:
            doc = fitz.open(stream=data, filetype="pdf")
        except Exception:
            return data
        try:
            out = _clean_save(doc)
        finally:
            doc.close()
        if len(out) < len(best):
            best = out
        base = data
        if len(best) > max_bytes:
            subset = _subset_fonts(best)
            if len(subset) < len(best):
                best = base = subset
        sizes = None   # the same for every step: each starts from `base`
        for dpi, quality in _STEPS:
            if len(best) <= max_bytes:
                break
            doc = fitz.open(stream=base, filetype="pdf")
            try:
                if sizes is None:
                    sizes = _shown_sizes_pt(doc)
                _recompress_images(doc, dpi, quality, sizes)
                out = _clean_save(doc)
            finally:
                doc.close()
            if len(out) < len(best):
                best = out
    if len(best) > max_bytes:
        print(f"compress: PDF is {len(best) // 1024} KB, over the {max_bytes // 1024} KB budget")
    return best
