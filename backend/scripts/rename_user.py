"""
Change a person's display name everywhere (the Users page and Account page do the
same thing). The name is copied into the activity log, customers (created by, last
saved, on hold, worker assigned), quotations and invoices; this updates all of
them by the person's id, so someone else with the same name is never touched.

Run from the backend/ directory with the venv active (uses backend/.env):

    python scripts/rename_user.py <email-or-username> "New Name" --dry-run   # counts only
    python scripts/rename_user.py <email-or-username> "New Name"             # does it

Re-running with the same name is safe and re-checks every record (use it to
repair anything written while the first run was going). Takes a database backup
first unless --no-backup (the backup is skipped for --dry-run).
"""
import argparse
import asyncio
import os
import subprocess
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

LABELS = {
    "activity": "activity log entries (by them)",
    "activity_about_them": "activity log entries about them",
    "activity_deleted_customers": "saved copies of deleted customers",
    "customers_created": "customers they added",
    "customers_last_saved": "customers (last saved by)",
    "payments_last_saved": "customers (payments last saved by)",
    "on_hold": "customers put on hold by them",
    "workers_assigned": "worker assignments",
    "quotations": "quotations",
    "invoices": "invoice names",
}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("identifier", help="the user's email or username")
    parser.add_argument("name", help='the new display name, e.g. "Office"')
    parser.add_argument("--dry-run", action="store_true", help="only show how many records would change")
    parser.add_argument("--no-backup", action="store_true", help="skip the automatic db_backup first")
    args = parser.parse_args()

    os.chdir(BACKEND_DIR)  # so pydantic-settings finds backend/.env
    from motor.motor_asyncio import AsyncIOMotorClient
    from app.core.config import settings
    from app.models.user import normalize_name
    from app.services.user_rename import rename_user

    try:
        name = normalize_name(args.name)
    except ValueError as e:
        print(f"Name {e}")
        return 1

    db = AsyncIOMotorClient(settings.MONGODB_URI)["solar_docs"]
    ident = args.identifier.strip().lower()

    async def run() -> int:
        user = await db.users.find_one({"email": ident} if "@" in ident else {"username": ident})
        if not user:
            print(f"No user found for {args.identifier!r}")
            return 1
        print(f"{user.get('username')} <{user['email']}>: {user.get('name')!r} -> {name!r}")
        same = [u.get("username") async for u in db.users.find({"name": user.get("name"), "_id": {"$ne": user["_id"]}})]
        if same:
            print(f"Note: {', '.join(same)} also has the name {user.get('name')!r}; only this account is renamed.")
        if not args.dry_run and not args.no_backup:
            print("Taking a backup first (scripts/db_backup.py backup)...")
            if subprocess.call([sys.executable, str(BACKEND_DIR / "scripts" / "db_backup.py"), "backup"]) != 0:
                print("Backup failed; nothing changed. Fix that, or pass --no-backup.")
                return 1
        counts = await rename_user(db, user["_id"], name, dry_run=args.dry_run)
        print("Would update:" if args.dry_run else "Updated:")
        for key, label in LABELS.items():
            print(f"  {counts[key]:>6}  {label}")
        if counts["invoices_unresolved"]:
            print(f"  {counts['invoices_unresolved']} older invoice(s) carry this name but could not be tied to this "
                  "person (not changed); check them by hand.")
        if not args.dry_run:
            from app.services import activity
            await activity.record("user_access_changed", None, db=db, detail={
                "target_id": str(user["_id"]), "target": name,
                "changes": {"name": {"from": user.get("name"), "to": name}},
                "records_updated": counts["total"], "by": "script"})
        return 0

    return asyncio.run(run())


if __name__ == "__main__":
    raise SystemExit(main())
