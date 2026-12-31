"""
Mark every customer "In portal" or "Portal missing" from the portal's
application list (My_Applications_List.xlsx, or the MIS .csv export).

A customer is found when their consumer number is in the file. Only the leading
digits are compared, so "119762079493-U2" in the app matches 119762079493 on the
portal. Every customer gets `portal_found: true` or `false`. A customer added
later has no `portal_found` and counts as missing (models/customer.py
PORTAL_QUERIES) until this is run again with a newer file.

Run from backend/ with the venv active:

    # Dry run: prints the counts and both lists, changes nothing.
    python scripts/mark_portal_found.py --file "C:\\path\\My_Applications_List.xlsx" --dry-run

    # The real run: takes a full database backup first, then asks you to type MARK.
    python scripts/mark_portal_found.py --file "C:\\path\\My_Applications_List.xlsx"
"""
import argparse
import sys
from datetime import datetime, timezone
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(BACKEND_DIR / "scripts"))

from app.services.subsidy_check import pick_customer  # noqa: E402
from import_portal import _client, consumer_digits, read_rows  # noqa: E402


def match(rows: list[dict], customers: list[dict]) -> dict:
    """Split customers by whether their consumer number is in the portal rows.
    Also returns the portal rows that match no customer."""
    by_no = {}
    for c in customers:
        if d := consumer_digits(c.get("CONSUMER_NO")):
            by_no.setdefault(d, []).append(c)
    on_portal, portal_only = set(), []
    for r in rows:
        # The same number as Residential and Commercial: only the one the row is about.
        c = pick_customer(by_no.get(consumer_digits(r.get("consumer_no")), []), r.get("app_no"))
        if c is None:
            portal_only.append(r)
        else:
            on_portal.add(c["_id"])
    found = [c for c in customers if c["_id"] in on_portal]
    missing = [c for c in customers if c["_id"] not in on_portal]
    return {"found": found, "missing": missing, "portal_only": portal_only}


def apply(db, result: dict) -> dict:
    now = datetime.now(timezone.utc).isoformat()
    counts = {}
    for key, value in (("found", True), ("missing", False)):
        ids = [c["_id"] for c in result[key]]
        res = db.customers.update_many({"_id": {"$in": ids}},
                                       {"$set": {"portal_found": value, "portal_checked_at": now}})
        counts[key] = res.modified_count
    return counts


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--file", required=True, type=Path)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    rows = read_rows(args.file)
    db = _client()["solar_docs"]
    customers = list(db.customers.find({}, {"CONSUMER_NAME": 1, "CONSUMER_NO": 1, "REGISTERED_DATE": 1,
                                         "SUBSIDY_APP_NO": 1, "INSTALLATION_TYPE": 1}))
    result = match(rows, customers)

    print(f"{len(rows)} portal rows, {len(customers)} customers in the app.")
    print(f"In portal: {len(result['found'])}. Portal missing: {len(result['missing'])}. "
          f"On the portal but not in the app: {len(result['portal_only'])}.")
    print("\nPortal missing:")
    for c in sorted(result["missing"], key=lambda c: c.get("REGISTERED_DATE") or "", reverse=True):
        print(f"  {c.get('REGISTERED_DATE')}  {c.get('CONSUMER_NO')}  {c.get('CONSUMER_NAME')}")
    print("\nOn the portal, not in the app:")
    for r in result["portal_only"]:
        print(f"  {r.get('app_no')}  {r.get('consumer_no')}  {r.get('name')}  ({r.get('status')})")
    if args.dry_run:
        print("\nDry run — nothing was written.")
        return

    import db_backup
    out = BACKEND_DIR / "backups" / f"db-{datetime.now():%Y%m%d-%H%M%S}-before-portal-found"
    db_backup.backup(db, out, quiet=True)
    print(f"\nDatabase backed up to {out}")
    if input(f"Type MARK to mark {len(result['found'])} In portal and {len(result['missing'])} "
             f"Portal missing: ").strip() != "MARK":
        raise SystemExit("Cancelled — nothing was written.")
    counts = apply(db, result)
    print(f"Done: {counts['found']} set In portal, {counts['missing']} set Portal missing "
          f"(customers already marked the same way aren't counted).")


if __name__ == "__main__":
    main()
