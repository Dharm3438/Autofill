"""
Find and remove R2 folders left behind by customers that no longer exist.

Every customer's files live under customers/<id>/ in R2. Deleting a customer
in the app now removes that folder too, but folders from before that change —
and from `customer_data.py delete`, which wipes customers but leaves R2 alone
so a re-import can find them again — stay until removed here.

    python scripts/r2_orphans.py list
    python scripts/r2_orphans.py delete                      # asks you to type DELETE
    python scripts/r2_orphans.py delete --include-backed-up  # also folders a local backup still names

`list` changes nothing. A folder whose customer id appears in a local backup
under backend/backups/ is kept by `delete` unless --include-backed-up is given:
restoring that backup would bring the customer back and expect their files.
Deleting from R2 cannot be undone.
"""
import argparse
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

BACKUPS_DIR = BACKEND_DIR / "backups"
BACKUP_SUFFIXES = (".json", ".jsonl", ".bson", ".gz")
MAX_BACKUP_FILE = 200 * 1024 * 1024


def find_orphans(folders: dict[str, int], customer_ids: set[str]) -> dict[str, int]:
    """{folder id: bytes} for folders whose customer is not in the database."""
    return {cid: size for cid, size in folders.items() if cid not in customer_ids}


def backed_up_ids(ids: set[str], backups_dir: Path = BACKUPS_DIR) -> dict[str, list[str]]:
    """{id: [backup folder names]} for the ids that appear in a local backup file."""
    found: dict[str, set[str]] = {}
    if not ids or not backups_dir.is_dir():
        return {}
    needles = {i: i.encode() for i in ids}
    for f in backups_dir.rglob("*"):
        if not f.is_file() or f.suffix not in BACKUP_SUFFIXES or f.stat().st_size > MAX_BACKUP_FILE:
            continue
        try:
            data = f.read_bytes()
        except OSError:
            continue
        for cid, needle in needles.items():
            if needle in data:
                found.setdefault(cid, set()).add(f.relative_to(backups_dir).parts[0])
    return {cid: sorted(names) for cid, names in found.items()}


def _mb(n: int) -> str:
    return f"{n / 1024 / 1024:.1f} MB"


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list", help="show orphan folders (changes nothing)")
    d = sub.add_parser("delete", help="delete orphan folders (asks for DELETE)")
    d.add_argument("--include-backed-up", action="store_true",
                   help="also delete folders whose customer is in a local backup")
    args = parser.parse_args(argv)

    from pymongo import MongoClient
    from app.core.config import settings
    from app.services import storage

    # R2 first, then the database: a customer added in between then counts as
    # existing, never as an orphan.
    folders = storage.list_customer_folders()
    db = MongoClient(settings.MONGODB_URI)["solar_docs"]
    customer_ids = {str(c["_id"]) for c in db.customers.find({}, {"_id": 1})}
    orphans = find_orphans(folders, customer_ids)
    in_backups = backed_up_ids(set(orphans))

    total = sum(folders.values())
    print(f"R2: {len(folders)} customer folders, {_mb(total)}; {len(customer_ids)} customers in the database")
    print(f"Orphan folders: {len(orphans)}, {_mb(sum(orphans.values()))}")
    for cid, size in sorted(orphans.items(), key=lambda x: -x[1]):
        note = f"  (in backup: {', '.join(in_backups[cid])})" if cid in in_backups else ""
        print(f"  customers/{cid}/  {size // 1024} KB{note}")

    if args.cmd == "list" or not orphans:
        return 0

    targets = [cid for cid in orphans if args.include_backed_up or cid not in in_backups]
    kept = len(orphans) - len(targets)
    if kept:
        print(f"Keeping {kept} folder(s) named in a local backup (use --include-backed-up to delete them too).")
    if not targets:
        print("Nothing to delete.")
        return 0
    size = sum(orphans[c] for c in targets)
    print(f"\nAbout to delete {len(targets)} folder(s), {_mb(size)}, from R2. This cannot be undone.")
    if input("Type DELETE to continue: ").strip() != "DELETE":
        print("Cancelled. Nothing was deleted.")
        return 1
    for cid in targets:
        storage.delete_prefix(storage.customer_prefix(cid))
        print(f"  deleted customers/{cid}/")
    print(f"Done: {len(targets)} folder(s), {_mb(size)} freed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
