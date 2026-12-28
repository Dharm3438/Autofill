"""
Document generation service.
Fills DOCX templates with customer data and converts to PDF.

PDF conversion uses LibreOffice headless on every platform (Windows, macOS,
Linux) so local output is byte-for-byte the same engine as production, where
the Docker image ships LibreOffice. There is intentionally no docx2pdf / MS
Word path — keeping a single conversion stack means "looks right locally"
also means "looks right in prod".

With DOCGEN_ENGINE=pdf, documents that have a prebuilt PDF template in
DOCS/pdf/ (made by scripts/build_pdf_templates.py) skip DOCX + LibreOffice and
are filled directly by pdf_fill.py. The DOCX stays the editable source.
"""
import io
import os
import re
import shutil
import zipfile
import asyncio
import tempfile
import subprocess
from functools import lru_cache
from pathlib import Path
import fitz  # PyMuPDF
from docx import Document
from docx.shared import Inches

from . import storage, pdf_fill
from .compress import DOC_MAX_BYTES, NP_AGREEMENT_MAX_BYTES, NP_STAMP_MAX_BYTES, fit_pdf_under
from .pdf_work import generation_slot, run_pdf
from .formatting import document_value, document_value_with_unit
from ..models.customer import field_label
from ..core.config import settings

TEMPLATE_DIR = Path(__file__).parent.parent.parent / "DOCS"

# Bump whenever what the documents print changes (a template, a field's format,
# units...). Every generation stores it on the customer as `docs_version`; the
# signing link remakes documents made with an older version first, so the
# customer never reviews an out-of-date layout.
#   2 = units on capacities/watts (3.3 kW, 600 W), documents under 300 KB
DOCS_VERSION = 2

SIGNATURE_KEY = "signature.png"
PHOTO_KEY = "photo.jpg"
# Customer Aadhaar card images collected on the signing page.
AADHAR_FRONT_KEY = "aadhar_front.jpg"
AADHAR_BACK_KEY = "aadhar_back.jpg"

TEMPLATES = {
    "Annexure_1":           "TEMPELATE_Annexure.docx",
    "Aadhar":               "Aadhar.docx",
    "WCR":                  "WCR.docx",
    "Annexure_3":           "Annexure-3-Net-Metering.docx",
    "NP_Agreement":         "np_agreement.docx",
    "NP_Agreement_First_Page": "np_agreement_first_page.docx",
    # DCR is no longer auto-generated — the admin uploads the official
    # government DCR PDF (see uploads router / DCR_UPLOAD_KEY below).
}

# ── Admin-uploaded documents (stored under a protected sub-prefix) ────────────
# These live under customers/{id}/uploads/ so the "delete all PDFs before
# regeneration" step never wipes them when the customer signs.
UPLOAD_PREFIX = "uploads/"
INSTALLATION_UPLOAD_KEY = UPLOAD_PREFIX + "installation.pdf"
DCR_UPLOAD_KEY          = UPLOAD_PREFIX + "dcr.pdf"
NP_STAMP_UPLOAD_KEY     = UPLOAD_PREFIX + "np_first_page_stamped.pdf"
# The agreement made on its own (services/agreement.py): the signature the
# customer sent for it, and the last copies made. Never in the bundle.
AGREEMENT_SIGNATURE_KEY = UPLOAD_PREFIX + "agreement_signature.png"
AGREEMENT_SIGNED_KEY    = UPLOAD_PREFIX + "agreement_signed.pdf"
AGREEMENT_PRINT_KEY     = UPLOAD_PREFIX + "agreement_print.pdf"
# Aadhaar photos the office added (services/office_docs.py), until they are built in.
OFFICE_AADHAR_FRONT_KEY = UPLOAD_PREFIX + "office_aadhar_front.jpg"
OFFICE_AADHAR_BACK_KEY  = UPLOAD_PREFIX + "office_aadhar_back.jpg"

# Filenames for the uploaded extras in the delivered bundle: the customer's
# name first, like the generated ones ("Ramesh Patil_DCR.pdf"); the bare names
# only when the name is unknown.
INSTALLATION_OUT_NAME = "Customer_Installation_Photo.pdf"
DCR_OUT_NAME          = "DCR.pdf"
INSTALLATION_OUT_SUFFIX = "_Installation_Photo.pdf"
DCR_OUT_SUFFIX          = "_DCR.pdf"


def upload_out_names(customer_name=None) -> tuple[str, str]:
    """(installation photo, DCR) file names in the bundle for this customer."""
    name = sanitize(customer_name or "")
    if not name:
        return INSTALLATION_OUT_NAME, DCR_OUT_NAME
    return name + INSTALLATION_OUT_SUFFIX, name + DCR_OUT_SUFFIX

# WCR and Aadhaar declaration are delivered as a single combined PDF (WCR pages
# first, then the Aadhaar declaration). They are filled and converted as separate
# templates, then merged into one file before upload so every downstream view
# (signing-page review, admin doc list, delivered bundle) shows just one document.
COMBINED_WCR_AADHAR_TYPE = "WCR_Aadhar"

# The number in front of each file in the download zip ("1_Ramesh Patil_WCR_Aadhar.pdf"),
# so the unzipped folder lists them in the order of the DISCOM portal's
# "List of Documents To Upload" (1-6), then the papers it doesn't ask for. Fixed
# per document: a missing one leaves its number out. The quotation's number is
# also in frontend/src/utils/directDownload.js. Files in R2 have no number.
ZIP_ORDER = {
    COMBINED_WCR_AADHAR_TYPE: 1,   # Work Completion Report
    "Annexure_1": 2,               # Installation Report
    "DCR": 3,
    "Annexure_3": 4,               # Net Agreement Bond
    "Datasheet": 5,
    "Installation_Photo": 6,
    "NP_Agreement": 7,
    "Quotation": 8,
}


def zip_name(doc_type: str | None, name: str) -> str:
    """`name` with its document's number in front; unnumbered when unknown."""
    number = ZIP_ORDER.get(doc_type)
    return f"{number}_{name}" if number else name


WCR_DOC_TYPE = "WCR"
AADHAR_DOC_TYPE = "Aadhar"

# Internal artifacts that are never delivered to the customer.
HIDDEN_DOC_NAMES = {SIGNATURE_KEY, PHOTO_KEY, AADHAR_FRONT_KEY, AADHAR_BACK_KEY}
# Generated, unstamped NP first page — for the admin to print only.
NP_FIRST_PAGE_SUFFIX = "_NP_Agreement_First_Page.pdf"
# Base NP agreement (pages 2+). The stamped first page is merged in front of it.
NP_AGREEMENT_SUFFIX = "_NP_Agreement.pdf"


def pdf_budget(name: str) -> int:
    """The most bytes a customer's stored PDF may take (services/compress.py):
    300 KB, less for the two parts joined at delivery."""
    if name.endswith(NP_AGREEMENT_SUFFIX):
        return NP_AGREEMENT_MAX_BYTES
    if name == NP_STAMP_UPLOAD_KEY.rsplit("/", 1)[-1] or name.endswith(NP_FIRST_PAGE_SUFFIX):
        return NP_STAMP_MAX_BYTES   # either goes in front of the agreement
    return DOC_MAX_BYTES

# Short markers for use INSIDE a sentence. A marker's printed width in Word is
# the room its value gets on the PDF template (the marker is erased and the
# value written in its place), so "${AGREEMENT_SYSTEM_COST}$" left a 66 mm hole
# for "2,40,000". A short marker sized to the value keeps the sentence intact.
# Table cells can keep the full names. Both engines accept either form.
SHORT_MARKERS = {
    "KW":       "SOLAR_CAPACITY",
    "SKW":      "SANCTIONED_CAPACITY",
    "IKW":      "INVERTER_CAPACITY",
    "WP":       "PANEL_WATT",
    "NOP":      "NO_OF_PANEL",
    "TPC":      "TOTAL_PANEL_CAPACITY",
    "COST":     "AGREEMENT_SYSTEM_COST",
    "APPDT":    "CONSUMER_APP_DATE",
    "INSTDT":   "INSTALLATION_DATE",
    "CONNO":    "CONSUMER_NO",
    "CITY":     "INSTALLATION_CITY",
    "DIST":     "INSTALLATION_DISTRICT",
    "OFFICE":   "DISCOM_REGISTERED_OFFICE",
    "IMAKE":    "INVERTER_MAKE",
    "PMAKE":    "PANEL_COMPANY",
}


# Short markers whose template text has NO unit after them, so the value
# carries it: NP Agreement "${PMAKE}$ make ${TPC}$ MONO HALF CUT ..." -> "5.4 kWp".
# Every other short marker is followed by its unit in the template
# ("${KW}$ kWp", "${WP}$ WP", "${IKW}$ KW model") and prints the bare number.
SHORT_MARKERS_WITH_UNIT = {"TPC"}


def field_key(marker: str) -> str:
    """The customer field a ${MARKER}$ stands for (short markers resolved)."""
    return SHORT_MARKERS.get(marker, marker)


# The organisation's signed stamp: the same image on every document, at the
# vendor's signature place (${VENDOR_STAMP}$ in the templates).
VENDOR_STAMP_PATH = TEMPLATE_DIR / "vendor_stamp.png"

# Images that float over blank space instead of sitting in the text line, in
# BOTH engines, so they never push the text down: box (width, height) in
# points; the image's bottom sits on the marker's line and it grows upward.
# Leave that much blank space above the marker in Word.
FLOATING_IMAGES = {
    "CUSTOMER_SIGN": (90, 40),
    "VENDOR_STAMP":  (72, 72),    # 1 inch square, the same on every document
    "AADHAR_FRONT":  (200, 126),
    "AADHAR_BACK":   (200, 126),
}
# Images whose markers share a line sit side by side, 8 pt apart: the PDF
# builder moves the second one right of the first; in Word the second marker
# is a space after the first, so its picture is shifted by one box + gap.
FLOAT_SIDE_BY_SIDE_GAP = 8

# placeholder -> (image-key, render width)
IMAGE_PLACEHOLDERS = {
    "${CUSTOMER_SIGN}$":   ("signature",    Inches(1.25)),
    "${VENDOR_STAMP}$":    ("vendor_stamp", Inches(1.0)),
    "${CUSTOMER_PHOTO}$":  ("photo",        Inches(2.5)),
    # Aadhaar card images uploaded by the customer on the signing page.
    # Kept under half the ~6.27in usable page width so FRONT and BACK sit
    # side by side on one line (at 3.0in each they overflowed and wrapped).
    "${AADHAR_FRONT}$":    ("aadhar_front", Inches(2.8)),
    "${AADHAR_BACK}$":     ("aadhar_back",  Inches(2.8)),
}


def sanitize(name: str) -> str:
    return re.sub(r'[\\/*?:"<>|]', "_", str(name)).strip()


def build_replacements(customer: dict) -> dict:
    """${FIELD}$ -> printed text. Formatting (DD-MM-YYYY dates, 1,50,000
    amounts, kW / W) lives in services/formatting.py.

    Full markers (table cells: "Capacity of solar PV system (KW) | ${SOLAR_CAPACITY}$")
    print the value WITH its unit ("5.4 kW", "540 W", "5.4 kWp"). Short markers sit
    inside sentences whose template already has the unit after them
    ("${KW}$ kWp capacity"), so they print the bare number — except
    SHORT_MARKERS_WITH_UNIT."""
    fields = {
        key: value for key, value in customer.items()
        if not key.startswith("_") and value is not None and not isinstance(value, (dict, list))
    }
    out = {f"${{{key}}}$": document_value_with_unit(key, value) for key, value in fields.items()}
    for short, key in SHORT_MARKERS.items():
        if key in fields:
            fmt = document_value_with_unit if short in SHORT_MARKERS_WITH_UNIT else document_value
            out[f"${{{short}}}$"] = fmt(key, fields[key])
    return out


# ── Placeholder discovery & pre-generation validation ─────────────────────────
# Templates use ${FIELD_NAME}$ placeholders. Before generating we scan every
# template, collect the data fields each one needs, and confirm the customer has
# a non-blank value for all of them — otherwise the produced documents would
# carry leftover ${...}$ markers or blanks. Templates are read only, never
# modified, here.

# Matches a single ${FIELD_NAME}$ placeholder and captures FIELD_NAME.
_PLACEHOLDER_RE = re.compile(r"\$\{([A-Za-z0-9_]+)\}\$")

# These placeholders are filled with images collected on the signing page (the
# customer's signature, photo and Aadhaar card scans), not from the customer
# data form, so they are intentionally excluded from the data-field check.
IMAGE_FIELD_KEYS = {k.strip("${}$") for k in IMAGE_PLACEHOLDERS}

# Friendly, admin-facing labels for each generated document.
DOCUMENT_LABELS = {
    "Annexure_1":              "Annexure-1 — Solar Installation Declaration",
    "Aadhar":                  "Aadhaar Declaration",
    "WCR":                     "Work Completion Report",
    "Annexure_3":              "Annexure-3 — Net Metering",
    "NP_Agreement":            "Net-Metering Agreement",
    "NP_Agreement_First_Page": "Net-Metering Agreement (First Page)",
}

def document_label(doc_type: str) -> str:
    """Human-readable label for a generated document type."""
    return DOCUMENT_LABELS.get(doc_type) or doc_type.replace("_", " ")


def _placeholders_in_template(template_path: Path) -> set[str]:
    """
    Return the set of field keys referenced by ${...}$ placeholders in a single
    template (paragraphs + table cells). Image placeholders are excluded — only
    data fields the admin fills in are returned.
    """
    doc = Document(template_path)
    keys: set[str] = set()

    def scan(paragraph):
        # Join runs so placeholders split across runs are still detected — this
        # mirrors how process_paragraph reconstructs the text before replacing.
        text = "".join(r.text for r in paragraph.runs)
        keys.update(field_key(k) for k in _PLACEHOLDER_RE.findall(text))

    for para in doc.paragraphs:
        scan(para)
    for table in doc.tables:
        for row in table.rows:
            for cell in row.cells:
                for para in cell.paragraphs:
                    scan(para)

    return keys - IMAGE_FIELD_KEYS


@lru_cache(maxsize=1)
def required_fields_by_document() -> dict[str, frozenset]:
    """
    Map each generated document type to the set of data fields it requires,
    discovered by scanning the templates. Cached because the templates don't
    change at runtime. Missing template files are skipped (they simply won't be
    generated either).
    """
    result: dict[str, frozenset] = {}
    for doc_type, template_file in TEMPLATES.items():
        template_path = TEMPLATE_DIR / template_file
        if not template_path.exists():
            continue
        result[doc_type] = frozenset(_placeholders_in_template(template_path))
    return result


def _has_value(customer: dict, key: str) -> bool:
    """True when the customer has a non-blank value for `key`."""
    value = customer.get(key)
    if value is None:
        return False
    return str(value).strip() != ""


# Details only known once the system is installed: the missing-fields popup
# offers them as optional.
AFTER_INSTALLATION_FIELDS = frozenset({"INVERTER_SR_NO", "INSTALLATION_DATE"})
# Documents delivered as one file: leaving out either leaves out both.
AGREEMENT_DOCS = ("NP_Agreement", "NP_Agreement_First_Page")
DELIVERED_TOGETHER = ((WCR_DOC_TYPE, AADHAR_DOC_TYPE), AGREEMENT_DOCS)


def agreement_optional(customer: dict) -> bool:
    """A Commercial customer doesn't have to have the NP Agreement."""
    return customer.get("INSTALLATION_TYPE") == "Commercial"


def agreement_wanted(customer: dict) -> bool:
    """Is the NP Agreement part of this customer's documents? Always, except
    for a Commercial customer: only once its stamped page 1 is uploaded."""
    return not agreement_optional(customer) or bool((customer.get("uploads") or {}).get("np_stamp"))


def required_fields_for(customer: dict) -> dict[str, frozenset]:
    """required_fields_by_document for the documents this customer gets."""
    wanted = agreement_wanted(customer)
    return {t: fields for t, fields in required_fields_by_document().items()
            if wanted or t not in AGREEMENT_DOCS}


def documents_on_hold(customer: dict) -> dict[str, list[str]]:
    """Documents a generation leaves out for now: doc type -> the blank fields
    it waits for (sorted). Each document waits only for its own details (a
    blank application number holds the WCR, never the NP Agreement); documents
    delivered as one file wait together. Empty when every document can be made.
    The signing link waits until every document exists (routers/signing.py)."""
    held: dict[str, list[str]] = {}
    for doc_type, fields in required_fields_for(customer).items():
        waiting = sorted(k for k in fields if not _has_value(customer, k))
        if waiting:
            held[doc_type] = waiting
    for group in DELIVERED_TOGETHER:
        waiting = sorted({k for doc_type in group for k in held.get(doc_type, ())})
        if waiting:
            held.update({doc_type: waiting for doc_type in group})
    return held


def generation_blocked(customer: dict) -> dict | None:
    """The missing-fields report (validate_customer_for_generation) when not a
    single document can be made yet; None when at least one can."""
    if set(documents_on_hold(customer)) < set(required_fields_for(customer)):
        return None
    return validate_customer_for_generation(customer, allow_later=True) or validate_customer_for_generation(customer)


def optional_fields_report(customer: dict) -> list[dict]:
    """The blank after-installation details, for the missing-fields popup: they
    don't stop the run, but filling them in there makes the held documents too.
    [{key, label, documents: [label, ...]}]"""
    held = documents_on_hold(customer)
    by_field: dict[str, list[str]] = {}
    for doc_type, keys in held.items():
        for key in keys:
            if key in AFTER_INSTALLATION_FIELDS:
                by_field.setdefault(key, []).append(document_label(doc_type))
    return [
        {"key": key, "label": field_label(key), "documents": sorted(docs)}
        for key, docs in sorted(by_field.items(), key=lambda kv: field_label(kv[0]))
    ]


def held_summary(held: dict[str, list[str]]) -> list[dict]:
    """documents_on_hold as stored on the customer / shown to the admin:
    [{document, fields: [label, ...]}] in a fixed order."""
    return [
        {"document": document_label(doc_type), "fields": [field_label(k) for k in keys]}
        for doc_type, keys in sorted(held.items(), key=lambda kv: document_label(kv[0]))
    ]


def held_message(held: dict[str, list[str]]) -> str:
    """Which documents wait, each with the details it needs."""
    by_fields: dict[tuple, list[str]] = {}
    for doc_type in sorted(held, key=document_label):
        by_fields.setdefault(tuple(held[doc_type]), []).append(document_label(doc_type))
    parts = [f"{' + '.join(docs)} (needs {', '.join(field_label(k) for k in keys)})"
             for keys, docs in by_fields.items()]
    return f"Not made yet: {'; '.join(parts)}. Fill these in, then build the documents again."


def validate_customer_for_generation(customer: dict, allow_later: bool = False) -> dict | None:
    """
    Check that the customer has a value for every data field the templates need.
    allow_later=True ignores AFTER_INSTALLATION_FIELDS. An unsigned customer's
    run isn't stopped by this: see generation_blocked / documents_on_hold.

    Returns None when everything required is present. Otherwise returns a
    structured report the API/UI can show:
        {
          "missing_fields": [
            {"key": "SOLAR_CAPACITY", "label": "Solar Capacity",
             "documents": ["Work Completion Report", ...]},
            ...
          ],
          "documents": [
            {"document": "Work Completion Report",
             "missing": [{"key": "...", "label": "..."}], ...},
            ...
          ],
        }
    """
    required = required_fields_for(customer)

    # field key -> document types that need it and are missing it
    missing_field_docs: dict[str, list[str]] = {}
    # document type -> missing field keys
    missing_by_doc: dict[str, list[str]] = {}

    for doc_type, fields in required.items():
        for key in fields:
            if allow_later and key in AFTER_INSTALLATION_FIELDS:
                continue
            if not _has_value(customer, key):
                missing_field_docs.setdefault(key, []).append(doc_type)
                missing_by_doc.setdefault(doc_type, []).append(key)

    if not missing_field_docs:
        return None

    missing_fields = [
        {
            "key": key,
            "label": field_label(key),
            "documents": [document_label(dt) for dt in sorted(doc_types)],
        }
        for key, doc_types in sorted(missing_field_docs.items(), key=lambda kv: field_label(kv[0]))
    ]

    documents = [
        {
            "document": document_label(doc_type),
            "missing": [
                {"key": key, "label": field_label(key)}
                for key in sorted(keys, key=field_label)
            ],
        }
        for doc_type, keys in sorted(missing_by_doc.items(), key=lambda kv: document_label(kv[0]))
    ]

    return {"missing_fields": missing_fields, "documents": documents}


_EMU_PER_PT = 12700


def _float_picture(run, img_path: Path, box: tuple[float, float], dx: float = 0) -> None:
    """
    Add `img_path` to `run` as a floating picture (no text wrapping), fitted
    into `box` (points) keeping its aspect ratio, its bottom on the run's line
    and growing upward. The PDF engine places FLOATING_IMAGES the same way, so
    the image never moves the text in either engine.
    """
    from PIL import Image
    from docx.oxml import parse_xml
    from docx.oxml.ns import nsdecls, qn
    from docx.shared import Pt

    with Image.open(img_path) as im:
        iw, ih = im.size
    scale = min(box[0] / iw, box[1] / ih)
    w, h = iw * scale, ih * scale
    # Centred in its box, like PyMuPDF's insert_image(keep_proportion=True).
    dx += (box[0] - w) / 2
    dy = (box[1] - h) / 2
    run.add_picture(str(img_path), width=Pt(w), height=Pt(h))
    inline = run._r.findall(".//" + qn("wp:inline"))[-1]
    line_h = 14                                   # ~ a 11-12 pt text line
    anchor = parse_xml(
        f'<wp:anchor {nsdecls("wp")} distT="0" distB="0" distL="0" distR="0" simplePos="0" '
        f'relativeHeight="251660000" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">'
        f'<wp:simplePos x="0" y="0"/>'
        f'<wp:positionH relativeFrom="character"><wp:posOffset>{int(dx * _EMU_PER_PT)}</wp:posOffset></wp:positionH>'
        f'<wp:positionV relativeFrom="line"><wp:posOffset>{int((line_h - box[1] + dy) * _EMU_PER_PT)}</wp:posOffset></wp:positionV>'
        f'<wp:extent cx="{int(w * _EMU_PER_PT)}" cy="{int(h * _EMU_PER_PT)}"/>'
        f'<wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/></wp:anchor>'
    )
    for tag in ("wp:docPr", "wp:cNvGraphicFramePr", "a:graphic"):
        el = inline.find(qn(tag))
        if el is not None:
            anchor.append(el)
    inline.getparent().replace(inline, anchor)


def with_fixed_images(images: dict) -> dict:
    """The customer's images plus the ones every document carries (the stamp)."""
    out = dict(images or {})
    if VENDOR_STAMP_PATH.exists():
        out["vendor_stamp"] = VENDOR_STAMP_PATH
    return out


def _split_run(run, offset: int) -> None:
    """Split `run` in two at `offset` (its text before / after), same formatting."""
    import copy
    from docx.text.run import Run
    text = run.text
    clone = copy.deepcopy(run._r)
    run._r.addnext(clone)
    run.text = text[:offset]
    Run(clone, run._parent).text = text[offset:]


def _isolate(paragraph, start: int, end: int) -> list:
    """Split runs so paragraph text [start, end) is covered by whole runs; return them."""
    for cut in (end, start):
        pos = 0
        for r in paragraph.runs:
            t = r.text
            if pos < cut < pos + len(t):
                _split_run(r, cut - pos)
                break
            pos += len(t)
    out, pos = [], 0
    for r in paragraph.runs:
        n = len(r.text)
        if n and pos >= start and pos + n <= end:
            out.append(r)
        pos += n
    return out


def process_paragraph(paragraph, replacements: dict, images: dict):
    """
    Replace the ${...}$ markers in one paragraph IN PLACE: only the runs that
    make up a marker change; every other run keeps its own formatting (bold
    "CHALISGAON", the underlined vendor name...). A value takes the formatting
    of the marker's first run, bolded, the same font the PDF engine uses.
    """
    all_keys = list(replacements.keys()) + list(IMAGE_PLACEHOLDERS.keys())
    if not any(k in paragraph.text for k in all_keys):
        return
    pattern = re.compile("|".join(re.escape(k) for k in sorted(all_keys, key=len, reverse=True)))
    last_float_at = None     # where the previous floating picture's marker was
    while True:
        m = pattern.search("".join(r.text for r in paragraph.runs))
        if not m:
            return
        runs = _isolate(paragraph, *m.span())
        if not runs:
            return
        first = runs[0]
        for r in runs[1:]:
            r._r.getparent().remove(r._r)
        part = m.group(0)
        first.text = ""
        if part in IMAGE_PLACEHOLDERS:
            img_key, width = IMAGE_PLACEHOLDERS[part]
            img_path = images.get(img_key)
            if img_path and Path(img_path).exists():
                try:
                    floating = FLOATING_IMAGES.get(part.strip("${}$"))
                    if floating:
                        # A second picture right after the first (only a space
                        # between the markers) goes beside it, not on top of it.
                        between = "".join(r.text for r in paragraph.runs)[last_float_at or 0:m.start()]
                        dx = 0
                        if last_float_at is not None and between and not between.strip(" \xa0"):
                            dx = floating[0] + FLOAT_SIDE_BY_SIDE_GAP - 2.5   # less the space's width
                        _float_picture(first, Path(img_path), floating, dx)
                        last_float_at = m.start()
                    else:
                        first.add_picture(str(img_path), width=width)
                except Exception as e:
                    print(f"Failed to embed image {img_path}: {e}")
            # else: leave blank — image not available yet
        else:
            first.text = replacements[part]
            first.bold = True  # filled values are always bolded


@lru_cache(maxsize=None)
def _sha256(path: Path) -> str:
    import hashlib
    return hashlib.sha256(path.read_bytes()).hexdigest()


@lru_cache(maxsize=None)
def _template_exists(path: Path) -> bool:
    """Cached disk check: generation runs on the event loop, and templates
    don't change while the server runs."""
    return path.exists()


def pdf_template_ready(doc_type: str) -> bool:
    """
    True when `doc_type` has a prebuilt PDF template built from the CURRENT
    DOCX. If someone edits the DOCX but forgets to rerun
    scripts/build_pdf_templates.py, the stale PDF is never used, so an old
    layout never ships (with the PDF engine on, generation fails instead).
    """
    if not pdf_fill.has_pdf_template(doc_type):
        return False
    fmap = pdf_fill.load_field_map(doc_type)
    if fmap.get("source_sha256") != _sha256(TEMPLATE_DIR / TEMPLATES[doc_type]):
        print(f"PDF template for {doc_type} is out of date with its DOCX; "
              "run scripts/build_pdf_templates.py.")
        return False
    return True


def pdf_engine_on() -> bool:
    return settings.DOCGEN_ENGINE.lower() != "docx"


def use_pdf_engine(doc_type: str) -> bool:
    return pdf_engine_on() and pdf_template_ready(doc_type)


def templates_not_ready() -> list[str]:
    """Documents (whose DOCX exists) without an up-to-date PDF template. With
    the PDF engine on these can't be made: there is no LibreOffice to fall
    back to, so generation refuses rather than ship a bundle missing them."""
    return [t for t, f in TEMPLATES.items()
            if _template_exists(TEMPLATE_DIR / f) and not pdf_template_ready(t)]


class TemplateNotReady(RuntimeError):
    pass


# The customer's images every signed document set must carry (the signing page
# collects all three; services/signed_docs.py decides "signed" from them).
SIGNING_IMAGES = ("signature", "aadhar_front", "aadhar_back")


class SignedDocsNotMade(RuntimeError):
    """A signed generation (`signed=True`) that couldn't put the customer's
    signature and Aadhaar photos on every document: an image couldn't be read,
    a document failed to fill, or an image wouldn't draw. Raised before
    anything in R2 is touched, so the stored documents stay as they were."""


def fill_pdf_document(doc_type: str, customer: dict, images: dict,
                      draw_boxes: bool = False) -> tuple[bytes, list[str]]:
    """
    Fill `doc_type`'s prebuilt PDF template. `customer` and `images` are the
    same inputs the DOCX path uses (images keyed "signature", "photo", ...).
    """
    # Same printed text as the DOCX path (DD-MM-YYYY dates, 1,50,000 amounts).
    values = {ph.strip("${}$"): text for ph, text in build_replacements(customer).items()}
    images = with_fixed_images(images)
    by_field = {}
    for placeholder, (img_key, _width) in IMAGE_PLACEHOLDERS.items():
        path = images.get(img_key)
        if path and Path(path).exists():
            by_field[placeholder.strip("${}$")] = Path(path)
    return pdf_fill.fill_pdf_template(doc_type, values, by_field, draw_boxes=draw_boxes)


def fill_template(template_path: Path, output_path: Path, replacements: dict, images: dict):
    images = with_fixed_images(images)
    doc = Document(template_path)
    for para in doc.paragraphs:
        process_paragraph(para, replacements, images)
    for table in doc.tables:
        for row in table.rows:
            for cell in row.cells:
                for para in cell.paragraphs:
                    process_paragraph(para, replacements, images)
    doc.save(output_path)


@lru_cache(maxsize=1)
def _find_soffice() -> str:
    """
    Locate the LibreOffice executable. Honours the LIBREOFFICE_PATH env var,
    then falls back to PATH, then to the usual per-OS install locations.
    Raises RuntimeError with install guidance if LibreOffice is missing.
    """
    override = os.environ.get("LIBREOFFICE_PATH")
    if override and Path(override).exists():
        return override

    for name in ("soffice", "libreoffice"):
        found = shutil.which(name)
        if found:
            return found

    candidates = [
        # Windows
        r"C:\Program Files\LibreOffice\program\soffice.exe",
        r"C:\Program Files (x86)\LibreOffice\program\soffice.exe",
        # macOS
        "/Applications/LibreOffice.app/Contents/MacOS/soffice",
        # Linux (when not on PATH)
        "/usr/bin/soffice",
        "/usr/bin/libreoffice",
        "/opt/libreoffice/program/soffice",
    ]
    for path in candidates:
        if Path(path).exists():
            return path

    raise RuntimeError(
        "LibreOffice not found. Install it so DOCX→PDF works the same as prod:\n"
        "  Windows: winget install --id TheDocumentFoundation.LibreOffice\n"
        "  macOS:   brew install --cask libreoffice\n"
        "  Linux:   apt-get install libreoffice\n"
        "Or set LIBREOFFICE_PATH to the soffice executable."
    )


def convert_docx_to_pdf(docx_path: Path) -> bool:
    """
    Convert a single DOCX to a PDF beside it using LibreOffice headless.

    Thin wrapper over convert_docx_batch — kept for single-file callers
    (e.g. the docgen_test.py harness). For generating a customer's full set,
    use convert_docx_batch so LibreOffice only starts up once.
    """
    produced = convert_docx_batch([docx_path], docx_path.parent)
    return docx_path.with_suffix(".pdf") in produced


def convert_docx_batch(docx_paths: list[Path], outdir: Path) -> set[Path]:
    """
    Convert many DOCX files to PDF in a single LibreOffice invocation.

    LibreOffice's ~1–2s startup is the expensive part, so converting a whole
    customer's documents in one `soffice` call instead of one-per-file is the
    dominant doc-gen speedup. If one document is malformed LibreOffice still
    converts the rest, so we report success per-file by checking which PDFs
    actually landed in `outdir`.

    A throwaway user-profile dir is passed via -env:UserInstallation so the
    conversion never collides with (or hangs behind) a LibreOffice window the
    user may already have open, and so concurrent batches stay isolated.

    Returns the set of PDF paths that were produced.
    """
    docx_paths = [p for p in docx_paths if p.exists()]
    if not docx_paths:
        return set()

    expected = {outdir / (p.stem + ".pdf") for p in docx_paths}
    profile_dir = Path(tempfile.mkdtemp(prefix="lo_profile_"))
    profile_uri = profile_dir.as_uri()
    # One LibreOffice startup serves the whole batch; scale the timeout with the
    # number of files (with generous headroom) rather than the old flat 120s.
    timeout = min(120 + 30 * len(docx_paths), 600)
    try:
        soffice = _find_soffice()
        result = subprocess.run(
            [soffice, "--headless", "--nologo", "--nofirststartwizard",
             f"-env:UserInstallation={profile_uri}",
             "--convert-to", "pdf", "--outdir", str(outdir),
             *[str(p) for p in docx_paths]],
            capture_output=True, text=True, timeout=timeout,
        )
        if result.returncode != 0:
            print(f"LibreOffice batch error: {result.stderr.strip() or result.stdout.strip()}")
    except subprocess.TimeoutExpired:
        print(f"PDF batch conversion timed out ({len(docx_paths)} files)")
    except Exception as e:
        print(f"PDF batch conversion failed: {e}")
    finally:
        shutil.rmtree(profile_dir, ignore_errors=True)

    produced = {p for p in expected if p.exists()}
    for missing in expected - produced:
        print(f"PDF failed: {missing.stem}")
    return produced


# Customer images: generation key -> R2 file name under the customer's prefix.
# (photo.jpg is no longer saved or printed; old folders may still hold one,
# which HIDDEN_DOC_NAMES keeps out of the bundle.)
CUSTOMER_IMAGE_FILES = {
    "signature":    SIGNATURE_KEY,
    "aadhar_front": AADHAR_FRONT_KEY,
    "aadhar_back":  AADHAR_BACK_KEY,
}


async def generate_for_customer(customer: dict, image_bytes: dict | None = None, *,
                                signed: bool = False, report: dict | None = None) -> str:
    """At most DOCGEN_MAX_PARALLEL generations run at once; others wait here
    (services/pdf_work.py). See _generate_for_customer."""
    async with generation_slot():
        return await _generate_for_customer(customer, image_bytes, signed=signed, report=report)


async def _generate_for_customer(customer: dict, image_bytes: dict | None = None, *,
                                 signed: bool = False, report: dict | None = None) -> str:
    """
    Generate all documents for a customer in a temp dir, then upload the
    resulting PDFs to R2 under customers/{id}/. Returns the R2 prefix.

    `image_bytes` ({"signature": b"...", "aadhar_front": ...}) are images the
    caller already holds — the signing submit passes the ones it just saved, so
    the signed documents never depend on reading them back from R2. Any image
    not given is fetched from R2.

    `signed=True` (a customer who has signed): every document must come out
    with the signature and both Aadhaar photos, or SignedDocsNotMade is raised
    before R2 is touched. One exception: images that are simply not in R2 (the
    customer never really signed) — the documents are made without them and
    `report["missing_images"]` names them, so the caller can say so.
    """
    if report is None:
        report = {}
    report["missing_images"] = []
    # Documents waiting for after-installation details are left out of this run.
    # Never for a signed customer: they get the whole set, and make_documents
    # refuses to start one while any detail is missing.
    held = {} if signed else documents_on_hold(customer)
    report["held"] = held
    customer_id = str(customer.get("_id", "unknown"))
    safe_name = sanitize(customer.get("CONSUMER_NAME", "customer"))
    prefix = storage.customer_prefix(customer_id)

    replacements = build_replacements(customer)
    loop = asyncio.get_event_loop()

    # Before touching anything (the old PDFs in R2 are deleted below): with the
    # PDF engine on, every document needs its template.
    if pdf_engine_on():
        missing = templates_not_ready()
        if missing:
            raise TemplateNotReady(
                f"PDF template missing or out of date for {', '.join(missing)}: "
                "run scripts/build_pdf_templates.py and commit DOCS/pdf/")

    work_dir = Path(tempfile.mkdtemp(prefix=f"docgen_{customer_id}_"))
    try:
        # Pull signature + Aadhaar images down from R2 (saved during signing) so
        # they get embedded. Fetch all four concurrently and skip the existence
        # HEAD — just attempt the download and treat a miss as "not present", so
        # each image costs one round trip instead of two serial ones.
        def _download_to(fname: str, local: Path) -> None:
            # Download AND write in the worker thread: a disk write on the event
            # loop thread stalls every other request while it runs.
            local.write_bytes(storage.download_bytes(prefix + fname))

        given = {k: v for k, v in (image_bytes or {}).items() if v and k in CUSTOMER_IMAGE_FILES}

        async def _fetch_image(img_key: str, fname: str):
            local = work_dir / fname
            try:
                if img_key in given:
                    await loop.run_in_executor(None, local.write_bytes, given[img_key])
                else:
                    await loop.run_in_executor(None, _download_to, fname, local)
            except Exception as e:
                # Not signed yet = no such object: normal. Anything else is
                # logged, so a signature missing from a document is traceable.
                if not _is_missing_object(e):
                    print(f"Image {fname} for {customer_id} could not be loaded: {e!r}")
                    return img_key, None, "error"
                return img_key, None, "missing"
            return img_key, local, None

        fetched = await asyncio.gather(*(
            _fetch_image(k, f) for k, f in CUSTOMER_IMAGE_FILES.items()
        ))
        images = {k: v for k, v, _ in fetched}
        if signed:
            # A storage error is not "never signed": stop, keep the signed files.
            unread = [k for k, _, problem in fetched if problem == "error" and k in SIGNING_IMAGES]
            if unread:
                raise SignedDocsNotMade(f"couldn't read {', '.join(unread)} from storage")
            report["missing_images"] = [k for k in SIGNING_IMAGES if not images.get(k)]
            if report["missing_images"]:
                print(f"Signed customer {customer_id}: no {', '.join(report['missing_images'])} on file")
        # Every document must carry the images: only when they all exist.
        strict = signed and not report["missing_images"]

        # The previous generation's PDFs (never the admin uploads under
        # uploads/). They stay in place until the new set is uploaded, so a
        # failed or interrupted run leaves the old documents, not none.
        previous = await loop.run_in_executor(None, storage.list_objects, prefix)
        old_pdfs = generated_pdf_keys(prefix, previous)

        # Phase 1 — fill every template: straight into its prebuilt PDF when the
        # PDF engine is on and the template has one, else its DOCX.
        docx_paths: list[Path] = []
        pdf_types: list[str] = []
        for doc_type, template_file in TEMPLATES.items():
            if doc_type in held or (doc_type in AGREEMENT_DOCS and not agreement_wanted(customer)):
                continue
            template_path = TEMPLATE_DIR / template_file
            if not _template_exists(template_path):
                print(f"Template not found: {template_path}")
                continue
            if use_pdf_engine(doc_type):
                pdf_types.append(doc_type)
                continue
            docx_path = work_dir / f"{safe_name}_{doc_type}.docx"
            await loop.run_in_executor(None, fill_template, template_path, docx_path, replacements, images)
            docx_paths.append(docx_path)

        problems: list[str] = []   # what a signed generation got wrong

        def _fill_pdfs() -> set[Path]:
            # One after another in a single worker: PyMuPDF isn't safe to use
            # from several threads at once, and each fill is only milliseconds.
            out_paths = set()
            for doc_type in pdf_types:
                try:
                    data, warnings = fill_pdf_document(doc_type, customer, images)
                except Exception as e:
                    print(f"PDF fill failed for {doc_type}: {e}")
                    problems.append(f"{doc_type} couldn't be made")
                    continue
                for w in warnings:
                    print(f"{doc_type}: {w}")
                    if "image not embedded" in w:
                        problems.append(f"{doc_type}: {w}")
                out = work_dir / f"{safe_name}_{doc_type}.pdf"
                out.write_bytes(data)
                out_paths.add(out)
            return out_paths

        # Phase 2 — PDF-template documents are filled directly; any DOCX ones
        # are converted in a single LibreOffice startup (convert_docx_batch
        # returns immediately when there are none).
        produced = await run_pdf(_fill_pdfs)
        produced |= await loop.run_in_executor(None, convert_docx_batch, docx_paths, work_dir)
        made = {p.stem for p in produced}
        problems.extend(f"{p.stem} couldn't be made" for p in docx_paths if p.stem not in made)
        if strict and problems:
            raise SignedDocsNotMade("; ".join(problems))

        # Phase 2.5 — merge WCR + Aadhaar declaration into one combined PDF so the
        # customer (and admin download) get a single document instead of two.
        wcr_pdf = work_dir / f"{safe_name}_{WCR_DOC_TYPE}.pdf"
        aadhar_pdf = work_dir / f"{safe_name}_{AADHAR_DOC_TYPE}.pdf"
        if wcr_pdf in produced and aadhar_pdf in produced:
            combined_pdf = work_dir / f"{safe_name}_{COMBINED_WCR_AADHAR_TYPE}.pdf"
            await run_pdf(_merge_pdf_files, [wcr_pdf, aadhar_pdf], combined_pdf)
            produced = (produced - {wcr_pdf, aadhar_pdf}) | {combined_pdf}

        # Phase 2.75 — every document under 300 KB: photos recompressed where a
        # PDF is over (services/compress.py). Small ones are left as they are.
        # The NP Agreement gets the stamped first page in front at delivery, so
        # it keeps room for it (NP_AGREEMENT_MAX_BYTES).
        def _fit(path: Path) -> None:
            data = path.read_bytes()
            fitted = fit_pdf_under(data, pdf_budget(path.name))
            if fitted is not data:
                path.write_bytes(fitted)
        for pdf_path in sorted(produced):
            await run_pdf(_fit, pdf_path)

        # Phase 3 — upload the produced PDFs to R2 in parallel (independent I/O).
        async def _upload(pdf_path: Path):
            await loop.run_in_executor(
                None, storage.upload_file, pdf_path, prefix + pdf_path.name, "application/pdf"
            )
            print(f"Uploaded to R2: {prefix + pdf_path.name}")

        await asyncio.gather(*(_upload(p) for p in sorted(produced)))

        # Only now remove old PDFs the new set didn't overwrite (a retired
        # document, or every file after the customer's name changed), in one
        # batched call.
        stale = stale_pdf_keys(old_pdfs, {prefix + p.name for p in produced})
        if stale:
            await loop.run_in_executor(None, storage.delete_keys, stale)
    finally:
        # Off the event loop for the same reason as the image writes above.
        await loop.run_in_executor(None, lambda: shutil.rmtree(work_dir, ignore_errors=True))

    return prefix


_is_missing_object = storage.is_missing


def generated_pdf_keys(prefix: str, objects: list[dict]) -> list[str]:
    """Keys of the generated PDFs in a customer's folder (admin uploads excluded)."""
    upload_prefix = prefix + UPLOAD_PREFIX
    return [o["key"] for o in objects
            if o["key"].lower().endswith(".pdf") and not o["key"].startswith(upload_prefix)]


def stale_pdf_keys(old_keys: list[str], new_keys: set[str]) -> list[str]:
    """Old generated PDFs a new generation didn't overwrite. Nothing when the
    new generation produced no files, so a run that failed outright never
    leaves a customer without documents."""
    if not new_keys:
        return []
    return [k for k in old_keys if k not in new_keys]


# ── Upload presence (authoritative — reads R2, not the Mongo flags) ──────────

def uploaded_docs_present(prefix: str) -> dict:
    """Return which admin uploads actually exist in R2 under `prefix` (one
    LIST of the uploads/ folder; an R2 failure raises rather than reading as
    "nothing uploaded")."""
    keys = {o["key"] for o in storage.list_objects(prefix + UPLOAD_PREFIX)}
    return {
        "installation": prefix + INSTALLATION_UPLOAD_KEY in keys,
        "np_stamp":     prefix + NP_STAMP_UPLOAD_KEY in keys,
        "dcr":          prefix + DCR_UPLOAD_KEY in keys,
    }


# ── Final-bundle assembly (delivered to the customer / admin download) ────────

def _merge_pdf_files(paths: list[Path], out_path: Path) -> None:
    """Concatenate the given PDF files (in order) into a single PDF at out_path."""
    with pdf_fill.FITZ_LOCK:
        _merge_pdf_files_locked(paths, out_path)


def _merge_pdf_files_locked(paths: list[Path], out_path: Path) -> None:
    out = fitz.open()
    opened = []
    try:
        for p in paths:
            doc = fitz.open(p)
            opened.append(doc)
            out.insert_pdf(doc)
        out.save(out_path)
    finally:
        out.close()
        for doc in opened:
            doc.close()


def merge_pdf_front(front: bytes, base: bytes) -> bytes:
    """`front`'s first page, then all of `base`. Only the first page: stamped
    uploads stored before the upload cut them may hold the whole agreement."""
    out = fitz.open()
    front_doc = fitz.open(stream=front, filetype="pdf")
    base_doc = fitz.open(stream=base, filetype="pdf")
    try:
        out.insert_pdf(front_doc, to_page=0)
        out.insert_pdf(base_doc)
        return out.tobytes()
    finally:
        out.close()
        front_doc.close()
        base_doc.close()


def _is_deliverable(prefix: str, obj: dict) -> bool:
    """True for a generated PDF that should reach the customer."""
    key, name = obj["key"], obj["name"]
    if key.startswith(prefix + UPLOAD_PREFIX):      # admin uploads handled separately
        return False
    if name in HIDDEN_DOC_NAMES:                     # signature.png / photo.jpg
        return False
    if name.endswith(NP_FIRST_PAGE_SUFFIX):          # unstamped print copy
        return False
    return name.lower().endswith(".pdf")


# Friendly, customer-facing labels for the documents shown on the signing page.
# Keyed by the generated doc_type (the suffix of the R2 object name).
SIGNING_DOC_LABELS = {
    "Annexure_1":           "Annexure-1 — Solar Installation Declaration",
    "Aadhar":               "Aadhaar Declaration",
    "WCR":                  "Work Completion Report",
    "WCR_Aadhar":           "Work Completion Report & Aadhaar Declaration",
    "Annexure_3":           "Annexure-3 — Net Metering",
    "NP_Agreement":         "Net-Metering Agreement",
}


# ── Live preview on the signing page ──────────────────────────────────────────
# The documents the customer reviews were generated BEFORE they signed, so they
# have no signature or Aadhaar yet (those are embedded by the regeneration after
# "Sign All Documents"). The signing page draws the customer's own signature and
# Aadhaar photos onto the preview at the same boxes the PDF engine fills, read
# from the PDF field maps, so what they review looks like what they get.
PREVIEW_IMAGE_FIELDS = ("CUSTOMER_SIGN", "AADHAR_FRONT", "AADHAR_BACK")
# Generated doc types, longest first so "WCR_Aadhar" wins over "Aadhar".
_DOC_TYPES_BY_LENGTH = sorted(
    set(TEMPLATES) | {COMBINED_WCR_AADHAR_TYPE}, key=len, reverse=True)


def doc_type_of(name: str) -> str | None:
    """'Ramesh_WCR_Aadhar.pdf' -> 'WCR_Aadhar' (None for uploads / unknown files)."""
    stem = name[:-4] if name.lower().endswith(".pdf") else name
    return next((t for t in _DOC_TYPES_BY_LENGTH if stem == t or stem.endswith("_" + t)), None)


@lru_cache(maxsize=None)
def _template_page_count(doc_type: str) -> int:
    with pdf_fill.FITZ_LOCK:
        with fitz.open(pdf_fill.template_pdf_path(doc_type)) as d:
            return d.page_count


@lru_cache(maxsize=None)
def preview_image_layout(doc_type: str | None) -> dict | None:
    """
    Where the customer's signature / Aadhaar photos go on `doc_type`:
    {"pages": template page count, "boxes": [{"field", "page", "box"}]} with
    PDF-point boxes (top-left origin). WCR_Aadhar is WCR's pages then the
    Aadhaar declaration's. The page compares `pages` with the PDF it shows, so
    a stamped first page in front of the NP Agreement shifts the boxes by one.
    None when the document has no such images or no PDF template.
    """
    parts = [WCR_DOC_TYPE, AADHAR_DOC_TYPE] if doc_type == COMBINED_WCR_AADHAR_TYPE else [doc_type]
    boxes, offset = [], 0
    for t in parts:
        if not t or not pdf_fill.has_pdf_template(t):
            return None
        for f in pdf_fill.load_field_map(t)["fields"]:
            if f["type"] == "image" and f["key"] in PREVIEW_IMAGE_FIELDS:
                boxes.append({"field": f["key"], "page": f["page"] + offset, "box": f["box"]})
        offset += _template_page_count(t)
    return {"pages": offset, "boxes": boxes} if boxes else None


def signing_document_list(prefix: str, objects: list[dict], customer: dict) -> list[dict]:
    """
    Ordered list of documents shown to the customer on the signing page for
    review-before-consent. Mirrors `build_customer_bundle` so what they review
    is exactly what gets delivered (minus the signature/photo, which are added
    after they sign). Each item carries a stable `key`, a friendly `label`, and
    the internal fetch info (`r2_key`, `merge_stamp`) used by
    `fetch_signing_document`.
    """
    safe_name = sanitize(customer.get("CONSUMER_NAME", "customer"))
    keys = {o["key"]: o for o in objects}
    items: list[dict] = []

    # Generated deliverables, sorted by name for a stable, deterministic order.
    for o in sorted((o for o in objects if _is_deliverable(prefix, o)), key=lambda o: o["name"]):
        name = o["name"]
        doc_type = name[len(safe_name) + 1:-4] if name.startswith(safe_name + "_") else name[:-4]
        label = SIGNING_DOC_LABELS.get(doc_type) or doc_type.replace("_", " ")
        items.append({
            "label": label,
            "r2_key": o["key"],
            "merge_stamp": name.endswith(NP_AGREEMENT_SUFFIX),
        })

    # Admin uploads delivered alongside the generated docs.
    if prefix + INSTALLATION_UPLOAD_KEY in keys:
        items.append({"label": "Installation Photo", "r2_key": prefix + INSTALLATION_UPLOAD_KEY, "merge_stamp": False})
    if prefix + DCR_UPLOAD_KEY in keys:
        items.append({"label": "DCR Declaration", "r2_key": prefix + DCR_UPLOAD_KEY, "merge_stamp": False})

    for i, item in enumerate(items):
        item["key"] = str(i)
    return items


async def build_signing_manifest(prefix: str, customer: dict) -> list[dict]:
    """
    Build the signing-page document manifest (the same list `signing_document_list`
    produces) by reading R2 once. Persisted on the customer at send-link time so
    each review-page document view resolves from the DB instead of re-LISTing the
    whole R2 folder every time.
    """
    loop = asyncio.get_event_loop()
    objects = await loop.run_in_executor(None, storage.list_objects, prefix)
    return signing_document_list(prefix, objects, customer)


async def manifest_refresh(prefix: str, customer: dict) -> dict:
    """After a regeneration: a fresh signing manifest for a customer who has
    one (a link was made), as extra `$set` fields — file names carry the
    customer's name, so the stored list would point at deleted files after a
    rename. {} when there is no link."""
    if customer.get("signing_manifest") is None:
        return {}
    return {"signing_manifest": await build_signing_manifest(prefix, customer)}


async def resolve_signing_item(prefix: str, customer: dict, key: str,
                               manifest: list[dict] | None = None) -> dict | None:
    """
    Resolve a signing-page document `key` to its manifest item
    ({label, r2_key, merge_stamp, key}) without downloading anything. Uses the
    persisted `manifest` when given (no R2 LIST); otherwise rebuilds it from R2
    for links sent before the manifest existed. Returns the item or None.
    """
    if manifest is None:
        loop = asyncio.get_event_loop()
        objects = await loop.run_in_executor(None, storage.list_objects, prefix)
        manifest = signing_document_list(prefix, objects, customer)
    return next((it for it in manifest if it["key"] == key), None)


async def fetch_signing_document(prefix: str, customer: dict, key: str,
                                 manifest: list[dict] | None = None) -> tuple[str, bytes] | None:
    """
    Fetch a single signing-page document's PDF bytes by its stable `key`.
    Applies the same stamped-first-page merge as the delivered bundle so the
    NP Agreement the customer reviews matches the final document. Returns
    (label, pdf_bytes) or None if the key doesn't resolve.
    """
    item = await resolve_signing_item(prefix, customer, key, manifest)
    if not item:
        return None

    loop = asyncio.get_event_loop()
    data = await loop.run_in_executor(None, storage.download_bytes, item["r2_key"])
    if item["merge_stamp"]:
        stamp_key = prefix + NP_STAMP_UPLOAD_KEY
        if await loop.run_in_executor(None, storage.object_exists, stamp_key):
            stamp_bytes = await loop.run_in_executor(None, storage.download_bytes, stamp_key)
            data = merge_pdf_front(stamp_bytes, data)
    return item["label"], data


def list_customer_documents(prefix: str, objects: list[dict], customer_name=None) -> list[dict]:
    """Logical document list (name/size) for the admin panel — no downloads."""
    docs = [
        {"name": o["name"], "size": o["size"], "type": "pdf"}
        for o in objects if _is_deliverable(prefix, o)
    ]
    by_key = {o["key"]: o for o in objects}
    install_name, dcr_name = upload_out_names(customer_name)
    if prefix + INSTALLATION_UPLOAD_KEY in by_key:
        docs.append({"name": install_name, "size": by_key[prefix + INSTALLATION_UPLOAD_KEY]["size"], "type": "pdf"})
    if prefix + DCR_UPLOAD_KEY in by_key:
        docs.append({"name": dcr_name, "size": by_key[prefix + DCR_UPLOAD_KEY]["size"], "type": "pdf"})
    return sorted(docs, key=lambda d: d["name"])


def bundle_plan(prefix: str, objects: list[dict],
                customer_name=None) -> tuple[list[tuple[str, str, bool]], str | None]:
    """
    What the delivered bundle holds, without downloading anything:
    ([(output name, R2 key, needs the first page in front)], first-page key
    or None). Output names are numbered and in ZIP_ORDER. Shared by the server-side zip and the
    direct-from-R2 download links so both deliver exactly the same files.

    The NP Agreement PDF holds pages 2+. Its first page is the admin's stamped
    upload once there is one; until then the generated (unstamped) first page,
    so a download right after Generate (for a bank loan) is the whole agreement.
    """
    keys = {o["key"] for o in objects}
    plan: list[tuple[str, str, bool]] = []
    for o in sorted(objects, key=lambda o: o["name"]):
        if not _is_deliverable(prefix, o):
            continue
        plan.append((zip_name(doc_type_of(o["name"]), o["name"]), o["key"],
                     o["name"].endswith(NP_AGREEMENT_SUFFIX)))
    install_name, dcr_name = upload_out_names(customer_name)
    for upload_key, doc_type, out_name in (
            (prefix + INSTALLATION_UPLOAD_KEY, "Installation_Photo", install_name),
            (prefix + DCR_UPLOAD_KEY, "DCR", dcr_name)):
        if upload_key in keys:
            plan.append((zip_name(doc_type, out_name), upload_key, False))
    plan.sort(key=lambda item: item[0])   # the number leads; unknown files last
    stamp_key = prefix + NP_STAMP_UPLOAD_KEY
    if stamp_key in keys:
        return plan, stamp_key
    generated_first = next(
        (o["key"] for o in objects
         if o["name"].endswith(NP_FIRST_PAGE_SUFFIX)
         and not o["key"].startswith(prefix + UPLOAD_PREFIX)),
        None,
    )
    return plan, generated_first


# Download links only need to outlive the downloads started right away.
DOWNLOAD_LINK_SECONDS = 600


async def bundle_links(prefix: str, customer_name=None) -> list[dict]:
    """
    The delivered bundle as short-lived direct R2 links, for the browser to
    download and zip itself (R2 downloads are free; streaming them through
    Render is billed). Each item: {name, url} plus `stamp_url` when the
    browser must put the first page (stamped upload, else the generated one)
    in front of that PDF (the NP Agreement), exactly as
    `build_customer_bundle` does on the server.
    """
    loop = asyncio.get_event_loop()
    objects = await loop.run_in_executor(None, storage.list_objects, prefix)
    plan, stamp_key = bundle_plan(prefix, objects, customer_name)
    sign = lambda key: storage.presigned_url(key, DOWNLOAD_LINK_SECONDS)  # noqa: E731
    stamp_url = sign(stamp_key) if stamp_key else None
    links = []
    for out_name, r2_key, merge in plan:
        item = {"name": out_name, "url": sign(r2_key)}
        if merge and stamp_url:
            item["stamp_url"] = stamp_url
        links.append(item)
    return links


async def build_customer_bundle(prefix: str, customer_name=None) -> list[tuple[str, bytes]]:
    """
    Assemble the final set of PDFs delivered to the customer:
      • generated docs (Annexure, Aadhar, WCR, etc.)
      • NP Agreement with its first page merged in front: the admin's stamped
        upload, or the generated first page until one is uploaded
      • admin-uploaded installation photo PDF and government DCR PDF
    Internal artifacts (signature, photo, unstamped first page) are excluded.
    """
    loop = asyncio.get_event_loop()
    objects = await loop.run_in_executor(None, storage.list_objects, prefix)
    plan, stamp_key = bundle_plan(prefix, objects, customer_name)

    stamp_bytes = None
    if stamp_key:
        stamp_bytes = await loop.run_in_executor(None, storage.download_bytes, stamp_key)

    async def _fetch(out_name: str, r2_key: str, merge: bool) -> tuple[str, bytes]:
        data = await loop.run_in_executor(None, storage.download_bytes, r2_key)
        if merge and stamp_bytes:
            data = merge_pdf_front(stamp_bytes, data)
        return out_name, data

    # gather preserves input order, so the bundle stays deterministic.
    return list(await asyncio.gather(*(_fetch(n, k, m) for n, k, m in plan)))


def zip_bundle(bundle: list[tuple[str, bytes]]) -> io.BytesIO:
    """
    Pack a list of (filename, bytes) into an in-memory ZIP.

    Uses ZIP_STORED (no compression): the bundle is entirely PDFs, which are
    already compressed, so DEFLATE would burn CPU for ~no size reduction. This
    is synchronous CPU work — call it via asyncio.to_thread from async handlers
    so it never blocks the event loop.
    """
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_STORED) as zf:
        for name, data in bundle:
            zf.writestr(name, data)
    buf.seek(0)
    return buf
