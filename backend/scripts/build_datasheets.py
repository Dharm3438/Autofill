"""
Build the panel / inverter datasheets that go into Download Documents.

The source sheets live in backend/Data sheet/, one PDF per make and size range;
the file name is the only place the range is written:

    "<Make> <min> to <max>.pdf"   e.g. "Adani 520 to 555.pdf", "SMA 3-6 KW.pdf",
                                       "waaree 600 635.pdf" ("to", "-" or a space)
    "<Make> <size>.pdf"           one size only, e.g. "UTL 5kw.pdf"

A number of 100 or more is a panel's watts, below 100 an inverter's kW.

    python scripts/build_datasheets.py build    # compress into datasheets_build/ (changes nothing else)
    python scripts/build_datasheets.py upload   # build, send to R2, write DOCS/datasheets/index.json

`upload` puts each built sheet in R2 at datasheets/<file> (only those R2
doesn't already hold at the same size), removes R2 sheets no longer built, and
only then writes DOCS/datasheets/index.json — commit that file: it is what
the app picks from, so it never lists a sheet R2 doesn't have.

`build` shrinks every sheet towards SHEET_MAX_BYTES (150 KB) so an inverter
sheet + a panel sheet joined at download stay at 300 KB or less, and writes
datasheets_build/index.json. A vector sheet (drawings, fonts) still over the
budget is turned into a picture of itself if that fits, else kept sharp and
flagged BIG; the build fails only when the biggest pair is over 300 KB or a
file name can't be read.
"""
import argparse
import io
import json
import re
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

import fitz  # noqa: E402  PyMuPDF
from PIL import Image  # noqa: E402

from app.services.compress import fit_pdf_under  # noqa: E402
from app.services.datasheets import make_key  # noqa: E402

SOURCE_DIR = BACKEND_DIR / "Data sheet"
BUILD_DIR = BACKEND_DIR / "datasheets_build"
INDEX_PATH = BACKEND_DIR / "DOCS" / "datasheets" / "index.json"
R2_PREFIX = "datasheets/"
SHEET_MAX_BYTES = 150 * 1024      # the target for one sheet ("BIG" when over)
PAIR_MAX_BYTES = 300 * 1024       # the rule: inverter + panel sheet joined
PANEL_MIN = 100          # a number this big is watts (panel), smaller is kW (inverter)

# Spellings in file names → the make's text in the dropdown lists.
MAKE_ALIASES = {"polyvab": "Polycab", "ksolar": "KSOLARE", "ksolare": "KSOLARE",
                "goodwe": "GOODWE", "goodv": "GOODWE"}

_NAME = re.compile(
    r"^\s*(?P<make>[A-Za-z][A-Za-z ]*?)\s*"
    r"(?P<a>\d+(?:\.\d+)?)\s*(?:kw)?\s*"
    r"(?:(?:to|-)?\s*(?P<b>\d+(?:\.\d+)?)\s*(?:kw)?)?\s*$",
    re.IGNORECASE,
)


def parse_name(stem: str) -> dict:
    """File name (without .pdf) → {kind, make, key, min, max}; ValueError if unreadable."""
    m = _NAME.match(stem)
    if not m:
        raise ValueError(f"can't read make and range from {stem!r}")
    raw_make = m["make"].strip()
    make = MAKE_ALIASES.get(make_key(raw_make), raw_make)
    a = float(m["a"])
    b = float(m["b"]) if m["b"] else a
    lo, hi = min(a, b), max(a, b)
    kind = "panel" if lo >= PANEL_MIN else "inverter"
    if (hi >= PANEL_MIN) != (lo >= PANEL_MIN):
        raise ValueError(f"{stem!r} mixes watts and kW")
    num = (lambda v: int(v)) if kind == "panel" else (lambda v: v)
    return {"kind": kind, "make": make, "key": make_key(make), "min": num(lo), "max": num(hi)}


# Sharpest first; the first that fits is kept. 200 dpi prints crisp, 110 still reads.
_RASTER_STEPS = ((200, 80), (175, 75), (150, 72), (130, 68), (110, 62))


def rasterize_under(data: bytes, max_bytes: int) -> bytes:
    """For a sheet made of vector drawings and fonts (nothing for image
    compression to work on): each page becomes one JPEG picture of itself, at
    the highest resolution/quality that fits. Looks the same; the text is no
    longer selectable. Returns the smallest made if none fits."""
    best = None
    with fitz.open(stream=data, filetype="pdf") as src:
        for dpi, quality in _RASTER_STEPS:
            out = fitz.open()
            for page in src:
                pix = page.get_pixmap(dpi=dpi)
                new = out.new_page(width=page.rect.width, height=page.rect.height)
                # Pillow packs the same picture ~5 % smaller than PyMuPDF's JPEG.
                jpeg = io.BytesIO()
                Image.frombytes("RGB", (pix.width, pix.height), pix.samples).save(
                    jpeg, format="JPEG", quality=quality, optimize=True)
                new.insert_image(new.rect, stream=jpeg.getvalue())
            made = out.tobytes(garbage=4, deflate=True)
            out.close()
            if best is None or len(made) < len(best):
                best = made
            if len(made) <= max_bytes:
                return made
    return best


def _fmt(v) -> str:
    return f"{v:g}"


def build(args) -> int:
    sources = sorted(p for p in SOURCE_DIR.glob("*.pdf") if p.is_file())
    if not sources:
        print(f"No PDFs in {SOURCE_DIR}")
        return 1
    BUILD_DIR.mkdir(exist_ok=True)
    entries, problems = [], []
    for src in sources:
        try:
            info = parse_name(src.stem)
        except ValueError as e:
            problems.append(str(e))
            continue
        out_name = f"{info['kind']}_{info['key']}_{_fmt(info['min'])}-{_fmt(info['max'])}.pdf"
        data = src.read_bytes()
        small = fit_pdf_under(data, SHEET_MAX_BYTES)
        how = "compressed" if len(small) < len(data) else "as is"
        if len(small) > SHEET_MAX_BYTES:
            pictured = rasterize_under(data, SHEET_MAX_BYTES)
            # Only a picture that fits: a blurrier one is no better than a
            # sharp sheet a little over (the pair check below decides).
            if len(pictured) <= SHEET_MAX_BYTES:
                small, how = pictured, "as picture"
        with fitz.open(stream=small, filetype="pdf") as d:
            pages = len(d)
        (BUILD_DIR / out_name).write_bytes(small)
        ok = len(small) <= SHEET_MAX_BYTES
        entries.append({**info, "source": src.name, "file": out_name,
                        "r2_key": f"datasheets/{out_name}", "bytes": len(small), "pages": pages, "how": how})
        print(f"{'OK ' if ok else 'BIG'} {src.name:<28} {len(data) // 1024:>5} KB -> "
              f"{len(small) // 1024:>4} KB  {pages}p  {how:<10} {info['kind']:<8} {info['make']} "
              f"{_fmt(info['min'])}-{_fmt(info['max'])}")

    # Two sheets for the same make whose ranges overlap: the higher range wins
    # at download; list them so it is no surprise.
    for i, a in enumerate(entries):
        for b in entries[i + 1:]:
            if (a["kind"], a["key"]) == (b["kind"], b["key"]) and a["min"] <= b["max"] and b["min"] <= a["max"]:
                print(f"note: {a['source']} and {b['source']} overlap; the higher range wins")

    # What really must hold: any inverter sheet + any panel sheet, joined,
    # stays within PAIR_MAX_BYTES.
    inverters = [e for e in entries if e["kind"] == "inverter"]
    panels = [e for e in entries if e["kind"] == "panel"]
    if inverters and panels:
        inv = max(inverters, key=lambda e: e["bytes"])
        pan = max(panels, key=lambda e: e["bytes"])
        worst = inv["bytes"] + pan["bytes"]
        print(f"\nBiggest pair: {inv['source']} + {pan['source']} = {worst // 1024} KB "
              f"(limit {PAIR_MAX_BYTES // 1024} KB)")
        if worst > PAIR_MAX_BYTES:
            problems.append(f"the biggest pair is {worst // 1024} KB, over {PAIR_MAX_BYTES // 1024} KB")

    (BUILD_DIR / "index.json").write_text(json.dumps(entries, indent=2) + "\n", encoding="utf-8")
    if problems:
        print("\nProblems:")
        for p in problems:
            print("  -", p)
        return 1
    print(f"\n{len(entries)} sheets in {BUILD_DIR}")
    if args.cmd == "upload":
        return upload(entries)
    return 0


def upload(entries: list[dict]) -> int:
    from app.services import storage
    have = {o["key"]: o["size"] for o in storage.list_objects(R2_PREFIX)}
    sent = 0
    for e in entries:
        data = (BUILD_DIR / e["file"]).read_bytes()
        if have.get(e["r2_key"]) == len(data):
            continue
        storage.upload_bytes(data, e["r2_key"], "application/pdf")
        sent += 1
        print(f"uploaded {e['r2_key']} ({len(data) // 1024} KB)")
    stale = sorted(set(have) - {e["r2_key"] for e in entries})
    if stale:
        storage.delete_keys(stale)
        print("removed from R2:", ", ".join(stale))
    keep = ("kind", "make", "key", "min", "max", "r2_key", "bytes", "pages", "source")
    INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)
    INDEX_PATH.write_text(json.dumps([{k: e[k] for k in keep} for e in entries], indent=2) + "\n",
                          encoding="utf-8")
    print(f"{sent} uploaded, {len(entries) - sent} already there. Wrote {INDEX_PATH} — commit it.")
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("build", help="compress every sheet into datasheets_build/")
    sub.add_parser("upload", help="build, upload to R2 and write DOCS/datasheets/index.json")
    args = ap.parse_args()
    sys.exit(build(args))


if __name__ == "__main__":
    main()
