"""
Customers shown as "Signed" whose documents may not really be signed.

Before the fix in services/signed_docs.py, a customer turned "Signed" the
moment the signing page was submitted, even when the signed documents then
failed to be made, or the signature / Aadhaar photos weren't there. This lists
every customer marked signed (or finalizing / incomplete) and checks R2 for
their signature and both Aadhaar photos, and can make their documents again.

Run from the backend/ directory with the venv active (uses backend/.env):

    python scripts/check_signed_docs.py list            # look only
    python scripts/check_signed_docs.py fix             # backup, then repair (asks for FIX)
    python scripts/check_signed_docs.py fix --id <customer id> [--id ...]

`fix` takes a full db_backup first, then for each customer makes the
documents again the way the app now does (services/signed_docs.make_documents):
  - signature + both Aadhaar photos in R2 -> documents made with them, "Signed",
    Documents Ready ticked (Done by = the worker set to do Documents ready);
  - any of them missing -> documents made without, "Signing incomplete" with
    the reason (send the signing link again);
  - missing customer details -> "Signing incomplete: Missing details: ...".
Customers already verified by the new code (`signed_docs_at`) are listed as OK
and left alone unless named with --id.
"""
import argparse
import asyncio
import os
import subprocess
import sys
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))

STATES = ("signed", "finalizing", "incomplete")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("list", "fix"))
    parser.add_argument("--id", action="append", default=[],
                        help="only this customer (repeatable; still only customers marked signed)")
    parser.add_argument("--no-backup", action="store_true", help="fix: skip the automatic db_backup first")
    args = parser.parse_args()

    os.chdir(BACKEND_DIR)  # so pydantic-settings finds backend/.env
    from bson import ObjectId
    from motor.motor_asyncio import AsyncIOMotorClient
    from app.core import database
    from app.core.config import settings
    from app.services import storage
    from app.services.doc_generation import CUSTOMER_IMAGE_FILES, SIGNING_IMAGES, validate_customer_for_generation
    from app.services.doc_status import claim_generation
    from app.services.signed_docs import IMAGE_NAMES, effective_signing_status, make_documents
    from app.services.work_steps import auto_tick

    db = AsyncIOMotorClient(settings.MONGODB_URI)["solar_docs"]
    database.db = db  # activity log + Workers list read it

    def images_on_file(cid: str) -> list[str]:
        prefix = storage.customer_prefix(cid)
        return [k for k in SIGNING_IMAGES if storage.object_exists(prefix + CUSTOMER_IMAGE_FILES[k])]

    async def run() -> int:
        query = {"signing_status": {"$in": list(STATES)}}
        if args.id:
            query["_id"] = {"$in": [ObjectId(i) for i in args.id]}
        customers = [c async for c in db.customers.find(query).sort("CONSUMER_NAME", 1)]
        if not customers:
            print("No customers marked signed.")
            return 0

        to_fix = []
        print(f"{'Customer':32} {'Id':24} {'Status':11} {'Docs':9} {'Images on file':38} Verdict")
        for c in customers:
            cid = str(c["_id"])
            have = await asyncio.to_thread(images_on_file, cid)
            absent = [k for k in SIGNING_IMAGES if k not in have]
            missing_fields = validate_customer_for_generation(c)
            if absent:
                verdict = "NOT SIGNED: no " + ", ".join(IMAGE_NAMES[k] for k in absent)
            elif missing_fields:
                verdict = "details missing: " + ", ".join(f["label"] for f in missing_fields["missing_fields"])
            elif c.get("signed_docs_at") and effective_signing_status(c) == "signed" and c.get("doc_status") == "complete":
                verdict = "OK (checked by the app)"
            else:
                verdict = "images there; documents not checked -> remake"
            if args.id or not verdict.startswith("OK"):
                to_fix.append(c)
            shown = "all 3" if not absent else ", ".join(IMAGE_NAMES[k] for k in have) or "none"
            print(f"{(c.get('CONSUMER_NAME') or '')[:32]:32} {cid:24} {effective_signing_status(c):11} "
                  f"{(c.get('doc_status') or 'none'):9} {shown[:38]:38} {verdict}")
        print(f"\n{len(customers)} customer(s) checked, {len(to_fix)} to repair.")

        if args.command == "list" or not to_fix:
            return 0
        if input(f"Make the documents again for {len(to_fix)} customer(s)? Type FIX: ").strip() != "FIX":
            print("Nothing changed.")
            return 1
        if not args.no_backup:
            print("Taking a backup first (scripts/db_backup.py backup)...")
            if subprocess.call([sys.executable, str(BACKEND_DIR / "scripts" / "db_backup.py"), "backup"]) != 0:
                print("Backup failed; nothing changed. Fix that, or pass --no-backup.")
                return 1
        for c in to_fix:
            # Re-read: make_documents decides from the current record.
            if not await claim_generation(db, c["_id"]):
                print(f"  {c.get('CONSUMER_NAME')}: documents are being made right now; skipped")
                continue
            c = await db.customers.find_one({"_id": c["_id"]})
            status = await make_documents(db, c)
            ticked = status == "signed" and await auto_tick(
                db, str(c["_id"]), "document_upload", source="signing", user={"name": "Automatic (customer signed)"})
            after = await db.customers.find_one({"_id": c["_id"]}, {"signing_problem": 1})
            print(f"  {c.get('CONSUMER_NAME')}: {status}"
                  + (" · Documents Ready ticked" if ticked else "")
                  + (f" · {after['signing_problem']}" if status == "incomplete" and after.get("signing_problem") else ""))
        return 0

    return asyncio.run(run())


if __name__ == "__main__":
    sys.exit(main())
