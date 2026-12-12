"""Make every customer's subsidy portal application number (SUBSIDY_APP_NO) match
PM Surya Ghar's application list.

Customers are matched to the portal list by consumer number (its leading digits,
so a stored "119762079493-U2" matches "119762079493"). For each match:
  * blank in the app       -> filled with the portal's number
  * different in the app   -> replaced with the portal's number (typos, an older application)
  * the same               -> left alone
Nothing else on the customer is touched and no customer is created.

Skipped and listed in the report instead (fix by hand):
  * a consumer number that is on several customers, or on several portal rows with
    different application numbers
  * a portal number that would end up on two customers (SUBSIDY_APP_NO is unique)
  * a customer changed by someone else while the script ran
The report also lists name / mobile differences on matched customers, portal rows
with no customer, and customers still without a portal number.

Usage (from backend/):
    venv\\Scripts\\python scripts\\fill_portal_app_no.py --file My_Applications_List.xlsx --as <admin> --dry-run
    venv\\Scripts\\python scripts\\fill_portal_app_no.py --file My_Applications_List.xlsx --as <admin>

The real run takes a full database backup first (scripts/db_backup.py) and asks
for YES before writing. Every change is in the Activity log as a customer edit by
the --as admin. The report (.xlsx under backups/, gitignored) holds customer data.
"""
import argparse
import os
import re
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND_DIR))
sys.path.insert(0, str(BACKEND_DIR / "scripts"))

from import_portal import app_no_key, consumer_digits, name_key, phone_digits, read_rows  # noqa: E402

FIELD = "SUBSIDY_APP_NO"
LIVE_DB = "solar_docs"


def clean_app_no(value) -> str | None:
    """How the number is stored: trimmed, upper-case, no inner spaces."""
    text = re.sub(r"\s+", "", str(value or "")).upper()
    return text or None


def _names_agree(a, b) -> bool:
    ka, kb = name_key(a), name_key(b)
    return ka == kb or bool(set(ka.split()) & set(kb.split()))


def plan(rows: list[dict], customers: list[dict]) -> dict:
    """What to change, from the portal rows (read_rows) and the customers
    (each with _id, CONSUMER_NAME, CONSUMER_NO, CONSUMER_PHONE, SUBSIDY_APP_NO). Pure."""
    out = defaultdict(list)

    # The portal list, one target per consumer number.
    file_by_cno = defaultdict(list)
    for r in rows:
        cno = consumer_digits(r.get("consumer_no"))
        if not cno or not clean_app_no(r.get("app_no")):
            out["bad_rows"].append({"row": r, "why": "no consumer number" if not cno else "no application number"})
            continue
        file_by_cno[cno].append(r)
    targets = {}
    for cno, rs in file_by_cno.items():
        nos = {app_no_key(r["app_no"]) for r in rs}
        if len(nos) > 1:
            out["ambiguous_file"].append({"consumer_no": cno, "rows": rs,
                                          "why": "several portal rows with different application numbers"})
            continue
        targets[cno] = rs[0]

    cust_by_cno = defaultdict(list)
    for c in customers:
        cno = consumer_digits(c.get("CONSUMER_NO"))
        if cno:
            cust_by_cno[cno].append(c)

    changes = []  # {customer, row, old, new, kind}
    matched = set()
    for cno, r in targets.items():
        hits = cust_by_cno.get(cno, [])
        if not hits:
            out["not_in_app"].append({"row": r})
            continue
        if len(hits) > 1:
            out["many_customers"].append({"row": r, "customers": hits})
            matched.update(c["_id"] for c in hits)
            continue
        c = hits[0]
        matched.add(c["_id"])
        new = clean_app_no(r["app_no"])
        old = c.get(FIELD) or None
        if not _names_agree(c.get("CONSUMER_NAME"), r.get("name")):
            out["name_differs"].append({"row": r, "customer": c})
        if phone_digits(c.get("CONSUMER_PHONE")) != phone_digits(r.get("phone")):
            out["phone_differs"].append({"row": r, "customer": c})
        if old == new:
            out["same"].append({"row": r, "customer": c})
            continue
        kind = "filled" if not old else ("formatted" if app_no_key(old) == app_no_key(new) else "replaced")
        changes.append({"customer": c, "row": r, "old": old, "new": new, "kind": kind})

    # SUBSIDY_APP_NO is unique: drop changes that would put one number on two customers
    # (after every change is applied). Repeat until nothing more clashes.
    while True:
        changing = {ch["customer"]["_id"]: ch["new"] for ch in changes}
        final = defaultdict(list)
        for c in customers:
            no = changing.get(c["_id"], c.get(FIELD) or None)
            if no:
                final[app_no_key(no)].append(c)
        clash = [ch for ch in changes if len(final[app_no_key(ch["new"])]) > 1]
        if not clash:
            break
        for ch in clash:
            others = [o for o in final[app_no_key(ch["new"])] if o["_id"] != ch["customer"]["_id"]]
            out["clash"].append({**ch, "others": others})
        changes = [ch for ch in changes if ch not in clash]

    for ch in changes:
        out[ch["kind"]].append(ch)
    out["changes"] = changes
    changed_ids = {ch["customer"]["_id"] for ch in changes}
    out["still_blank"] = [c for c in customers
                          if not (c.get(FIELD) or c["_id"] in changed_ids)]
    out["unmatched_customers"] = [c for c in customers if c["_id"] not in matched]
    return dict(out)


def _india_day(now: datetime) -> str:
    try:
        from app.core.localtime import BUSINESS_TZ
        return now.astimezone(BUSINESS_TZ).date().isoformat()
    except Exception:  # pragma: no cover
        from datetime import timedelta
        return (now + timedelta(hours=5, minutes=30)).date().isoformat()


def apply(db, changes: list[dict], user: dict, source: str) -> dict:
    """Write the changes. Replacements are cleared first and then set, so two
    customers swapping numbers don't trip the unique index. Each write is guarded
    on the value read, so someone's edit in between is never overwritten."""
    done, skipped = [], []
    now = datetime.now(timezone.utc)
    stamp = now.isoformat()
    # 1. clear the numbers being replaced
    cleared = []
    for ch in changes:
        if ch["old"] is None:
            cleared.append(ch)
            continue
        res = db.customers.update_one({"_id": ch["customer"]["_id"], FIELD: ch["old"]}, {"$set": {FIELD: None}})
        if res.modified_count:
            cleared.append(ch)
        else:
            skipped.append({**ch, "why": "changed by someone else meanwhile"})
    # 2. set the portal numbers
    blank = {"$or": [{FIELD: None}, {FIELD: {"$exists": False}}]}
    for ch in cleared:
        try:
            res = db.customers.update_one({"_id": ch["customer"]["_id"], **blank},
                                          {"$set": {FIELD: ch["new"], "updated_at": stamp}})
        except Exception as e:  # e.g. the unique index: someone saved this number meanwhile
            res, err = None, str(e)
        if res is not None and res.modified_count:
            done.append(ch)
            continue
        if ch["old"] is not None:  # put the old number back
            db.customers.update_one({"_id": ch["customer"]["_id"], **blank}, {"$set": {FIELD: ch["old"]}})
        skipped.append({**ch, "why": "changed by someone else meanwhile" if res is not None else err})
    # 3. activity log, like a customer edit
    if done:
        day = _india_day(now)
        db.activity_log.insert_many([{
            "at": now, "day": day, "action": "customer_updated",
            "user_id": str(user["_id"]) if user.get("_id") is not None else None,
            "user_name": user.get("name") or user.get("username") or user.get("email"),
            "customer_id": str(ch["customer"]["_id"]),
            "customer_name": ch["customer"].get("CONSUMER_NAME"),
            "detail": {"fields": [FIELD], "changes": {FIELD: {"from": ch["old"], "to": ch["new"]}},
                       "source": source},
        } for ch in done])
    return {"done": done, "skipped": skipped}


def write_report(the_plan: dict, result: dict | None, path: Path) -> Path:
    import openpyxl
    from openpyxl.styles import Font, PatternFill

    wb = openpyxl.Workbook()
    wb.remove(wb.active)
    portal = ["Excel row", "Portal app no", "Consumer no (portal)", "Name (portal)", "Mobile (portal)", "Status (portal)"]
    app = ["Name (app)", "Consumer no (app)", "Mobile (app)", "App no (app)"]

    def prow(r):
        r = r or {}
        return [r.get("excel_row"), r.get("app_no"), r.get("consumer_no"), r.get("name"), r.get("phone"), r.get("status")]

    def crow(c):
        c = c or {}
        return [c.get("CONSUMER_NAME"), c.get("CONSUMER_NO"), c.get("CONSUMER_PHONE"), c.get(FIELD)]

    def sheet(title, header, data):
        ws = wb.create_sheet(title[:31])
        ws.append(header)
        for cell in ws[1]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="1A3A2A")
        for row in data:
            ws.append(["" if v is None else str(v) for v in row])
        for col in ws.columns:
            ws.column_dimensions[col[0].column_letter].width = 24
        ws.freeze_panes = "A2"

    written = (result or {}).get("done")
    ch_head = ["Change", "Old app no", "New app no"] + portal + ["Name (app)", "Consumer no (app)", "Mobile (app)"]
    changes = written if written is not None else the_plan.get("changes", [])
    sheet("Changed" if written is not None else "Will change", ch_head,
          [[ch["kind"], ch["old"], ch["new"], *prow(ch["row"]), *crow(ch["customer"])[:3]] for ch in changes])
    if result and result.get("skipped"):
        sheet("Not saved", ch_head + ["Why"],
              [[ch["kind"], ch["old"], ch["new"], *prow(ch["row"]), *crow(ch["customer"])[:3], ch["why"]]
               for ch in result["skipped"]])
    sheet("Number clash", ch_head + ["Number already on"],
          [[ch["kind"], ch["old"], ch["new"], *prow(ch["row"]), *crow(ch["customer"])[:3],
            ", ".join(f"{o.get('CONSUMER_NAME')} ({o.get('CONSUMER_NO')})" for o in ch["others"])]
           for ch in the_plan.get("clash", [])])
    sheet("Name differs", portal + app, [[*prow(e["row"]), *crow(e["customer"])] for e in the_plan.get("name_differs", [])])
    sheet("Mobile differs", portal + app, [[*prow(e["row"]), *crow(e["customer"])] for e in the_plan.get("phone_differs", [])])
    sheet("Portal - not in app", portal, [prow(e["row"]) for e in the_plan.get("not_in_app", [])])
    sheet("Still no app no", ["Id", "Name", "Consumer no", "Mobile", "Type", "On hold"],
          [[c["_id"], c.get("CONSUMER_NAME"), c.get("CONSUMER_NO"), c.get("CONSUMER_PHONE"),
            c.get("customer_category") or "new", "yes" if c.get("on_hold") else ""]
           for c in the_plan.get("still_blank", [])])
    sheet("Same customer no twice", portal + ["Customers"],
          [[*prow(e["row"]), ", ".join(f"{c.get('CONSUMER_NAME')} ({c.get(FIELD) or '-'})" for c in e["customers"])]
           for e in the_plan.get("many_customers", [])])
    sheet("Portal rows disagree", ["Consumer no", "Rows"],
          [[e["consumer_no"], "; ".join(f"row {r['excel_row']}: {r['app_no']}" for r in e["rows"])]
           for e in the_plan.get("ambiguous_file", [])])
    sheet("Portal rows unreadable", portal + ["Why"], [[*prow(e["row"]), e["why"]] for e in the_plan.get("bad_rows", [])])
    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(path)
    return path


def summary(the_plan: dict) -> list[str]:
    n = lambda k: len(the_plan.get(k, []))  # noqa: E731
    return [
        f"Already the same:            {n('same')}",
        f"To fill (blank in app):      {n('filled')}",
        f"To replace (different):      {n('replaced')}",
        f"To reformat (case/spaces):   {n('formatted')}",
        f"Skipped - number clash:      {n('clash')}",
        f"Skipped - same consumer no on several customers: {n('many_customers')}",
        f"Skipped - portal rows disagree: {n('ambiguous_file')}",
        f"Portal rows not in app:      {n('not_in_app')}",
        f"Name / mobile differs:       {n('name_differs')} / {n('phone_differs')}",
        f"Customers left without a portal app no: {n('still_blank')}",
    ]


def _client():
    os.chdir(BACKEND_DIR)  # so pydantic-settings finds backend/.env
    from pymongo import MongoClient
    from app.core.config import settings
    return MongoClient(settings.MONGODB_URI)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--file", type=Path, required=True, help="the portal's application list (.xlsx or MIS .csv)")
    ap.add_argument("--as", dest="username", required=True, help="admin username recorded in the Activity log")
    ap.add_argument("--dry-run", action="store_true", help="report only, change nothing")
    ap.add_argument("--yes", action="store_true", help="don't ask for YES")
    ap.add_argument("--report", type=Path)
    args = ap.parse_args()

    path = args.file.resolve()
    rows = read_rows(path)
    db = _client()[LIVE_DB]
    user = db.users.find_one({"username": args.username.lower()})
    if not user or "admin" not in (user.get("roles") or []):
        raise SystemExit(f"No admin user with username {args.username!r}")
    customers = list(db.customers.find({}, {"CONSUMER_NAME": 1, "CONSUMER_NO": 1, "CONSUMER_PHONE": 1, FIELD: 1,
                                            "customer_category": 1, "on_hold": 1}))
    the_plan = plan(rows, customers)
    print(f"Portal rows: {len(rows)} | customers: {len(customers)}")
    print("\n".join(summary(the_plan)))

    stamp = f"{datetime.now():%Y%m%d-%H%M%S}"
    report = args.report or BACKEND_DIR / "backups" / f"portal-app-no-{stamp}{'-dry-run' if args.dry_run else ''}.xlsx"
    if args.dry_run or not the_plan["changes"]:
        print(f"Report: {write_report(the_plan, None, report)}")
        print("Dry run: nothing changed." if args.dry_run else "Nothing to change.")
        return
    if not args.yes and input(f"Change {len(the_plan['changes'])} customers? Type YES: ").strip() != "YES":
        raise SystemExit("Cancelled.")

    import db_backup
    backup_dir = BACKEND_DIR / "backups" / f"db-{stamp}-before-portal-app-no"
    db_backup.backup(db, backup_dir, quiet=True)
    print(f"Database backed up to {backup_dir} (restore with scripts/db_backup.py restore --backup {backup_dir}).")

    result = apply(db, the_plan["changes"], user, source=path.name)
    print(f"Saved: {len(result['done'])} | not saved: {len(result['skipped'])}")
    print(f"Report: {write_report(the_plan, result, report)}")


if __name__ == "__main__":
    main()
