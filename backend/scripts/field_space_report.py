"""
How much room each ${FIELD}$ gets on the PDF templates, against how much its
longest realistic value needs.

    python scripts/field_space_report.py                 # Markdown report to stdout
    python scripts/field_space_report.py --out FILE.md   # ...to a file
    python scripts/field_space_report.py --fill DIR      # also fill every template with
                                                         # the longest values (red boxes)

Reads DOCS/pdf/<KEY>.fields.json (made by build_pdf_templates.py), so run it
again after rebuilding the templates to check a change.

Status per box (at the marker's own font size, value printed bold):
  OK        fits on one line at full size
  SHRINKS   fits on one line only after shrinking (still readable down to 85%)
  WRAPS     needs more than one line and the box is tall enough
  TOO SMALL fits only by printing below 8.5pt (hard to read)
  OVERFLOW  doesn't fit even at the minimum size: text runs past the box
  TOO WIDE  fits, but the box is over twice what the value needs: the blank
            gap shows on paper (only flagged for boxes inside a sentence)
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
from collections import defaultdict
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
os.environ.setdefault("MONGODB_URI", "mongodb://localhost:27017/test")
os.environ.setdefault("JWT_SECRET", "report-script-placeholder-secret-not-used-000")

import fitz  # noqa: E402

from app.services import doc_generation as dg  # noqa: E402
from app.services.pdf_fill import PDF_TEMPLATE_DIR, _FONTS  # noqa: E402

PT_PER_MM = 72 / 25.4
LINE = 1.2
SHRINK_OK = 0.85          # pdf_fill shrinks one line to 85% before wrapping

# Longest value each field can realistically carry, as printed on documents
# (services/formatting.py). Rules from models/customer.py / customerFields.js.
#   (typical, longest, rule)
FIELD_SPECS: dict[str, tuple[str, str, str]] = {
    "CONSUMER_NAME":        ("Ramesh Kumar Patel", "DNYANESHWAR PANDURANG KSHIRSAGAR",
                             "free text; ~32 chars covers 3-part names in capitals"),
    "CONSUMER_ADDRESS":     ("12 Shivaji Nagar, Near Ram Mandir, Chalisgaon - 424101",
                             "Plot No. 45, Gat No. 123/2, Shivaji Nagar, Behind Gram Panchayat "
                             "Office, At Post Mehrun, Tal. Chalisgaon, Dist. Jalgaon - 424101",
                             "free text; plan for ~130 chars = 2-3 lines"),
    "CONSUMER_NO":          ("401234567890", "401234567890",
                             "12 digits (a few old imports carry a suffix like -U2)"),
    "CONSUMER_PHONE":       ("9876543210", "9876543210", "10 digits"),
    "CONSUMER_EMAIL":       ("ramesh.patel@gmail.com", "dnyaneshwar.kshirsagar1985@gmail.com",
                             "email; ~36 chars"),
    "CONSUMER_AADHAR":      ("123456789012", "123456789012", "12 digits"),
    "CONSUMER_APP_NO":      ("12345678", "12345678", "8 digits (DISCOM application no)"),
    "CONSUMER_APP_DATE":    ("15-01-2026", "28-12-2026", "date DD-MM-YYYY, 10 chars"),
    "INSTALLATION_DATE":    ("20-02-2026", "28-12-2026", "date DD-MM-YYYY, 10 chars"),
    "SANCTIONED_CAPACITY":  ("5", "10.25", "kW, plain number (≤ 2 decimals)"),
    "SOLAR_CAPACITY":       ("5.4", "10.25", "kW, plain number (≤ 2 decimals)"),
    "INVERTER_CAPACITY":    ("5", "10.5", "kW from the dropdown"),
    "PANEL_WATT":           ("540", "620", "watts, 3 digits"),
    "NO_OF_PANEL":          ("10", "24", "count, 1-2 digits"),
    "TOTAL_PANEL_CAPACITY": ("5400", "14880", "watts = watt × panels, 4-5 digits"),
    "PANEL_GUARANTEE":      ("30 YEAR", "30 YEAR", "'NN YEAR'"),
    "INVERTER_GUARANTEE":   ("10 YEAR", "10 YEAR", "'NN YEAR'"),
    "INVERTER_MAKE":        ("UTL", "GOODWE POWER SUPPLY", "dropdown; longest make ~20 chars"),
    "PANEL_COMPANY":        ("WAAREE", "RENEWSYS INDIA PVT LTD", "dropdown; longest make ~22 chars"),
    "INVERTER_SR_NO":       ("GW5K2026INV88231", "GW5K2026INV88231, GW5K2026INV88232",
                             "comma-separated; 1 serial ~16 chars, 2 inverters ~34"),
    "INSTALLATION_CITY":    ("Chalisgaon", "Chhatrapati Sambhajinagar", "dropdown; longest 25 chars"),
    "INSTALLATION_DISTRICT": ("Jalgaon", "Chhatrapati Sambhajinagar", "dropdown; longest 25 chars"),
    "DISCOM_REGISTERED_OFFICE": ("MSEDCL, Chalisgaon",
                                 "Prakashgad, Plot No. G-9, Anant Kanekar Marg, Bandra (East), "
                                 "Mumbai - 400051",
                                 "free text; MSEDCL's registered office is ~80 chars"),
    "AGREEMENT_SYSTEM_COST": ("2,40,000", "10,00,000", "rupees, Indian grouping, ≤ 9 chars"),
    "SYSTEM_COST":          ("2,75,000", "10,00,000", "rupees (must never be on a template)"),
}


def text_width(text: str, font: str, size: float) -> float:
    return fitz.get_text_length(text, _FONTS[(font, True)], size)


def lines_needed(text: str, font: str, size: float, width: float) -> int:
    """Greedy word wrap, like pdf_fill._wrap; a word wider than the box counts as overflow."""
    n, line = 1, ""
    for word in text.split(" "):
        if text_width(word, font, size) > width:
            return 99
        trial = f"{line} {word}" if line else word
        if text_width(trial, font, size) <= width:
            line = trial
        else:
            n, line = n + 1, word
    return n


def fit(text: str, font: str, size: float, min_size: float, w: float, h: float) -> tuple[str, float]:
    """Mirror of pdf_fill.fit_text's decision: (status, size it prints at)."""
    if text_width(text, font, size) <= w:
        return "OK", size
    s = size
    while s > size * SHRINK_OK:
        s -= 0.25
        if text_width(text, font, s) <= w:
            return "SHRINKS", s
    if h >= 2 * size * LINE:
        s = size
        while s >= min_size:
            n = lines_needed(text, font, s, w)
            if n * s * LINE <= h + 0.5:
                return "WRAPS", s
            s -= 0.25
    s = size * SHRINK_OK
    while s > min_size:
        s -= 0.25
        if text_width(text, font, s) <= w:
            return "SHRINKS", s
    return "OVERFLOW", min_size


def _on_line(words, baseline: float, size: float):
    return [w for w in words if w[3] > baseline - size * 0.6 and w[3] < baseline + size * 0.45]


def label_for(words, box: fitz.Rect, baseline: float, size: float) -> str:
    """Printed words on the field's own line, left of the box (its label)."""
    left = sorted((w for w in _on_line(words, baseline, size) if w[2] <= box.x0 + 1), key=lambda w: w[0])
    if not left:   # table row: the label is vertically centred, not on the value's baseline
        left = sorted((w for w in words if w[2] <= box.x0 + 1 and w[1] < box.y1 - 1 and w[3] > box.y0 + 1),
                      key=lambda w: (round(w[1]), w[0]))
        left = [w for w in left if not w[4].isdigit() or len(w[4]) > 2]   # drop "Sr.No" numbers
    return " ".join(w[4] for w in left[-7:])[-55:].strip() or "—"


def text_after(words, box: fitz.Rect, baseline: float, size: float) -> str:
    """The words printed right after the box on the same line ('' = none)."""
    right = sorted((w for w in _on_line(words, baseline, size) if w[0] >= box.x1 - 1), key=lambda w: w[0])
    return " ".join(w[4] for w in right[:3])


def analyse() -> list[dict]:
    rows = []
    for key in dg.TEMPLATES:
        mp = PDF_TEMPLATE_DIR / f"{key}.fields.json"
        if not mp.exists():
            continue
        fmap = json.loads(mp.read_text(encoding="utf-8"))
        doc = fitz.open(PDF_TEMPLATE_DIR / f"{key}.pdf")
        cache = {}
        for f in fmap["fields"]:
            pno = f["page"]
            if pno not in cache:
                pg = doc[pno]
                cache[pno] = (pg, pg.get_text("words"))
            pg, words = cache[pno]
            box = fitz.Rect(f["box"])
            row = {"doc": key, "page": pno + 1, "key": f["key"], "type": f["type"],
                   "box": box, "w_mm": box.width / PT_PER_MM, "h_mm": box.height / PT_PER_MM}
            if f["type"] == "image":
                rows.append(row)
                continue
            font, size, mn = f.get("font", "sans"), f["size"], f.get("min_size", 6.5)
            typ, longest, rule = FIELD_SPECS.get(f["key"], ("", "", "?"))
            base = f.get("baseline", box.y1)
            after = text_after(words, box, base, size)
            cell = not after          # nothing printed after it: a column / table cell
            lines = max(1, int((box.height + 0.5) // (size * LINE)))
            st_t, _ = fit(typ, font, size, mn, box.width, box.height) if typ else ("—", size)
            st_l, sz_l = fit(longest, font, size, mn, box.width, box.height) if longest else ("—", size)
            need = text_width(longest, font, size)
            if st_l in ("OK", "SHRINKS") and not cell and box.width > 2 * need + 10:
                st_l = "TOO WIDE"
            if st_l in ("SHRINKS", "WRAPS") and sz_l < 8.5:
                st_l = "TOO SMALL"
            # Ideal: the longest value on one line + 2 mm; long free text
            # (over ~120 mm) is better given 2-3 lines than one wide box.
            ideal_w = need + 2 * PT_PER_MM if need <= 120 * PT_PER_MM else None
            row.update({
                "label": label_for(words, box, base, size), "after": after, "font": font, "size": size,
                "min_size": mn, "cell": cell, "lines": lines, "typical": typ,
                "longest": longest, "rule": rule, "status_typical": st_t,
                "status": st_l, "prints_at": sz_l, "need_mm": need / PT_PER_MM,
                "ideal_mm": ideal_w / PT_PER_MM if ideal_w else None,
                "marker_mm": fitz.get_text_length("${%s}$" % f["key"], _FONTS[(font, False)], size) / PT_PER_MM,
                "chars_fit": int(box.width // max(0.1, text_width("0", font, size))),
            })
            rows.append(row)
        doc.close()
    return rows


def fmt_mm(v):
    return "multi-line" if v is None else f"{v:.0f}"


def report(rows: list[dict]) -> str:
    out = []
    P = out.append
    texts = [r for r in rows if r["type"] == "text"]
    P("# Document fields: space on the PDF templates\n")
    P("Generated by `backend/scripts/field_space_report.py` from `backend/DOCS/pdf/*.fields.json`. "
      "Widths are in mm (A4 = 210 mm wide, ~160 mm between margins). "
      "Values print in bold Helvetica (sans) / Times (serif) at the marker's own size.\n")
    counts = defaultdict(int)
    for r in texts:
        counts[r["status"]] += 1
    P("**Longest-value check, all boxes:** " + ", ".join(f"{k} {v}" for k, v in sorted(counts.items())) + "\n")

    # ── 1. Per field ──
    P("## 1. Fields: where each is used and how much room it needs\n")
    P("| Field | Rule | Longest realistic value | Needs (mm, 1 line) | Used in (doc · page · box mm · status) |")
    P("|---|---|---|---|---|")
    by_key = defaultdict(list)
    for r in texts:
        by_key[r["key"]].append(r)
    for k in sorted(by_key, key=lambda k: (-len(by_key[k]), k)):
        rs = by_key[k]
        uses = "<br>".join(
            f"{r['doc']} · p{r['page']} · {r['w_mm']:.0f}×{r['h_mm']:.0f} · **{r['status']}**" for r in rs)
        need = ", ".join(sorted({f"{r['need_mm']:.0f} @{r['size']:g}pt" for r in rs}))
        P(f"| `{k}` | {rs[0]['rule']} | {rs[0]['longest']} | {need} | {uses} |")
    imgs = [r for r in rows if r["type"] == "image"]
    if imgs:
        P("\nImage boxes: " + "; ".join(
            f"`{r['key']}` {r['doc']} p{r['page']} {r['w_mm']:.0f}×{r['h_mm']:.0f} mm" for r in imgs) + "\n")

    # ── 2. Per document ──
    P("\n## 2. Per document: every box\n")
    P("*Box* = room the value gets now. *Ideal* = longest value on one line + 2 mm. "
      "*Where* = column (nothing printed after the box: table cell or end of line) or inline (inside a sentence, followed by the words shown). "
      "For inline boxes the box width is the gap you see on paper.\n")
    for doc in dg.TEMPLATES:
        rs = [r for r in rows if r["doc"] == doc]
        if not rs:
            continue
        P(f"\n### {doc} — {dg.document_label(doc)}\n")
        P("| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |")
        P("|---|---|---|---|---|---|---|---|---|---|---|")
        for r in rs:
            if r["type"] == "image":
                P(f"| {r['page']} | `{r['key']}` | (image) | — | — | {r['w_mm']:.0f}×{r['h_mm']:.0f} | — | — | — | — | — |")
                continue
            where = "column" if r["cell"] else f"inline, before “{r['after']}”"
            P(f"| {r['page']} | `{r['key']}` | {r['label']} | {where} | {r['font']} {r['size']:g}pt "
              f"| {r['w_mm']:.0f}×{r['h_mm']:.0f} ({r['lines']}) | {r['marker_mm']:.0f} | {r['status_typical']} | **{r['status']}** "
              f"| {r['prints_at']:.1f}pt | {fmt_mm(r['ideal_mm'])} |")
    return "\n".join(out) + "\n"


def fill_longest(out_dir: Path) -> None:
    """Fill each template with the longest values and outline every box."""
    out_dir.mkdir(parents=True, exist_ok=True)
    from app.services import pdf_fill
    cust = {k: v[1] for k, v in FIELD_SPECS.items()}
    for key in dg.TEMPLATES:
        if not pdf_fill.has_pdf_template(key):
            continue
        fmap = pdf_fill.load_field_map(key)
        doc = fitz.open(pdf_fill.template_pdf_path(key))
        for f in fmap["fields"]:
            pg = doc[f["page"]]
            box = fitz.Rect(f["box"])
            pg.draw_rect(box, color=(1, 0, 0), width=0.6)
            if f["type"] != "text":
                continue
            fontname = _FONTS[(f.get("font", "sans"), True)]
            ok = pdf_fill.fit_text(pg, box, cust.get(f["key"], f["key"]), fontname=fontname,
                                   size=f["size"], min_size=f.get("min_size", 6.5),
                                   baseline=f.get("baseline"))
            if not ok:
                pg.draw_rect(box, color=(1, 0, 0), fill=(1, 0, 0), fill_opacity=0.12, width=1.2)
        doc.save(out_dir / f"{key}_longest.pdf")
        doc.close()


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", help="write the Markdown report here")
    ap.add_argument("--fill", help="folder for templates filled with the longest values")
    a = ap.parse_args()
    text = report(analyse())
    if a.out:
        Path(a.out).write_text(text, encoding="utf-8")
        print(f"Report -> {a.out}")
    else:
        sys.stdout.reconfigure(encoding="utf-8")
        print(text)
    if a.fill:
        fill_longest(Path(a.fill))
        print(f"Filled templates -> {a.fill}")


if __name__ == "__main__":
    main()
