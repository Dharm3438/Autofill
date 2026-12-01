"""
Super admin: the account(s) that get the daily digest email (what was done in
the app each day). Only this script sets the flag; nothing in the app or API
can, so an admin can't make themselves one.

Run from the backend/ directory with the venv active (uses backend/.env):

    python scripts/super_admin.py list
    python scripts/super_admin.py grant <email-or-username>    # also makes them admin
    python scripts/super_admin.py revoke <email-or-username>

    # Look at a day's digest without sending it (writes an HTML file):
    python scripts/super_admin.py digest [--date YYYY-MM-DD]
    # Send it now to the super admins (once per day unless --force):
    python scripts/super_admin.py digest --send [--date YYYY-MM-DD] [--force]
"""
import argparse
import asyncio
import os
import sys
from datetime import date, datetime, timezone
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))


def _find_user(db, ident: str):
    ident = ident.strip().lower()
    return db.users.find_one({"email": ident} if "@" in ident else {"username": ident})


def cmd_list(db) -> int:
    rows = list(db.users.find({"is_super_admin": True}, {"name": 1, "email": 1, "is_active": 1}))
    if not rows:
        print("No super admin yet. Run: python scripts/super_admin.py grant <email-or-username>")
    for u in rows:
        print(f"{u.get('name')} <{u.get('email')}>" + ("  (disabled)" if u.get("is_active") is False else ""))
    return 0


def cmd_grant(db, ident: str, on: bool) -> int:
    user = _find_user(db, ident)
    if not user:
        print(f"No user found for {ident!r}")
        return 1
    now = datetime.now(timezone.utc).isoformat()
    if on:
        roles = sorted(set(user.get("roles") or []) | {"admin"})
        db.users.update_one({"_id": user["_id"]},
                            {"$set": {"is_super_admin": True, "roles": roles, "is_active": True, "updated_at": now}})
        print(f"{user.get('name')} <{user['email']}> is now a super admin (and admin). "
              "They will get the daily digest email.")
        if not user.get("email_verified"):
            print("Note: this email address isn't verified yet. Check it is correct on the Account page.")
    else:
        db.users.update_one({"_id": user["_id"]}, {"$unset": {"is_super_admin": ""}, "$set": {"updated_at": now}})
        print(f"{user.get('name')} <{user['email']}> is no longer a super admin (their roles are unchanged).")
    return 0


async def cmd_digest(day: date, send: bool, force: bool) -> int:
    from motor.motor_asyncio import AsyncIOMotorClient
    from app.core.config import settings
    from app.services.daily_digest import build_digest, render_digest, send_daily_digest

    db = AsyncIOMotorClient(settings.MONGODB_URI)["solar_docs"]
    if send:
        print(await send_daily_digest(db, day, force=force))
        return 0
    subject, html = render_digest(await build_digest(db, day))
    out = BACKEND_DIR / "backups" / f"digest_{day.isoformat()}.html"  # backups/ is gitignored
    out.parent.mkdir(exist_ok=True)
    out.write_text(html, encoding="utf-8")
    print(f"Subject: {subject}\nPreview written to {out}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("list")
    for name in ("grant", "revoke"):
        sub.add_parser(name).add_argument("identifier", help="the user's email or username")
    d = sub.add_parser("digest")
    d.add_argument("--date", type=date.fromisoformat, help="YYYY-MM-DD (default: today in India)")
    d.add_argument("--send", action="store_true", help="email it to the super admins")
    d.add_argument("--force", action="store_true", help="send even if this day was already sent")
    args = parser.parse_args()

    os.chdir(BACKEND_DIR)  # so pydantic-settings finds backend/.env
    from app.core.config import settings
    from app.core.localtime import local_today

    if args.cmd == "digest":
        return asyncio.run(cmd_digest(args.date or local_today(), args.send, args.force))

    from pymongo import MongoClient
    db = MongoClient(settings.MONGODB_URI)["solar_docs"]
    if args.cmd == "list":
        return cmd_list(db)
    return cmd_grant(db, args.identifier, on=args.cmd == "grant")


if __name__ == "__main__":
    sys.exit(main())
