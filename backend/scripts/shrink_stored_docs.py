"""
Shrink customer files already in R2 that are over their size budget.

New uploads and new generations are fitted when they are made
(services/compress.py): every PDF under 300 KB, the stamped NP page under
100 KB and the NP Agreement under 200 KB (the two are joined at delivery).
Files stored before compression handled transparent images and fonts — DCRs
from the portal mostly, 600 KB to 1 MB — stay as they were until shrunk here.

    python scripts/shrink_stored_docs.py list            # changes nothing
    python scripts/shrink_stored_docs.py run             # asks you to type SHRINK
    python scripts/shrink_stored_docs.py run --customer <id>

`run` downloads each file over budget, fits it, and uploads it back under the
same name only when the new one is smaller. Every original is saved first to
backend/backups/shrink-<time>/ (same paths as in R2), so any file can be put
back by hand. Text, QR codes and drawings are unchanged; only images are
recompressed and fonts cut down to the letters used.
"""
import argparse
import sys
from datetime import datetime
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

BACKUPS_DIR = BACKEND_DIR / "backups"


def over_budget(objects: list[dict], budget) -> list[dict]:
    """The stored PDFs bigger than budget(name), biggest first."""
    out = [dict(o, budget=budget(o["name"])) for o in objects
           if o["name"].lower().endswith(".pdf") and o["size"] > budget(o["name"])]
    return sorted(out, key=lambda o: -o["size"])


def _kb(n: int) -> str:
    return f"{round(n / 1024)} KB"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("list", "run"):
        p = sub.add_parser(name)
        p.add_argument("--customer", help="only this customer id")
    args = parser.parse_args(argv)

    from app.services import storage
    from app.services.compress import fit_pdf_under
    from app.services.doc_generation import pdf_budget

    prefix = f"customers/{args.customer}/" if args.customer else "customers/"
    big = over_budget(storage.list_objects(prefix), pdf_budget)
    if not big:
        print("Every stored PDF is within its budget.")
        return 0
    for o in big:
        print(f"{_kb(o['size']):>8}  (budget {_kb(o['budget'])})  {o['key']}")
    print(f"{len(big)} file(s) over budget.")
    if args.cmd == "list":
        return 0

    if input("Type SHRINK to shrink them (originals are saved locally first): ").strip() != "SHRINK":
        print("Nothing changed.")
        return 1
    backup = BACKUPS_DIR / f"shrink-{datetime.now():%Y%m%d-%H%M%S}"
    saved = done = 0
    for o in big:
        try:
            data = storage.download_bytes(o["key"])
            local = backup / o["key"]
            local.parent.mkdir(parents=True, exist_ok=True)
            local.write_bytes(data)
            fitted = fit_pdf_under(data, o["budget"])
            if len(fitted) >= len(data):
                print(f"  kept     {o['key']} ({_kb(len(data))}, could not shrink)")
                continue
            storage.upload_bytes(fitted, o["key"], "application/pdf")
            saved += len(data) - len(fitted)
            done += 1
            note = "" if len(fitted) <= o["budget"] else "  (still over budget)"
            print(f"  shrunk   {o['key']}: {_kb(len(data))} -> {_kb(len(fitted))}{note}")
        except Exception as e:   # one bad file never stops the rest
            print(f"  FAILED   {o['key']}: {e}")
    print(f"Shrunk {done} of {len(big)} file(s), {saved / 1024 / 1024:.1f} MB saved. Originals: {backup}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
