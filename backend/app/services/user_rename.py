"""Rename a person everywhere.

A user's display name is COPIED into other records when they are written (the
activity log, who created a customer / quotation / invoice, who last saved, who
put a customer on hold, who assigned a worker). Changing `users.name` alone
would leave every one of those copies showing the old name, so every rename
goes through `rename_user`, which fixes them all in one place:

    users.name
    activity_log.user_name                    (user_id)       + detail.target / detail.record
    customers.created_by_name                 (created_by)
    customers.customer_saved.by_name          (.by)
    customers.payments_saved.by_name          (.by)
    customers.on_hold.by_name                 (.by)
    customers.today_assign.<job>.by_name      (.by)
    customers.invoice.created_by_name / updated_by_name  (.created_by / .updated_by)
    quotations.created_by_name                (created_by)
    worker_payments.created_by_name / updated_by_name  (created_by / updated_by)

Records are matched by the person's id, never by the old name, so another
person with the same name is never touched. Invoices written before they
carried an id are matched through the activity log (who saved that invoice);
any that cannot be tied to anyone are counted in `unresolved`, not changed.

Adding a new place that copies a user's name? Add it here AND to the list above;
`tests/test_user_rename.py` checks that nothing is left behind.

The function is safe to run again (it just sets the same value), so a request
that was mid-way when the rename ran can be repaired by running it once more.
"""
import re

from ..routers.today import JOB_WORKER_STEP

from ..models.user import normalize_name as clean_name


async def _set(coll, query: dict, field: str, name: str, dry: bool = False) -> int:
    """Set `field` on every record matching `query`; dry = only count them."""
    if dry:
        return await coll.count_documents({**query, field: {"$ne": name}})
    res = await coll.update_many(query, {"$set": {field: name}})
    return getattr(res, "modified_count", 0)


async def _rename_invoices(db, uid: str, oid, old_names: set, new_name: str, dry: bool) -> tuple[int, int]:
    """(updated, unresolved). Newer invoices carry created_by / updated_by ids;
    older ones only a name, so who saved them comes from the activity log."""
    changed = 0
    for who, field in (("created_by", "created_by_name"), ("updated_by", "updated_by_name")):
        changed += await _set(db.customers, {f"invoice.{who}": uid}, f"invoice.{field}", new_name, dry)

    # Older invoices: a name and no id.
    legacy = [d async for d in db.customers.find(
        {"invoice": {"$exists": True},
         "$or": [{"invoice.created_by": {"$exists": False}}, {"invoice.updated_by": {"$exists": False}}]},
        {"invoice.created_by": 1, "invoice.updated_by": 1,
         "invoice.created_by_name": 1, "invoice.updated_by_name": 1})]
    other_holders = set()
    if legacy and old_names:
        other_holders = {
            u["name"] async for u in db.users.find({"_id": {"$ne": oid}}, {"name": 1})
            if u.get("name") in old_names
        }
    unresolved = 0
    for c in legacy:
        inv = c.get("invoice") or {}
        saves = [a async for a in db.activity_log.find(
            {"customer_id": str(c["_id"]), "action": "invoice_saved"}, {"user_id": 1, "at": 1}
        ).sort("at", 1)]
        first = saves[0]["user_id"] if saves else None
        last = saves[-1]["user_id"] if saves else None
        for who, field, by_activity in (("created_by", "created_by_name", first),
                                        ("updated_by", "updated_by_name", last)):
            if inv.get(who) is not None or inv.get(field) not in old_names:
                continue
            if by_activity == uid:
                owner = True
            elif by_activity is None and not other_holders:
                owner = True       # nothing else could have this name
            else:
                owner = False
                if by_activity is None:
                    unresolved += 1
            if owner and dry:
                changed += 1
            elif owner:
                res = await db.customers.update_one(
                    {"_id": c["_id"]}, {"$set": {f"invoice.{field}": new_name, f"invoice.{who}": uid}})
                changed += getattr(res, "modified_count", 0)
    return changed, unresolved


async def rename_user(db, user_id, new_name: str, dry_run: bool = False) -> dict:
    """Set the user's name and update every copy of it. Returns how many records
    changed per place (the activity log shows these, the script prints them)."""
    new_name = clean_name(new_name)
    user = await db.users.find_one({"_id": user_id})
    if not user:
        raise LookupError("User not found")
    uid = str(user["_id"])
    old_names = {n for n in {user.get("name"), user.get("username"), user.get("email")} if n}

    # The account first: from here on every new record uses the new name.
    if not dry_run:
        await db.users.update_one({"_id": user["_id"]}, {"$set": {"name": new_name}})

    counts: dict[str, int] = {}
    counts["activity"] = await _set(db.activity_log, {"user_id": uid}, "user_name", new_name, dry_run)
    counts["activity_about_them"] = await _set(db.activity_log, {"detail.target_id": uid}, "detail.target", new_name, dry_run)
    counts["activity_deleted_customers"] = await _set(
        db.activity_log, {"detail.record.created_by": uid}, "detail.record.created_by_name", new_name, dry_run)

    c = db.customers
    counts["customers_created"] = await _set(c, {"created_by": uid}, "created_by_name", new_name, dry_run)
    counts["customers_last_saved"] = await _set(c, {"customer_saved.by": uid}, "customer_saved.by_name", new_name, dry_run)
    counts["payments_last_saved"] = await _set(c, {"payments_saved.by": uid}, "payments_saved.by_name", new_name, dry_run)
    counts["on_hold"] = await _set(c, {"on_hold.by": uid}, "on_hold.by_name", new_name, dry_run)
    counts["workers_assigned"] = sum([
        await _set(c, {f"today_assign.{job}.by": uid}, f"today_assign.{job}.by_name", new_name, dry_run)
        for job in JOB_WORKER_STEP
    ])
    counts["quotations"] = await _set(db.quotations, {"created_by": uid}, "created_by_name", new_name, dry_run)
    counts["worker_payments"] = sum([
        await _set(db.worker_payments, {who: uid}, f"{who}_name", new_name, dry_run) for who in ("created_by", "updated_by")])
    counts["invoices"], unresolved = await _rename_invoices(db, uid, user["_id"], old_names, new_name, dry_run)
    counts["invoices_unresolved"] = unresolved

    counts["total"] = sum(v for k, v in counts.items() if k != "invoices_unresolved")
    return counts
