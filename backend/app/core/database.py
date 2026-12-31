from motor.motor_asyncio import AsyncIOMotorClient
from .config import settings
from datetime import datetime, timezone

from ..models.customer import NEW_FROM, REGISTERED_DATE_PROJECTION, registered_date_fixes
from ..models.catalog import (
    DEFAULTS as CATALOG_DEFAULTS,
    RENAMED_VALUES,
    normalize_value as normalize_catalog_value,
    value_key,
)

client: AsyncIOMotorClient = None
db = None


async def connect_db():
    global client, db
    client = AsyncIOMotorClient(settings.MONGODB_URI)
    db = client["solar_docs"]
    # One read (the startup marker) on a normal wake-up; it also proves the
    # database answers, so no separate ping. A failure here stops the boot.
    await run_startup_jobs(db)
    print("Connected to MongoDB Atlas")


# ── Indexes ───────────────────────────────────────────────────────────────────
# Every index the app relies on: (collection, keys, options). An index lives in
# Atlas until it is dropped, so these are created only when this list (or
# anything else in the startup fingerprint) changes — not on every wake-up.
_PARTIAL_STR = lambda f: {"partialFilterExpression": {f: {"$type": "string"}}}  # noqa: E731
INDEXES = [
    # Signing page: every request looks the link up by token.
    ("signing_submissions", "token", {"unique": True}),
    ("customers", "created_at", {}),
    ("customers", "created_by", {}),                       # data_entry scope
    ("customers", "SUBSIDY_APP_DATE", {}),                 # portal date filter + sort
    ("customers", "ZONE", {}),                             # zone suggestions (distinct)
    ("customers", "portal_stage", {}),                     # Portal stage filter (Installations)
    ("customers", [("REGISTERED_DATE", -1), ("created_at", -1)], {}),  # default list sort
    # One person may be a customer twice, once Residential and once Commercial:
    # these are unique within a type (when filled in), even when saved at the same
    # moment. A blank type is its own key here; the save's own check
    # (routers/customers.py) is what counts it as Residential.
    *[("customers", [(f, 1), ("INSTALLATION_TYPE", 1)], {"unique": True, **_PARTIAL_STR(f)})
      for f in ("CONSUMER_NO", "CONSUMER_PHONE", "CONSUMER_AADHAR")],
    # Application numbers: never two customers, whatever the type.
    ("customers", "CONSUMER_APP_NO", {"unique": True, **_PARTIAL_STR("CONSUMER_APP_NO")}),
    ("customers", "SUBSIDY_APP_NO", {"unique": True, **_PARTIAL_STR("SUBSIDY_APP_NO")}),
    # Tax invoice numbers are typed by the admin: never two the same.
    ("customers", "invoice.invoice_no", {"unique": True, **_PARTIAL_STR("invoice.invoice_no")}),
    # Site work (routers/site.py): the link is looked up by its token; a panel
    # serial sent from site is on one customer only; the review page lists the
    # latest sends first.
    ("customers", "site.link.token", {"unique": True, **_PARTIAL_STR("site.link.token")}),
    ("customers", "site.links.token", {"unique": True, **_PARTIAL_STR("site.links.token")}),
    ("customers", "site_panel_serials", {"unique": True, **_PARTIAL_STR("site_panel_serials")}),
    ("customers", "site.last_sent_at", {"sparse": True}),
    # Site work list: customers with a site link still open.
    ("customers", "site.links.expires_at", {"sparse": True}),
    # Inverter photos: the customer's link is looked up by its token.
    ("customers", "inverter_photo.token", {"unique": True, **_PARTIAL_STR("inverter_photo.token")}),
    # One option per (list, lower-cased value) — blocks "Polycab"/"polycab".
    ("catalog_items", [("type", 1), ("key", 1)], {"unique": True}),
    # Dealer WhatsApp updates: one daily send per dealer per day (claimed before sending),
    # the page lists the latest sends.
    ("dealer_update_sends", "daily_key", {"unique": True, **_PARTIAL_STR("daily_key")}),
    ("dealer_update_sends", [("day", -1), ("at", -1)], {}),
    # Worker payments: one entry per form (a repeated send), a worker's entries.
    ("worker_payments", "client_key", {"unique": True, **_PARTIAL_STR("client_key")}),
    ("worker_payments", [("worker_id", 1), ("date", -1)], {}),
    ("quotations", "created_at", {}),                      # admin: everyone's, newest first
    ("quotations", [("created_by", 1), ("created_at", -1)], {}),  # your own, newest first
    # Activity log, kept for good (no expiry): the Activity page and the digest
    # read one day, newest first.
    ("activity_log", [("day", 1), ("at", -1)], {}),
    # Auth (emails are lower-cased by the data jobs first).
    ("users", "email", {"unique": True}),
    ("users", "username", {"unique": True, **_PARTIAL_STR("username")}),  # older accounts may have none
    ("auth_codes", [("purpose", 1), ("subject", 1)], {"unique": True}),
    ("auth_codes", "expires_at", {"expireAfterSeconds": 0}),
    ("auth_attempts", [("key", 1), ("created_at", 1)], {}),
    ("auth_attempts", "expires_at", {"expireAfterSeconds": 0}),
]
# Indexes nothing reads any more (they only slow writes): dropped if present.
DROPPED_INDEXES = [
    ("signing_submissions", "customer_id_1"),
    ("activity_log", "day_1"),                 # replaced by (day, at)
    ("activity_log", "customer_id_1_at_-1"),
    ("activity_log", "user_id_1_at_-1"),
    # Unique across all customers; now unique per Residential / Commercial.
    ("customers", "CONSUMER_NO_1"),
    ("customers", "CONSUMER_PHONE_1"),
    ("customers", "CONSUMER_AADHAR_1"),
]
# Collections of removed features: dropped only while empty.
DROPPED_COLLECTIONS = ["inventory", "plan_items", "idempotency"]


async def ensure_indexes(database) -> list[str]:
    """Create every index in INDEXES; drop the retired ones. Returns the
    indexes that could not be created (e.g. duplicates block a unique one) or
    dropped (an old unique one left behind would keep refusing saves)."""
    failed = []
    for coll, keys, opts in INDEXES:
        try:
            await database[coll].create_index(keys, **opts)
        except Exception as e:
            failed.append(f"{coll}.{keys}")
            print(f"Index {coll}.{keys} not created (duplicate values exist?): {e}")
    return failed + await _drop_retired(database)


async def _drop_retired(database) -> list[str]:
    """Returns the retired indexes that could not be dropped."""
    failed = []
    for coll, name in DROPPED_INDEXES:
        try:
            async for ix in database[coll].list_indexes():
                if ix["name"] == name:
                    await database[coll].drop_index(name)
                    print(f"{coll}: dropped unused index {name}")
        except Exception as e:
            failed.append(f"{coll}.{name}")
            print(f"Retired index {coll}.{name} not dropped: {e}")
    try:
        # An early version expired activity records (TTL on `at`); the log is
        # now kept for good.
        async for ix in database.activity_log.list_indexes():
            if "expireAfterSeconds" in ix:
                await database.activity_log.drop_index(ix["name"])
                print(f"activity_log: dropped expiry index {ix['name']} (log is kept for good)")
        for coll in DROPPED_COLLECTIONS:
            if await database[coll].count_documents({}, limit=1) == 0:
                await database.drop_collection(coll)
    except Exception as e:
        print(f"Retired index / collection cleanup warning: {e}")
    return failed


# ── One-off data jobs + indexes, behind one marker ────────────────────────────
# Render's free plan sleeps when idle, so startup runs on many first requests of
# the day. The data jobs read whole collections and index creation is ~20
# round trips, so both run only when the fingerprint changes; a normal wake-up
# is one read of `app_meta`. The fingerprint changes by itself when the index
# list, the code's renames / default lists / workers change; bump
# STARTUP_JOBS_VERSION for any other change to a job. Scripts that write outside
# the API (db_backup.py restore, customer_data.py import) call
# forget_startup_jobs so the next boot repairs their data and indexes.
STARTUP_JOBS_VERSION = 6   # 3: inverter assignments folded into Wiring & inverter; 4: portal_stage filled; 5: blank zones filled; 6: site_location filled
STARTUP_JOBS_ID = "startup_jobs"


def startup_jobs_fingerprint() -> str:
    import hashlib
    data = repr((STARTUP_JOBS_VERSION, NEW_FROM, sorted(RENAMED_VALUES.items()),
                 sorted(CATALOG_DEFAULTS.items()), INDEXES, DROPPED_INDEXES, DROPPED_COLLECTIONS))
    return hashlib.sha256(data.encode()).hexdigest()[:16]


def forget_startup_jobs(sync_db) -> None:
    """For scripts (pymongo, not motor): make the next server start run the
    data jobs and index creation again, after writing outside the API."""
    try:
        sync_db.app_meta.delete_one({"_id": STARTUP_JOBS_ID})
    except Exception as e:
        print(f"Could not reset startup jobs (the next deploy runs them anyway): {e}")


async def merge_inverter_assignments(database) -> int:
    """Wiring & inverter became one Today job ("wiring"): an older separate
    inverter assignment (`today_assign.inverter`) becomes the Wiring &
    inverter one when that has nobody, and is removed. Where both had a
    worker, the wiring one is kept. Returns how many customers changed."""
    changed = 0
    try:
        async for c in database.customers.find({"today_assign.inverter": {"$exists": True}}, {"today_assign": 1}):
            ta = c.get("today_assign") or {}
            inv = ta.get("inverter")
            update = {"$unset": {"today_assign.inverter": ""}}
            if isinstance(inv, dict) and inv.get("name") and not (ta.get("wiring") or {}).get("name"):
                update["$set"] = {"today_assign.wiring": inv}
            res = await database.customers.update_one(
                {"_id": c["_id"], "today_assign.inverter": inv}, update)
            changed += res.modified_count
        if changed:
            print(f"Inverter assignments merged into Wiring & inverter: {changed}")
    except Exception as e:
        print(f"Inverter assignment merge warning: {e}")
    return changed


async def fill_portal_stage(database) -> int:
    """Give every customer without a `portal_stage` one from what is stored
    (models/portal_stage.py): the stored portal status when the customer is on
    the portal list (`portal_found`), else not on portal. The Portal page's MIS
    upload keeps it up to date from then on. Returns how many changed."""
    from ..models.portal_stage import NOT_ON_PORTAL, stage_of
    changed = 0
    try:
        async for c in database.customers.find({"portal_stage": {"$exists": False}},
                                               {"portal": 1, "portal_found": 1}):
            stage = stage_of(c.get("portal")) if c.get("portal_found") is True else NOT_ON_PORTAL
            res = await database.customers.update_one({"_id": c["_id"], "portal_stage": {"$exists": False}},
                                                      {"$set": {"portal_stage": stage}})
            changed += res.modified_count
        if changed:
            print(f"Portal stage set on {changed} customer(s)")
    except Exception as e:
        print(f"Portal stage fill warning: {e}")
    return changed


async def fill_site_locations(database) -> int:
    """site_location from the photos already sent (services/site_location.py)."""
    from ..services.site_location import fill_locations
    try:
        changed = await fill_locations(database)
        if changed:
            print(f"Site location stored on {changed} customer(s)")
        return changed
    except Exception as e:
        print(f"Site location fill warning: {e}")
        return 0


async def fill_blank_zones(database) -> int:
    """Blank zones from the portal's subdivision (services/zones.py)."""
    from ..services.zones import fill_zones
    try:
        changed = await fill_zones(database)
        if changed:
            print(f"Zone filled on {changed} customer(s)")
        return changed
    except Exception as e:
        print(f"Zone fill warning: {e}")
        return 0


async def run_startup_jobs(database, force: bool = False) -> bool:
    """Run the data jobs and create the indexes if their fingerprint isn't the
    one stored in `app_meta`. Returns True when they ran. The marker is saved
    only if every index was created, so a blocked unique index is retried on
    the next start (and keeps showing in the log) instead of being forgotten."""
    fingerprint = startup_jobs_fingerprint()
    done = await database.app_meta.find_one({"_id": STARTUP_JOBS_ID})
    if not force and done and done.get("fingerprint") == fingerprint:
        print("Startup jobs and indexes already done for this version (skipped)")
        return False
    await _migrate_user_roles(database)
    try:
        await _migrate_user_emails(database)  # before the unique users.email index
    except Exception as e:
        print(f"User email migration warning: {e}")
    await rename_catalog_values(database)
    await seed_catalog(database)
    await sync_registered_dates(database)
    await sync_new_from_date(database)
    await merge_inverter_assignments(database)
    await fill_portal_stage(database)
    await fill_blank_zones(database)
    await fill_site_locations(database)
    failed = await ensure_indexes(database)
    if failed:
        print(f"Startup jobs done, but {len(failed)} index(es) not created / dropped; will retry on the next start")
        return True
    try:
        await database.app_meta.update_one(
            {"_id": STARTUP_JOBS_ID},
            {"$set": {"fingerprint": fingerprint, "at": datetime.now(timezone.utc).isoformat()}},
            upsert=True,
        )
    except Exception as e:
        print(f"Startup jobs mark warning: {e}")
    print("Startup jobs and indexes done")
    return True


async def sync_registered_dates(database) -> int:
    """Idempotent: set REGISTERED_DATE (models/customer.registered_date) on every
    customer where it is missing or stale — after this field was added, and
    after writes that bypass the API (portal import, data restore). The API
    keeps it right on every save. Returns how many customers changed."""
    try:
        cursor = database.customers.find({}, dict(REGISTERED_DATE_PROJECTION))
        fixes = registered_date_fixes([c async for c in cursor])
        for _id, value in fixes:
            await database.customers.update_one({"_id": _id}, {"$set": {"REGISTERED_DATE": value}})
        if fixes:
            print(f"Registered date set on {len(fixes)} customer(s)")
        return len(fixes)
    except Exception as e:
        print(f"Registered date sync warning: {e}")
        return 0


async def sync_new_from_date(database) -> int:
    """Idempotent: every customer registered on or after NEW_FROM (1 April 2026)
    is "new" (models/customer.py). Turns "old" ones back to new — the imported
    customers, those once moved to old by finishing their work, and any whose
    portal date was later typed in. Runs after sync_registered_dates."""
    try:
        res = await database.customers.update_many(
            {"customer_category": "old", "REGISTERED_DATE": {"$gte": NEW_FROM}},
            {"$set": {"customer_category": "new"}},
        )
        if res.modified_count:
            print(f"Customer type set to New on {res.modified_count} customer(s) registered from {NEW_FROM}")
        return res.modified_count
    except Exception as e:
        print(f"New-from-date sync warning: {e}")
        return 0


async def seed_catalog(database):
    """
    Idempotent: fill each option list the first time it's empty, with its
    defaults (models/catalog.py). Once a list has any item — even a
    deactivated one — it's left alone, so admin changes are never overwritten.
    """
    try:
        now = datetime.now(timezone.utc).isoformat()
        for type_, defaults in CATALOG_DEFAULTS.items():
            if await database.catalog_items.count_documents({"type": type_}):
                continue
            # value | (value, warranty) | (value, {"parent": ...})
            entries = []
            for d in defaults:
                raw, extra = (d, None) if isinstance(d, str) else d
                entries.append((raw, extra if isinstance(extra, dict) else {"warranty": extra}))
            seen = set()
            n = 0
            for raw, extra in entries:
                try:
                    value = normalize_catalog_value(type_, raw)
                except ValueError:
                    continue
                if value_key(value) in seen:
                    continue
                seen.add(value_key(value))
                doc = {
                    "type": type_, "value": value, "key": value_key(value),
                    "active": True, "created_by": None,
                    "created_at": now, "updated_at": now,
                }
                doc.update({k: v for k, v in extra.items() if v})
                await database.catalog_items.insert_one(doc)
                n += 1
            if n:
                print(f"Seeded {n} {type_} catalog items")
    except Exception as e:
        print(f"Catalog seed warning: {e}")


# Customer fields that hold an open list's text (as in services/catalog_rules).
_LIST_FIELDS = {"district": "INSTALLATION_DISTRICT", "city": "INSTALLATION_CITY", "bank": "BANK_LOAN"}


async def rename_catalog_values(database, renames=RENAMED_VALUES):
    """
    Idempotent: move old spellings (models/catalog.RENAMED_VALUES) to the
    standard one — the list item itself (dropped if the standard spelling is
    already in the list), the cities filed under a renamed district, and every
    customer that uses the old text. Customers store the text, so all three
    change together.
    """
    try:
        now = datetime.now(timezone.utc).isoformat()
        for type_, pairs in renames.items():
            for old, new in pairs.items():
                item = await database.catalog_items.find_one({"type": type_, "key": value_key(old)})
                if item:
                    if await database.catalog_items.find_one({"type": type_, "key": value_key(new)}):
                        await database.catalog_items.delete_one({"_id": item["_id"]})
                    else:
                        await database.catalog_items.update_one(
                            {"_id": item["_id"]},
                            {"$set": {"value": new, "key": value_key(new), "updated_at": now}},
                        )
                    print(f"Renamed {type_} {old!r} to {new!r}")
                if type_ == "district":
                    async for c in database.catalog_items.find({"type": "city", "parent": old}, {"_id": 1}):
                        await database.catalog_items.update_one(
                            {"_id": c["_id"]}, {"$set": {"parent": new, "updated_at": now}})
                field = _LIST_FIELDS.get(type_)
                if field:
                    n = 0
                    async for cust in database.customers.find({field: old}, {"_id": 1}):
                        await database.customers.update_one({"_id": cust["_id"]}, {"$set": {field: new}})
                        n += 1
                    if n:
                        print(f"Renamed {field} {old!r} to {new!r} on {n} customer(s)")
    except Exception as e:
        print(f"Catalog rename warning: {e}")


async def _migrate_user_roles(database):
    """
    One-time, idempotent move from the old single `role` string to the
    `roles` list. Before RBAC every account was created with role "admin", so
    legacy users without a `roles` field keep admin access (otherwise the
    existing admins would be locked out on deploy). New signups get roles=[].
    """
    try:
        async for u in database.users.find({"roles": {"$exists": False}}, {"role": 1}):
            legacy = u.get("role") or "admin"
            roles = [legacy] if legacy in ("admin", "data_entry", "installation", "documents") else []
            await database.users.update_one(
                {"_id": u["_id"]},
                {"$set": {"roles": roles}, "$unset": {"role": ""}},
            )
            print(f"Migrated user {u['_id']} to roles={roles}")
    except Exception as e:
        print(f"User role migration warning: {e}")


async def _migrate_user_emails(database) -> list[str]:
    """
    Lower-case stored emails so login is case-insensitive. An address whose
    lower-cased form already belongs to another account is left alone and
    reported: an admin must merge or fix those two accounts by hand.
    Returns the list of conflicting emails.
    """
    conflicts = []
    async for u in database.users.find({}, {"email": 1}):
        email = u.get("email") or ""
        lower = email.strip().lower()
        if email == lower:
            continue
        if await database.users.find_one({"email": lower, "_id": {"$ne": u["_id"]}}):
            conflicts.append(email)
            continue
        await database.users.update_one({"_id": u["_id"]}, {"$set": {"email": lower}})
        print(f"Lower-cased email for user {u['_id']}")
    for email in conflicts:
        print(f"WARNING: {email!r} differs only in letter case from another account; "
              "this user can't sign in by email until one of the two is changed (Users page).")
    return conflicts


async def close_db():
    global client
    if client:
        client.close()


def get_db():
    return db
