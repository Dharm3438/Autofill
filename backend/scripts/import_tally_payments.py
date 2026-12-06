"""
Add customers' payments from Tally to the app (received_payments).

The plan (which Tally vouchers go to which customer, which app payment dates
change to Tally's) is a JSON file made from the Tally exports and checked by
hand first; it holds customer data, so it lives in backups/ (gitignored).
This script only applies it, safely. Run from backend/ with the venv active:

    # 1. Dry run: checks every customer against the plan, changes nothing.
    python scripts/import_tally_payments.py run --plan backups/tally_plan.json --as <admin username> --dry-run

    # 2. The real run: takes a full database backup first
    #    (backups/before-tally-<time>/, verified), then asks you to type IMPORT.
    python scripts/import_tally_payments.py run --plan backups/tally_plan.json --as <admin username>

    # Undo one run (removes the payments it added, puts changed dates back):
    python scripts/import_tally_payments.py undo --report backups/tally-import-<time>.json

Plan format: {"customers": [{"customer_id", "name", "group",
    "expect": [{amount, date, mode, receipt_no}],   # the app's payments when the plan was made
    "add":    [{amount, date, mode, tally_ref, tally: {voucher, no, ledger, against, narration}}],
    "redate": [{receipt_no, amount, from, to}]}]}   # app payments whose date becomes Tally's

Rules:
  • A customer is skipped (and listed) if their payments in the app are no longer
    exactly what the plan saw — someone saved payments since — so nothing typed
    in the app is ever lost or doubled. Make a new plan for those.
  • Added payments carry source "tally", the Tally voucher's GUID (`tally_ref`)
    and `tally` {voucher, no, ledger, against, narration, batch, imported_at}.
    They get no RA receipt number and may be negative (refunds, cheque bounces):
    see services/receipts.py. A payment whose tally_ref the customer already has
    is never added twice.
  • Each write only lands if the stored list is still the one read (no lost saves).
  • Each customer gets one activity record (`payments_imported`), which the daily
    digest's "payments entered" leaves out.
"""
import argparse
import json
import os
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(BACKEND_DIR / "scripts"))

from bson import ObjectId  # noqa: E402

from app.core.localtime import BUSINESS_TZ  # noqa: E402
from app.models.installation import PAYMENT_MODES, check_work_day  # noqa: E402
from app.services.activity import _plain, user_label  # noqa: E402

TALLY_BY = "Tally import"


class Skip(Exception):
    """This customer is left alone; the message says why."""


def _view(entries) -> list:
    """The parts of a payment the plan compares (what the payment form edits)."""
    return [(int(e.get("amount") or 0), e.get("date") or None, e.get("mode") or None, e.get("receipt_no") or None)
            for e in entries or []]


def check_plan(plan: dict) -> list:
    """Problems with the plan file itself (empty list = fine)."""
    problems = []
    seen = set()
    for i, item in enumerate(plan.get("customers") or [], start=1):
        who = f"customer {i} ({item.get('name') or item.get('customer_id')})"
        try:
            ObjectId(item.get("customer_id"))
        except Exception:
            problems.append(f"{who}: bad customer_id")
        if item.get("customer_id") in seen:
            problems.append(f"{who}: listed twice")
        seen.add(item.get("customer_id"))
        refs = [a.get("tally_ref") for a in item.get("add") or []]
        if len(refs) != len(set(refs)) or not all(refs):
            problems.append(f"{who}: every added payment needs its own tally_ref")
        for a in item.get("add") or []:
            if not isinstance(a.get("amount"), int) or a["amount"] == 0:
                problems.append(f"{who}: amount {a.get('amount')!r} is not a whole number of rupees")
            if a.get("mode") not in PAYMENT_MODES:
                problems.append(f"{who}: mode {a.get('mode')!r}")
        for r in item.get("redate") or []:
            if not r.get("to") or not r.get("from"):
                problems.append(f"{who}: a date change needs from and to")
    return problems


def apply_customer(current: list, item: dict, batch: str, now: str) -> tuple[list, list, list]:
    """The customer's new payment list, the entries added and the dates changed.
    Raises Skip when the plan no longer fits what is stored."""
    current = current or []
    if _view(current) != _view(item.get("expect")):
        raise Skip("payments in the app changed since the plan was made")
    entries = [dict(e) for e in current]

    redated = []
    used = set()
    for r in item.get("redate") or []:
        idx = next((i for i, e in enumerate(entries) if i not in used and (
            (r.get("receipt_no") and e.get("receipt_no") == r["receipt_no"]) or
            (not r.get("receipt_no") and not e.get("receipt_no")
             and int(e.get("amount") or 0) == r.get("amount") and e.get("date") == r["from"]))), None)
        if idx is None or entries[idx].get("date") != r["from"]:
            raise Skip(f"no app payment of ₹{r.get('amount')} dated {r.get('from')} to move to {r.get('to')}")
        try:
            check_work_day(r["to"], None, "The new payment date")
        except ValueError as e:
            raise Skip(str(e))
        used.add(idx)
        entries[idx]["date"] = r["to"]
        redated.append({"receipt_no": entries[idx].get("receipt_no"), "amount": int(entries[idx].get("amount") or 0),
                        "from": r["from"], "to": r["to"]})

    have = {e.get("tally_ref") for e in entries if e.get("tally_ref")}
    added = []
    for a in item.get("add") or []:
        if a["tally_ref"] in have:
            continue
        try:
            check_work_day(a.get("date"), None, "The Tally payment date")
        except ValueError as e:
            raise Skip(f"{e} (₹{a['amount']})")
        t = a.get("tally") or {}
        entry = {
            "amount": int(a["amount"]), "date": a["date"], "mode": a["mode"],
            "cheque_no": None, "cheque_bank": None,
            "receipt_no": None, "receipt_sent_at": None, "receipt_printed_at": None,
            "source": "tally", "tally_ref": a["tally_ref"],
            "tally": {"voucher": t.get("voucher"), "no": t.get("no"), "ledger": t.get("ledger"),
                      "against": t.get("against"), "narration": t.get("narration") or None,
                      "batch": batch, "imported_at": now},
        }
        entries.append(entry)
        added.append(entry)
        have.add(a["tally_ref"])
    if not added and not redated:
        raise Skip("nothing to change")
    return entries, added, redated


def _activity(db, action: str, user: dict, customer: dict, detail: dict) -> None:
    now = datetime.now(timezone.utc)
    db.activity_log.insert_one({
        "at": now, "day": now.astimezone(BUSINESS_TZ).date().isoformat(), "action": action,
        "user_id": str(user["_id"]), "user_name": user_label(user),
        "customer_id": str(customer["_id"]), "customer_name": customer.get("CONSUMER_NAME"),
        "detail": _plain(detail),
    })


def _summary_detail(batch: str, added: list, removed: list, redated: list) -> dict:
    text = lambda p: {k: p.get(k) for k in ("amount", "date", "mode")}  # noqa: E731
    return {"batch": batch, "added": [text(p) for p in added], "removed": [text(p) for p in removed],
            "added_count": len(added), "added_amount": sum(int(p["amount"]) for p in added),
            "removed_count": len(removed), "redated": redated}


def apply(db, plan: dict, user: dict, batch: str, dry_run: bool) -> list:
    """Apply (or, dry run, only check) every customer. One result per customer."""
    now = datetime.now(timezone.utc).isoformat()
    results = []
    for item in plan["customers"]:
        oid = ObjectId(item["customer_id"])
        res = {"customer_id": item["customer_id"], "name": item.get("name"), "group": item.get("group")}
        c = db.customers.find_one({"_id": oid}, {"CONSUMER_NAME": 1, "received_payments": 1})
        try:
            if not c:
                raise Skip("customer not found")
            stored = c.get("received_payments") or []
            entries, added, redated = apply_customer(stored, item, batch, now)
            res.update(added_refs=[e["tally_ref"] for e in added], added_count=len(added),
                       added_amount=sum(e["amount"] for e in added), redated=redated)
            if not dry_run:
                done = db.customers.update_one(
                    {"_id": oid, "received_payments": c.get("received_payments")},
                    {"$set": {"received_payments": entries,
                              "payments_saved": {"at": now, "by": str(user["_id"]), "by_name": TALLY_BY},
                              "updated_at": now}})
                if not done.matched_count:
                    raise Skip("payments were saved in the app while importing")
                _activity(db, "payments_imported", user, c, _summary_detail(batch, added, [], redated))
            res["status"] = "imported" if not dry_run else "would import"
        except Skip as e:
            res.update(status="skipped", reason=str(e))
        results.append(res)
    return results


def undo(db, report: dict, user: dict, dry_run: bool = False) -> list:
    """Take one run's payments back out and put its changed dates back. A payment
    edited since keeps its edit only if its tally_ref is gone; a date changed again
    since is left as it is."""
    batch = report["batch"]
    now = datetime.now(timezone.utc).isoformat()
    results = []
    for r in report["results"]:
        if r.get("status") != "imported":
            continue
        oid = ObjectId(r["customer_id"])
        c = db.customers.find_one({"_id": oid}, {"CONSUMER_NAME": 1, "received_payments": 1})
        out = {"customer_id": r["customer_id"], "name": r.get("name")}
        if not c:
            results.append({**out, "status": "skipped", "reason": "customer not found"})
            continue
        stored = c.get("received_payments") or []
        refs = set(r.get("added_refs") or [])
        removed = [e for e in stored if e.get("tally_ref") in refs and (e.get("tally") or {}).get("batch") == batch]
        entries = [dict(e) for e in stored if e not in removed]
        put_back = []
        for d in r.get("redated") or []:
            for e in entries:
                if d.get("receipt_no") and e.get("receipt_no") == d["receipt_no"] and e.get("date") == d["to"]:
                    e["date"] = d["from"]
                    put_back.append({**d, "from": d["to"], "to": d["from"]})
                    break
        if not removed and not put_back:
            results.append({**out, "status": "skipped", "reason": "nothing of this batch left"})
            continue
        if not dry_run:
            done = db.customers.update_one(
                {"_id": oid, "received_payments": c.get("received_payments")},
                {"$set": {"received_payments": entries,
                          "payments_saved": {"at": now, "by": str(user["_id"]), "by_name": TALLY_BY},
                          "updated_at": now}})
            if not done.matched_count:
                results.append({**out, "status": "skipped", "reason": "payments were saved meanwhile; run undo again"})
                continue
            _activity(db, "payments_import_undone", user, c, _summary_detail(batch, [], removed, put_back))
        results.append({**out, "status": "undone" if not dry_run else "would undo",
                        "removed": len(removed), "dates_put_back": len(put_back)})
    return results


# ── command line ──────────────────────────────────────────────────────────────

def _client():
    os.chdir(BACKEND_DIR)  # so pydantic-settings finds backend/.env
    from pymongo import MongoClient
    from app.core.config import settings
    return MongoClient(settings.MONGODB_URI)


def find_user(db, username: str) -> dict:
    user = db.users.find_one({"username": username.lower()})
    if not user or "admin" not in (user.get("roles") or []):
        raise SystemExit(f"No admin user with username {username!r}")
    return user


def _print_results(results: list) -> None:
    by = Counter(r["status"] for r in results)
    print(", ".join(f"{k}: {v}" for k, v in by.items()) or "no customers")
    ok = [r for r in results if r["status"] in ("imported", "would import")]
    if ok:
        print(f"  payments added: {sum(r['added_count'] for r in ok)} "
              f"(₹{sum(r['added_amount'] for r in ok):,}); dates changed: {sum(len(r['redated']) for r in ok)}")
    reasons = Counter(r.get("reason") for r in results if r["status"] == "skipped")
    for reason, n in reasons.most_common():
        print(f"  skipped ({n}): {reason}")


def run(db, plan_path: Path, username: str, dry_run: bool, batch: str, backup_name: str,
        confirm: bool = True) -> dict:
    user = find_user(db, username)
    plan = json.loads(plan_path.read_text(encoding="utf-8"))
    problems = check_plan(plan)
    if problems:
        raise SystemExit("The plan has problems, nothing was done:\n  " + "\n  ".join(problems[:30]))
    print(f"Plan: {len(plan['customers'])} customers.")
    report_path = BACKEND_DIR / "backups" / f"{batch}{'-dry-run' if dry_run else ''}.json"
    if dry_run:
        results = apply(db, plan, user, batch, dry_run=True)
        report_path.write_text(json.dumps({"batch": batch, "plan": str(plan_path), "dry_run": True,
                                           "results": results}, indent=1, ensure_ascii=False), encoding="utf-8")
        _print_results(results)
        print(f"Report: {report_path}\nDry run — nothing was written.")
        return {"results": results}

    import db_backup
    backup_dir = BACKEND_DIR / "backups" / f"{backup_name}-{datetime.now():%Y%m%d-%H%M%S}"
    # backup() re-reads every file it wrote; then the customers in the backup must
    # be exactly the live ones (a payment saved this very moment stops the run).
    db_backup.backup(db, backup_dir, quiet=True)
    db_backup.verify(backup_dir, db, collections=["customers"])
    print(f"Database backed up to {backup_dir} and checked.\n"
          f"Come back to this point with: python scripts/db_backup.py restore --backup {backup_dir}")
    if confirm and input(f"Type IMPORT to add the Tally payments for {len(plan['customers'])} customers: "
                         ).strip() != "IMPORT":
        raise SystemExit("Cancelled — nothing was written (the backup is kept).")
    results = apply(db, plan, user, batch, dry_run=False)
    # The report first: undo needs it, whatever happens to the printing.
    report_path.write_text(json.dumps({"batch": batch, "plan": str(plan_path), "backup": str(backup_dir),
                                       "results": results}, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"Report (needed for undo): {report_path}")
    _print_results(results)
    return {"results": results, "backup": backup_dir}


def main():
    if hasattr(sys.stdout, "reconfigure"):  # Windows consoles can't print ₹ otherwise
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="apply a plan (use --dry-run first)")
    r.add_argument("--plan", type=Path, required=True)
    r.add_argument("--as", dest="username", required=True, help="admin username recorded in the activity log")
    r.add_argument("--dry-run", action="store_true")
    r.add_argument("--batch", default=f"tally-import-{datetime.now():%Y%m%d-%H%M%S}")
    r.add_argument("--backup-name", default="before-tally", help="backup folder name (a time is added)")
    u = sub.add_parser("undo", help="undo one run")
    u.add_argument("--report", type=Path, required=True)
    u.add_argument("--as", dest="username", required=True)
    u.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    db = _client()["solar_docs"]
    if args.cmd == "run":
        run(db, args.plan, args.username, args.dry_run, args.batch, args.backup_name)
    else:
        report = json.loads(args.report.read_text(encoding="utf-8"))
        user = find_user(db, args.username)
        if not args.dry_run and input(f"Type UNDO to take batch {report['batch']} back out: ").strip() != "UNDO":
            raise SystemExit("Cancelled.")
        results = undo(db, report, user, dry_run=args.dry_run)
        print(", ".join(f"{k}: {v}" for k, v in Counter(x["status"] for x in results).items()) or "nothing to undo")


if __name__ == "__main__":
    main()
