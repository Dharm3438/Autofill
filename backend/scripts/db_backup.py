"""
Exact snapshot of the MongoDB database, and a way to put it back.

Use it before any bulk change (an import, a migration): if the change goes
wrong, restore the snapshot and the data is exactly as it was. Run from the
backend/ directory with the venv active; it uses MONGODB_URI from backend/.env.

    # 1. Snapshot every collection to backups/db-<date>/
    python scripts/db_backup.py backup

    # 2. Check a snapshot is complete and readable (and, optionally, that a
    #    database holds exactly what it holds).
    python scripts/db_backup.py verify --backup backups/db-<date>
    python scripts/db_backup.py verify --backup backups/db-<date> --db solar_docs_restore_test

    # 3. Prove it restores, without touching the live data:
    python scripts/db_backup.py restore --backup backups/db-<date> --target-db solar_docs_restore_test
    python scripts/db_backup.py drop-test-db --db solar_docs_restore_test

    # 4. Put the live data back (takes a safety snapshot of the current state
    #    first, then asks you to type RESTORE).
    python scripts/db_backup.py restore --backup backups/db-<date>

What is saved: every collection except the short-lived auth ones
(auth_codes, auth_attempts, idempotency), as MongoDB canonical Extended JSON,
so ids, dates, ints and floats come back with exactly the same types. Each
collection's indexes and a checksum of each file go in manifest.json.

What restore puts back by default: the customer data — customers,
signing_submissions, inventory, catalog_items (the dropdown lists an import
adds to), plan_items (the Today page's team plans) and quotations (older backups
lack those two, so they leave them alone). Each of those collections is replaced with the snapshot's copy, so
anything added after the snapshot is removed. Users are left alone (restoring
them would undo password changes and role edits) unless you pass
--include-users. Files in Cloudflare R2 are not saved or touched.
"""
import argparse
import hashlib
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

from bson import json_util  # noqa: E402
from bson.json_util import CANONICAL_JSON_OPTIONS  # noqa: E402
from app.core.database import forget_startup_jobs  # noqa: E402

LIVE_DB = "solar_docs"
FORMAT = "solar-docs-db-backup/1"
# Short-lived auth data: worthless in a backup and wrong to bring back.
SKIPPED = {"auth_codes", "auth_attempts", "idempotency"}
# What `restore` replaces unless told otherwise.
CUSTOMER_DATA = ("customers", "signing_submissions", "inventory", "catalog_items", "plan_items",
                 "quotations")
# Index options that describe the server, not the index.
_INDEX_META = {"key", "v", "ns"}


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _indexes(coll) -> list:
    out = []
    for name, info in coll.index_information().items():
        if name == "_id_":
            continue
        opts = {k: v for k, v in info.items() if k not in _INDEX_META}
        out.append({"name": name, "key": [[f, d] for f, d in info["key"]], "options": opts})
    return out


# ── backup ────────────────────────────────────────────────────────────────────

def backup(db, out: Path, quiet: bool = False) -> Path:
    """Write every collection of `db` (except SKIPPED) to `out`, then read the
    files back and check them before reporting success."""
    names = sorted(n for n in db.list_collection_names() if n not in SKIPPED and not n.startswith("system."))
    # Read everything first, so a dropped connection doesn't leave half a folder.
    data = {n: list(db[n].find({}).sort("_id", 1)) for n in names}
    indexes = {n: _indexes(db[n]) for n in names}

    out.mkdir(parents=True, exist_ok=False)
    manifest = {
        "format": FORMAT,
        "database": db.name,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "collections": {},
    }
    for n in names:
        path = out / f"{n}.json"
        path.write_text(json_util.dumps(data[n], json_options=CANONICAL_JSON_OPTIONS), encoding="utf-8")
        manifest["collections"][n] = {
            "count": len(data[n]),
            "file": path.name,
            "sha256": _sha256(path),
            "indexes": indexes[n],
        }
    (out / "manifest.json").write_text(json.dumps(manifest, indent=2, default=str), encoding="utf-8")

    verify(out)  # raises if anything didn't land on disk intact
    if not quiet:
        print(f"Backed up {db.name} to {out}")
        for n in names:
            print(f"  {n:<22} {len(data[n]):>6}")
    return out


# ── reading / checking a backup ───────────────────────────────────────────────

def load_manifest(path: Path) -> dict:
    mf = Path(path) / "manifest.json"
    if not mf.is_file():
        raise SystemExit(f"{path} is not a database backup (no manifest.json)")
    manifest = json.loads(mf.read_text(encoding="utf-8"))
    if manifest.get("format") != FORMAT:
        raise SystemExit(f"Unknown backup format in {path}: {manifest.get('format')!r}")
    return manifest


def load_collection(path: Path, name: str) -> list:
    manifest = load_manifest(path)
    entry = manifest["collections"].get(name)
    if entry is None:
        raise SystemExit(f"Backup {path} has no collection {name!r}")
    file = Path(path) / entry["file"]
    if _sha256(file) != entry["sha256"]:
        raise SystemExit(f"{file} has changed since the backup was made (checksum mismatch)")
    docs = json_util.loads(file.read_text(encoding="utf-8"), json_options=CANONICAL_JSON_OPTIONS)
    if len(docs) != entry["count"]:
        raise SystemExit(f"{file} holds {len(docs)} documents, the manifest says {entry['count']}")
    return docs


def _canon(doc) -> str:
    return json_util.dumps(doc, json_options=CANONICAL_JSON_OPTIONS, sort_keys=True)


def verify(path: Path, db=None, collections=None) -> dict:
    """Check every file against the manifest. With `db`, also check the
    database holds exactly the backup's documents (same ids, same values, same
    types) for `collections` (default: all in the backup). Returns
    {collection: list of problems}; raises SystemExit if there are any."""
    manifest = load_manifest(path)
    names = list(collections or manifest["collections"])
    problems = {}
    for n in names:
        docs = load_collection(path, n)
        if db is None:
            continue
        saved = {_canon(d["_id"]): _canon(d) for d in docs}
        live = {_canon(d["_id"]): _canon(d) for d in db[n].find({})}
        issues = []
        if missing := saved.keys() - live.keys():
            issues.append(f"{len(missing)} documents missing from the database")
        if extra := live.keys() - saved.keys():
            issues.append(f"{len(extra)} documents in the database that aren't in the backup")
        if changed := [k for k in saved.keys() & live.keys() if saved[k] != live[k]]:
            issues.append(f"{len(changed)} documents differ")
        if issues:
            problems[n] = issues
    if problems:
        lines = [f"  {n}: {'; '.join(i)}" for n, i in problems.items()]
        raise SystemExit("Database does not match the backup:\n" + "\n".join(lines))
    return problems


# ── restore ───────────────────────────────────────────────────────────────────

def restore(client, path: Path, target_db: str = LIVE_DB, collections=None, include_users: bool = False,
            confirm: bool = True, safety_dir: Path | None = None) -> dict:
    """Replace `collections` in `target_db` with the backup's copy.

    Restoring into the live database first snapshots its current state to
    `safety_dir` (so a restore can itself be undone) and asks for RESTORE to be
    typed. Returns {collection: documents restored}."""
    manifest = load_manifest(path)
    names = list(collections or [n for n in CUSTOMER_DATA if n in manifest["collections"]])
    if include_users and "users" not in names:
        names.append("users")
    if "users" in names and not include_users:
        raise SystemExit("Restoring users undoes password changes and role edits: pass --include-users to do it.")
    unknown = [n for n in names if n not in manifest["collections"]]
    if unknown:
        raise SystemExit(f"Backup {path} has no collection(s): {', '.join(unknown)}")

    # Load and check everything before writing anything.
    docs = {n: load_collection(path, n) for n in names}
    db = client[target_db]

    print(f"Restore {path} into database {target_db!r} (backup taken {manifest['created_at']}):")
    for n in names:
        print(f"  {n:<22} now {db[n].count_documents({}):>6}  ->  backup {len(docs[n]):>6}")

    if target_db == LIVE_DB:
        safety_dir = safety_dir or BACKEND_DIR / "backups" / f"db-{datetime.now():%Y%m%d-%H%M%S}-before-restore"
        backup(db, safety_dir, quiet=True)
        print(f"Current state saved first to {safety_dir} (restore that to undo this).")
        if confirm and input("Type RESTORE to replace these collections: ").strip() != "RESTORE":
            raise SystemExit("Cancelled — nothing was changed.")

    for n in names:
        coll = db[n]
        coll.delete_many({})
        if docs[n]:
            coll.insert_many(docs[n], ordered=True)
        existing = set(coll.index_information())
        for ix in manifest["collections"][n]["indexes"]:
            if ix["name"] not in existing:
                coll.create_index([tuple(k) for k in ix["key"]], name=ix["name"], **ix["options"])

    verify(path, db, names)  # raises if the database doesn't now match exactly
    forget_startup_jobs(db)
    print("Restored and checked: the database now matches the backup for these collections.")
    return {n: len(docs[n]) for n in names}


def drop_test_db(client, name: str) -> None:
    if name == LIVE_DB or not name.endswith("_test"):
        raise SystemExit(f"Refusing to drop {name!r}: only databases whose name ends in _test.")
    client.drop_database(name)
    print(f"Dropped {name}.")


# ── command line ──────────────────────────────────────────────────────────────

def _client():
    os.chdir(BACKEND_DIR)  # so pydantic-settings finds backend/.env
    from pymongo import MongoClient
    from app.core.config import settings
    return MongoClient(settings.MONGODB_URI)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("backup", help="snapshot the database to a folder")
    b.add_argument("--out", type=Path, default=BACKEND_DIR / "backups" / f"db-{datetime.now():%Y%m%d-%H%M%S}")
    v = sub.add_parser("verify", help="check a backup (and optionally a database against it)")
    v.add_argument("--backup", type=Path, required=True)
    v.add_argument("--db", help="also check this database holds exactly the backup's documents")
    r = sub.add_parser("restore", help="replace the customer-data collections with a backup's copy")
    r.add_argument("--backup", type=Path, required=True)
    r.add_argument("--target-db", default=LIVE_DB)
    r.add_argument("--collections", nargs="+", help=f"default: {' '.join(CUSTOMER_DATA)}")
    r.add_argument("--include-users", action="store_true")
    r.add_argument("--yes", action="store_true", help="don't ask for RESTORE (a safety backup is still taken)")
    d = sub.add_parser("drop-test-db", help="delete a scratch database used to test a restore")
    d.add_argument("--db", required=True)
    args = ap.parse_args()

    client = _client()
    if args.cmd == "backup":
        backup(client[LIVE_DB], args.out)
    elif args.cmd == "verify":
        verify(args.backup, client[args.db] if args.db else None)
        print("Backup files are complete" + (f", and {args.db} matches them exactly." if args.db else "."))
    elif args.cmd == "restore":
        restore(client, args.backup, args.target_db, args.collections, args.include_users, confirm=not args.yes)
    else:
        drop_test_db(client, args.db)


if __name__ == "__main__":
    main()
