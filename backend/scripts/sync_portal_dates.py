"""Make each customer's Subsidy Portal Application Date (SUBSIDY_APP_DATE) match
the portal's "Submitted On" date in the application list (My_Applications_List.xlsx).

Customers are matched by consumer-number digits (as in mark_portal_found.py).
Only SUBSIDY_APP_DATE changes; REGISTERED_DATE (derived from it) is recalculated
and customer_category follows the 1 April 2026 rule. CONSUMER_APP_DATE is left
alone. Every change is written to the activity log as old -> new.

    python scripts/sync_portal_dates.py --file My_Applications_List.xlsx --dry-run
    python scripts/sync_portal_dates.py --file My_Applications_List.xlsx

Takes a full db_backup first and asks for SYNC before writing.
"""
import argparse
import sys
from datetime import datetime, timezone
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(BACKEND_DIR / "scripts"))

from import_portal import _client, consumer_digits, portal_date, read_rows  # noqa: E402

ACTOR = "Portal date sync"
FIELDS = {"CONSUMER_NAME": 1, "CONSUMER_NO": 1, "SUBSIDY_APP_DATE": 1, "CONSUMER_APP_DATE": 1,
          "created_at": 1, "REGISTERED_DATE": 1, "customer_category": 1}


def plan(rows: list[dict], customers: list[dict]) -> list[dict]:
    """One {customer, old, new} per customer whose stored portal date differs
    from the file's. Consumer numbers listed more than once in the file are
    skipped (ambiguous), as are rows without a readable date."""
    by_no: dict[str, list[dict]] = {}
    for r in rows:
        if d := consumer_digits(r.get("consumer_no")):
            by_no.setdefault(d, []).append(r)
    changes = []
    for c in customers:
        rs = by_no.get(consumer_digits(c.get("CONSUMER_NO")) or "")
        if not rs or len(rs) != 1:
            continue
        new = portal_date(rs[0].get("submitted_on"))
        if new and new != c.get("SUBSIDY_APP_DATE"):
            changes.append({"customer": c, "old": c.get("SUBSIDY_APP_DATE"), "new": new})
    return changes


def apply(db, changes: list[dict]) -> int:
    from app.core.localtime import BUSINESS_TZ
    from app.models.customer import NEW_FROM, registered_date

    done = 0
    for ch in changes:
        c = ch["customer"]
        after = {**c, "SUBSIDY_APP_DATE": ch["new"]}
        now = datetime.now(timezone.utc)
        update = {"SUBSIDY_APP_DATE": ch["new"], "REGISTERED_DATE": registered_date(after),
                  "updated_at": now.isoformat()}
        if c.get("customer_category") == "old" and (update["REGISTERED_DATE"] or "") >= NEW_FROM:
            update["customer_category"] = "new"
        # Only if nobody changed the date since we read it.
        res = db.customers.update_one({"_id": c["_id"], "SUBSIDY_APP_DATE": ch["old"]}, {"$set": update})
        if not res.modified_count:
            print(f"  skipped (changed meanwhile): {c.get('CONSUMER_NO')}")
            continue
        done += 1
        changed = {k: {"from": c.get(k), "to": v} for k, v in update.items()
                   if k != "updated_at" and c.get(k) != v}
        db.activity_log.insert_one({
            "at": now, "day": now.astimezone(BUSINESS_TZ).date().isoformat(),
            "action": "customer_updated", "user_id": None, "user_name": ACTOR,
            "customer_id": str(c["_id"]), "customer_name": c.get("CONSUMER_NAME"),
            "detail": {"fields": sorted(changed), "changes": changed, "source": "portal list"},
        })
    return done


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--file", required=True, type=Path)
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    rows = read_rows(args.file)
    db = _client()["solar_docs"]
    changes = plan(rows, list(db.customers.find({}, FIELDS)))
    print(f"{len(rows)} portal rows; {len(changes)} customers' portal date to change:")
    for ch in sorted(changes, key=lambda x: x["new"]):
        print(f"  {ch['customer'].get('CONSUMER_NO')}  {ch['old'] or '(blank)'} -> {ch['new']}")
    if args.dry_run or not changes:
        print("\nNothing was written." if changes else "\nAll dates already match.")
        return

    import db_backup
    out = BACKEND_DIR / "backups" / f"db-{datetime.now():%Y%m%d-%H%M%S}-before-portal-dates"
    db_backup.backup(db, out, quiet=True)
    print(f"\nDatabase backed up to {out}")
    if input(f"Type SYNC to update {len(changes)} portal dates: ").strip() != "SYNC":
        raise SystemExit("Cancelled — nothing was written.")
    print(f"Done: {apply(db, changes)} customers updated.")


if __name__ == "__main__":
    main()
