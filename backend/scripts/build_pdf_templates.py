"""
Build the PDF templates used by app/services/pdf_fill.py.

Run this on your PC every time you edit a DOCX template in DOCS/, then commit
the files it writes to DOCS/pdf/:

    venv\\Scripts\\python scripts\\build_pdf_templates.py                # every template
    venv\\Scripts\\python scripts\\build_pdf_templates.py WCR Annexure_1 # just these

For each template it:
  1. exports the DOCX (with its ${FIELD}$ markers) to PDF. Uses Microsoft Word
     when available (best fidelity), else LibreOffice. Force one with
     --converter word|libreoffice.
  2. finds every ${FIELD}$ marker and works out the box its value may use:
       - right: up to the next word on the same line, a table border, or the
         page margin. So the blank space you leave after a marker in Word is
         the room the value gets.
       - down: into blank space below the marker, up to the next text or
         table border (so a tall table cell gives an address several lines).
  3. erases the markers and saves DOCS/pdf/<KEY>.pdf + <KEY>.fields.json.

Hand-tuning: DOCS/pdf/overrides.json is read on every build and never
overwritten, so tweaks survive rebuilds. Keyed by template, then field key
(every occurrence) or "KEY#n" (n-th occurrence, from 0):
    {
      "WCR": {
        "CUSTOMER_SIGN":    {"w": 110, "h": 45},          # image size (points)
        "CONSUMER_ADDRESS": {"min_size": 7},
        "CONSUMER_NAME#1":  {"box": [100, 560, 300, 575]}  # absolute box
      }
    }
Text field options: box, x1 (right edge), y1 (bottom edge), size, min_size,
font ("sans"|"serif"). Image options: box, w, h, dx, dy (nudge).

Check the result with:  venv\\Scripts\\python docgen_test.py --engine pdf --boxes
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
os.environ.setdefault("MONGODB_URI", "mongodb://localhost:27017/test")
os.environ.setdefault("JWT_SECRET", "build-script-placeholder-secret-not-used-0000")

try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

import fitz  # noqa: E402

from app.services import doc_generation as dg  # noqa: E402
from app.services.pdf_fill import (  # noqa: E402
    PDF_TEMPLATE_DIR, DEFAULT_MIN_SIZE, template_map_path, template_pdf_path,
)

OVERRIDES_PATH = PDF_TEMPLATE_DIR / "overrides.json"
MARKER_RE = re.compile(r"\$\{([A-Za-z0-9_]+)\}\$")

# Default image boxes (points; 72 pt = 1 inch). Anchored at the marker's
# bottom-left and growing upward into the blank space above it, which is where
# the "Signature" line usually leaves room. Override per template if needed.
IMAGE_DEFAULTS = {
    **{k: {"w": w, "h": h} for k, (w, h) in dg.FLOATING_IMAGES.items()},
    "CUSTOMER_PHOTO": {"w": 180, "h": 180},
    "AADHAR_FRONT":   {"w": 200, "h": 126},
    "AADHAR_BACK":    {"w": 200, "h": 126},
}
PAGE_MARGIN = 30      # never let a box run closer than this to the page edge
GAP = 2.5             # breathing room kept before a neighbouring word/border
MAX_EXTRA_LINES = 4   # a box grows down by at most this many extra lines


# ── 1. DOCX -> PDF ────────────────────────────────────────────────────────────

def _word_available() -> bool:
    if sys.platform != "win32":
        return False
    r = subprocess.run(
        ["powershell", "-NoProfile", "-Command",
         "if (Get-ItemProperty 'Registry::HKEY_CLASSES_ROOT\\Word.Application' "
         "-ErrorAction SilentlyContinue) { 'yes' }"],
        capture_output=True, text=True)
    return "yes" in r.stdout


def convert_with_word(docx_paths: list[Path], outdir: Path) -> None:
    pairs = ";".join(f"{p}|{outdir / (p.stem + '.pdf')}" for p in docx_paths)
    script = (
        "$ErrorActionPreference='Stop'; $w = New-Object -ComObject Word.Application; "
        "$w.Visible=$false; $w.DisplayAlerts=0; try { "
        f"foreach($pair in '{pairs}'.Split(';')) {{ $src,$dst = $pair.Split('|'); "
        "$d = $w.Documents.Open($src, $false, $true); "
        "try { $d.ExportAsFixedFormat($dst, 17) } finally { $d.Close(0) } } "
        "} finally { $w.Quit() }"
    )
    r = subprocess.run(["powershell", "-NoProfile", "-Command", script],
                       capture_output=True, text=True, timeout=300)
    if r.returncode != 0:
        raise RuntimeError(f"Word export failed: {r.stderr.strip() or r.stdout.strip()}")


def convert(docx_paths: list[Path], outdir: Path, converter: str) -> str:
    if converter == "auto":
        converter = "word" if _word_available() else "libreoffice"
    if converter == "word":
        convert_with_word(docx_paths, outdir)
    else:
        dg.convert_docx_batch(docx_paths, outdir)
    return converter


# ── 2. Find markers and their boxes ───────────────────────────────────────────

def _segments(page: fitz.Page):
    """Vertical and horizontal ruling lines (table borders) on the page."""
    vert, horiz = [], []

    def add(x0, y0, x1, y1):
        if abs(x1 - x0) <= 2.5 and abs(y1 - y0) > 3:
            vert.append(((x0 + x1) / 2, min(y0, y1), max(y0, y1)))
        elif abs(y1 - y0) <= 2.5 and abs(x1 - x0) > 3:
            horiz.append(((y0 + y1) / 2, min(x0, x1), max(x0, x1)))

    for d in page.get_drawings():
        for item in d["items"]:
            if item[0] == "l":
                add(item[1].x, item[1].y, item[2].x, item[2].y)
            elif item[0] == "re":
                r = item[1]
                if r.width <= 2.5 or r.height <= 2.5:     # thin filled rect = a line
                    add(r.x0, r.y0, r.x1, r.y1)
                else:                                     # outlined rect: its 4 edges
                    add(r.x0, r.y0, r.x0, r.y1); add(r.x1, r.y0, r.x1, r.y1)
                    add(r.x0, r.y0, r.x1, r.y0); add(r.x0, r.y1, r.x1, r.y1)
    return vert, horiz


def _visual_lines(page: fitz.Page) -> list[list[dict]]:
    """
    Every character on the page grouped into visual lines (same baseline),
    left to right. Word often splits one line into several spans/blocks (a
    font change inside a marker, letter-spacing), so markers are matched on
    these rebuilt lines rather than on PyMuPDF's own line objects.
    """
    chars = []
    for b in page.get_text("rawdict")["blocks"]:
        for line in b.get("lines", []):
            for span in line["spans"]:
                for ch in span["chars"]:
                    chars.append({"c": ch["c"], "bbox": fitz.Rect(ch["bbox"]),
                                  "y": ch["origin"][1], "size": span["size"],
                                  "font": span["font"], "flags": span["flags"]})
    chars.sort(key=lambda c: (round(c["y"], 0), c["bbox"].x0))
    lines: list[list[dict]] = []
    for ch in chars:
        if lines and abs(lines[-1][0]["y"] - ch["y"]) <= 1.5:
            lines[-1].append(ch)
        else:
            lines.append([ch])
    for ln in lines:
        ln.sort(key=lambda c: c["bbox"].x0)
    return lines


def _style(chars: list[dict]) -> dict:
    """Baseline, size and serif-ness of a marker's characters."""
    # The field name inside ${...}$ carries the paragraph's real font; the
    # $ { } glyphs sometimes fall back to another font, so take the majority.
    fonts = [c["font"] for c in chars]
    font = max(set(fonts), key=fonts.count)
    flags = next(c["flags"] for c in chars if c["font"] == font)
    name = font.lower()
    # By name first: some fonts (Carlito, LibreOffice's Calibri) set the
    # "serif" flag although they are sans.
    if any(k in name for k in ("carlito", "calibri", "arial", "helvetica", "liberationsans",
                               "verdana", "tahoma", "segoe", "sans")):
        serif = False
    else:
        serif = bool(flags & 4) or any(k in name for k in ("times", "roman", "serif", "georgia", "cambria"))
    return {
        "baseline": round(max(c["y"] for c in chars), 2),
        "size": round(max(c["size"] for c in chars), 2),
        "font": "serif" if serif else "sans",
    }


def _union(chars: list[dict]) -> fitz.Rect:
    rect = fitz.Rect(chars[0]["bbox"])
    for c in chars[1:]:
        rect |= c["bbox"]
    return rect


_HEAD_RE = re.compile(r"(?<!\})\$(\{[A-Za-z0-9_]*)?$")       # "${CUSTOMER_S" or a lone "$" ending a run (not "}$")
_TAIL_RE = re.compile(r"(?:^|(?<=\s))(\{?[A-Za-z0-9_]*)\}\$")  # "IGN}$" or "{CITY}$" starting a run


def _find_markers(page: fitz.Page) -> list[tuple[str, fitz.Rect, dict, list[fitz.Rect]]]:
    """
    (key, rect, style, pieces) for every ${KEY}$ marker. `pieces` is where the
    marker's text sits (to erase it); usually one rect, but two when Word
    wrapped the marker in a narrow column ("${CUSTOMER_S" / "IGN}$"). `rect`
    is then both pieces together, which anchors the value.
    """
    found = []
    lines = _visual_lines(page)
    texts = ["".join(c["c"] for c in ln) for ln in lines]
    for i, (ln, text) in enumerate(zip(lines, texts)):
        for m in MARKER_RE.finditer(text):
            chars = ln[m.start():m.end()]
            r = _union(chars)
            found.append((m.group(1), r, _style(chars), [r]))

        # A marker wrapped onto the next line: an unclosed "${PART" at the end
        # of a word run here, continued by "REST}$" just below, in the same column.
        for run in re.finditer(r"\S+", text):
            head = _HEAD_RE.search(run.group())
            if not head:
                continue
            h_chars = ln[run.start() + head.start():run.end()]
            h_rect = _union(h_chars)
            size = h_chars[-1]["size"]
            for j in range(i + 1, min(i + 3, len(lines))):
                if lines[j][0]["y"] - ln[0]["y"] > 2.5 * size:
                    break
                for tail in _TAIL_RE.finditer(texts[j]):
                    t_chars = lines[j][tail.start():tail.end()]
                    t_rect = _union(t_chars)
                    joined = (head.group(1) or "") + tail.group(1)
                    if joined.count("{") != 1 or not joined.startswith("{"):
                        continue
                    # Same column (a narrow cell), or a sentence that wrapped
                    # the marker onto the start of the next line.
                    key = joined[1:]
                    if h_rect.x0 - 5 <= t_rect.x0 <= h_rect.x1:
                        found.append((key, h_rect | t_rect, _style(h_chars + t_chars), [h_rect, t_rect]))
                        break
                    if t_rect.x0 < h_rect.x0:   # the value prints where the text resumes
                        found.append((key, t_rect, _style(t_chars), [h_rect, t_rect]))
                        break
                else:
                    continue
                break
    return found


def _free_span(rect: fitz.Rect, obstacles: list[fitz.Rect], horiz, ph: float) -> tuple[float, float]:
    """Blank vertical range around `rect` (same columns) before text/borders."""
    top, bottom = PAGE_MARGIN, ph - PAGE_MARGIN
    for w in obstacles:
        if w.x0 < rect.x1 and w.x1 > rect.x0:
            if w.y1 <= rect.y0 + 1:
                top = max(top, w.y1 + 1)
            elif w.y0 >= rect.y1 - 1:
                bottom = min(bottom, w.y0 - 1)
    for y, x0, x1 in horiz:
        if x0 < rect.x1 and x1 > rect.x0:
            if y <= rect.y0 + 1:
                top = max(top, y + 1.5)
            elif y >= rect.y1 - 1:
                bottom = min(bottom, y - 1.5)
    return top, bottom


def find_fields(page: fitz.Page, pno: int, image_keys: set[str]) -> list[dict]:
    markers = _find_markers(page)
    marker_rects = [r for *_, pieces in markers for r in pieces]

    def is_marker_word(w):
        wr = fitz.Rect(w[:4])
        return any(wr.intersects(m) and (wr & m).width > 0.5 * wr.width for m in marker_rects)

    words = [fitz.Rect(w[:4]) for w in page.get_text("words") if not is_marker_word(w)]
    vert, horiz = _segments(page)
    pw, ph = page.rect.width, page.rect.height
    # The text's right margin: a value with nothing after it on its line stops
    # here, in line with the paragraph, instead of running on to the page edge.
    text_right = max([w.x1 for w in words] + [x for x, *_ in vert] + [0])
    if text_right < pw / 2:
        text_right = pw - PAGE_MARGIN

    fields = []
    for key, m, style, pieces in markers:
        others = [r for r in marker_rects if r not in pieces]
        band = (m.y0 + m.height * 0.25, m.y1 - m.height * 0.25)
        if key in image_keys:
            # The image may use the blank space above/below its marker line.
            fields.append({"key": key, "type": "image", "page": pno, "_marker": m,
                           "_pieces": pieces, "_free": _free_span(m, words + others, horiz, ph)})
            continue

        # Right edge: next obstacle on the same line.
        right = min(pw - PAGE_MARGIN, text_right)
        for w in words + others:
            if w.x0 >= m.x1 - 1 and w.y0 < band[1] and w.y1 > band[0]:
                right = min(right, w.x0 - GAP)
        for x, y0, y1 in vert:
            if x >= m.x1 - 1 and y0 < band[1] and y1 > band[0]:
                right = min(right, x - GAP)
        right = max(right, m.x1)

        # Bottom edge: blank space below, up to the next text or border.
        bottom = min(ph - PAGE_MARGIN, m.y1 + MAX_EXTRA_LINES * style["size"] * 1.2)
        for w in words + others:
            if w.y0 >= m.y1 - 1 and w.x0 < right and w.x1 > m.x0:
                bottom = min(bottom, w.y0 - 1)
        for y, x0, x1 in horiz:
            if y >= m.y1 - 1 and x0 < right and x1 > m.x0:
                bottom = min(bottom, y - 1.5)
        bottom = max(bottom, m.y1)

        field = {
            "key": dg.field_key(key), "type": "text", "page": pno,
            "box": [round(m.x0, 2), round(m.y0, 2), round(right, 2), round(bottom, 2)],
            **style, "min_size": DEFAULT_MIN_SIZE, "_marker": m, "_pieces": pieces,
        }
        if key != field["key"]:
            # A short marker (${KW}$) prints the bare number where the
            # template carries the unit; the filler looks it up by marker.
            field["marker"] = key
        fields.append(field)
    return fields


def apply_overrides(fields: list[dict], overrides: dict) -> None:
    seen: dict[str, int] = {}
    placed_images: list[fitz.Rect] = []
    for f in fields:
        n = seen.get(f["key"], 0)
        seen[f["key"]] = n + 1
        o = {**overrides.get(f["key"], {}), **overrides.get(f"{f['key']}#{n}", {})}
        m = f["_marker"]
        if f["type"] == "image":
            d = {**IMAGE_DEFAULTS.get(f["key"], {"w": 100, "h": 50}), **o}
            free_top, free_bottom = f["_free"]
            if f["key"] in dg.FLOATING_IMAGES and "box" not in o:
                # Same place as the DOCX engine's floating picture: bottom on
                # the marker's line, growing upward, always full size.
                bottom = m.y1 + d.get("dy", 0)
                x0 = m.x0 + d.get("dx", 0)
                for prev in placed_images:   # Aadhaar front + back: side by side
                    if prev.y0 < bottom and prev.y1 > bottom - d["h"] and prev.x0 - 1 <= x0 < prev.x1 + dg.FLOAT_SIDE_BY_SIDE_GAP:
                        x0 = prev.x1 + dg.FLOAT_SIDE_BY_SIDE_GAP
                f["box"] = [round(x0, 2), round(bottom - d["h"], 2), round(x0 + d["w"], 2), round(bottom, 2)]
                placed_images.append(fitz.Rect(f["box"]))
                if bottom - d["h"] < free_top - 1:
                    f["_warn"] = (f"{f['key']} needs {d['h']}pt of blank space above its marker but has "
                                  f"{bottom - free_top:.0f}pt: it will cover the text above. Add blank lines in Word.")
                continue
            # Sit on the marker's line and grow upward into blank space; if
            # there isn't enough above, use blank space below too. Never
            # cover neighbouring text.
            bottom = min(free_bottom, max(m.y1, free_top + d["h"]))
            top = max(free_top, bottom - d["h"])
            dx, dy = d.get("dx", 0), d.get("dy", 0)
            x0 = m.x0 + dx
            # Images whose markers share a line (Aadhaar front + back) sit
            # side by side instead of on top of each other.
            if "dx" not in d:
                for prev in placed_images:
                    if prev.y0 < bottom and prev.y1 > top and prev.x0 - 1 <= x0 < prev.x1 + 8:
                        x0 = prev.x1 + 8
            f["box"] = [round(x0, 2), round(top + dy, 2), round(x0 + d["w"], 2), round(bottom + dy, 2)]
            placed_images.append(fitz.Rect(f["box"]))
            if "box" not in o and bottom - top < 0.75 * d["h"]:
                f["_warn"] = (f"{f['key']} has only {bottom - top:.0f}pt of blank height "
                              f"(wants {d['h']}pt) so it will print small. Add a blank line "
                              "above it in Word, or set its size in overrides.json.")
        else:
            if "x1" in o:
                f["box"][2] = o["x1"]
            if "y1" in o:
                f["box"][3] = o["y1"]
            for k in ("size", "min_size", "font"):
                if k in o:
                    f[k] = o[k]
        if "box" in o:
            f["box"] = list(o["box"])


def erase_markers(page: fitz.Page, fields: list[dict]) -> None:
    for f in fields:
        for m in f["_pieces"]:
            # Shrink vertically so neighbouring lines' glyphs are never clipped.
            r = fitz.Rect(m.x0 + 0.3, m.y0 + m.height * 0.3, m.x1 - 0.3, m.y1 - m.height * 0.3)
            page.add_redact_annot(r, fill=False)
    page.apply_redactions(images=fitz.PDF_REDACT_IMAGE_NONE,
                          graphics=fitz.PDF_REDACT_LINE_ART_NONE)


# ── 3. Build ──────────────────────────────────────────────────────────────────

def build(doc_type: str, raw_pdf: Path, docx: Path, overrides: dict, converter: str) -> dict:
    image_keys = {k.strip("${}$") for k in dg.IMAGE_PLACEHOLDERS}
    doc = fitz.open(raw_pdf)
    all_fields = []
    for pno, page in enumerate(doc):
        page_fields = find_fields(page, pno, image_keys)
        apply_overrides(page_fields, overrides.get(doc_type, {}))
        erase_markers(page, page_fields)
        all_fields.extend(page_fields)

    # Every marker in the DOCX must have been found in the PDF — a marker that
    # Word wrapped across two lines can't be located and would be lost.
    wanted = dg._placeholders_in_template(docx) | (
        set(MARKER_RE.findall(_docx_text(docx))) & image_keys)
    found = {f["key"] for f in all_fields}
    leftover = [k for p in doc for k, *_ in _find_markers(p)]
    problems = sorted((wanted - found) | set(leftover))
    if problems:
        raise RuntimeError(
            f"{doc_type}: couldn't place {', '.join(problems)}. Each marker must sit on "
            "one line in Word (not wrapped). Widen the space or shorten the line.")

    doc.save(template_pdf_path(doc_type), garbage=4, deflate=True)
    doc.close()
    for f in all_fields:
        if "_warn" in f:
            print(f"  ! {doc_type}: {f['_warn']}")
        for k in [k for k in f if k.startswith("_")]:
            del f[k]
    fmap = {
        "version": 1,
        "source": docx.name,
        "source_sha256": hashlib.sha256(docx.read_bytes()).hexdigest(),
        "converter": converter,
        "fields": all_fields,
    }
    template_map_path(doc_type).write_text(json.dumps(fmap, indent=1), encoding="utf-8")
    return fmap


def _docx_text(docx: Path) -> str:
    import zipfile
    xml = zipfile.ZipFile(docx).read("word/document.xml").decode("utf-8", "ignore")
    return re.sub(r"<[^>]+>", "", xml)


def main():
    ap = argparse.ArgumentParser(description="Build PDF templates from the DOCX templates.")
    ap.add_argument("keys", nargs="*", help=f"Template keys (default: all). {', '.join(dg.TEMPLATES)}")
    ap.add_argument("--converter", choices=("auto", "word", "libreoffice"), default="auto")
    args = ap.parse_args()

    keys = args.keys or list(dg.TEMPLATES)
    unknown = [k for k in keys if k not in dg.TEMPLATES]
    if unknown:
        sys.exit(f"Unknown template key(s): {', '.join(unknown)}")

    PDF_TEMPLATE_DIR.mkdir(parents=True, exist_ok=True)
    overrides = json.loads(OVERRIDES_PATH.read_text(encoding="utf-8")) if OVERRIDES_PATH.exists() else {}

    work = Path(tempfile.mkdtemp(prefix="pdf_tpl_"))
    try:
        # Copy under the template key so output names are predictable.
        docx_paths = []
        for k in keys:
            dst = work / f"{k}.docx"
            shutil.copy(dg.TEMPLATE_DIR / dg.TEMPLATES[k], dst)
            docx_paths.append(dst)
        used = convert(docx_paths, work, args.converter)
        print(f"Converted {len(keys)} DOCX with {used}.")

        failed = False
        for k in keys:
            raw = work / f"{k}.pdf"
            if not raw.exists():
                print(f"  ✗ {k}: conversion produced no PDF"); failed = True; continue
            try:
                fmap = build(k, raw, dg.TEMPLATE_DIR / dg.TEMPLATES[k], overrides, used)
            except RuntimeError as e:
                print(f"  ✗ {e}"); failed = True; continue
            n_text = sum(f["type"] == "text" for f in fmap["fields"])
            n_img = len(fmap["fields"]) - n_text
            print(f"  ✓ {k}: {n_text} text + {n_img} image boxes -> DOCS/pdf/{k}.pdf")
        sys.exit(1 if failed else 0)
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
