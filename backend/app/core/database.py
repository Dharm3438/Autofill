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
    # Ping to verify connection
    await client.admin.command("ping")
    print("Connected to MongoDB Atlas")
    await _ensure_indexes()


async def _ensure_indexes():
    """
    Create the indexes the app relies on at scale. Idempotent — Mongo no-ops if
    an index already exists, so this is safe to run on every startup.

      • signing_submissions.token       — looked up on every signing request
                                           (verify / send-otp / verify-otp /
                                           submit / download); unique because
                                           tokens are unique by construction.
      • signing_submissions.customer_id — used to find a customer's submission.
      • customers.created_at            — default sort for the admin list.
      • customers.CONSUMER_NO           — unique: no two customers share a
                                           consumer number, even when saved at
                                           the same moment.

    Index creation is best-effort: a failure here (e.g. a pre-existing duplicate
    blocking the unique index) must not stop the API from booting.
    """
    try:
        await db.signing_submissions.create_index("token", unique=True)
        await db.signing_submissions.create_index("customer_id")
        await db.customers.create_index("created_at")
        await db.customers.create_index("created_by")
        await db.customers.create_index("SUBSIDY_APP_DATE")  # portal date filter + sort
        await db.customers.create_index([("REGISTERED_DATE", -1), ("created_at", -1)])  # default list sort
        # One base-stock document per equipment combination.
        await db.inventory.create_index(
            [("category", 1), ("company", 1), ("spec", 1)], unique=True
        )
        # One option per (list, lower-cased value) — blocks "Polycab"/"polycab".
        await db.catalog_items.create_index([("type", 1), ("key", 1)], unique=True)
        await db.quotations.create_index("created_at")  # Quotations page: newest first (admin, all)
        await db.quotations.create_index([("created_by", 1), ("created_at", -1)])  # your own, newest first
        # Activity log (services/activity.py): kept for good (no expiry). The
        # digest reads one day at a time; a person's / customer's history is
        # read newest first.
        await db.activity_log.create_index("day")
        await db.activity_log.create_index([("customer_id", 1), ("at", -1)])
        await db.activity_log.create_index([("user_id", 1), ("at", -1)])
        await _drop_activity_expiry()
        print("MongoDB indexes ensured")
    except Exception as e:
        print(f"Index creation warning: {e}")
    # Separate so existing duplicates (old data) only skip that one index.
    # The others are unique only when filled in (imported customers may not
    # have them yet).
    for field, kwargs in (
        ("CONSUMER_NO", {}),
        ("CONSUMER_PHONE", {"partialFilterExpression": {"CONSUMER_PHONE": {"$type": "string"}}}),
        ("CONSUMER_AADHAR", {"partialFilterExpression": {"CONSUMER_AADHAR": {"$type": "string"}}}),
        ("CONSUMER_APP_NO", {"partialFilterExpression": {"CONSUMER_APP_NO": {"$type": "string"}}}),
        ("SUBSIDY_APP_NO", {"partialFilterExpression": {"SUBSIDY_APP_NO": {"$type": "string"}}}),
    ):
        try:
            await db.customers.create_index(field, unique=True, **kwargs)
        except Exception as e:
            print(f"Unique {field} index not created (duplicate values exist?): {e}")
    await run_startup_jobs(db)  # first: lower-cases emails before the unique index
    await _setup_auth_indexes()


# ── One-off data jobs ─────────────────────────────────────────────────────────
# Render's free plan sleeps when idle, so startup runs on many first requests of
# the day. Index creation (above) is a cheap no-op once done and stays on every
# boot; the data jobs below read whole collections, so they run only when the
# fingerprint changes. It changes by itself when the code's renames / default
# lists / workers change; bump STARTUP_JOBS_VERSION for any other change to a
# job. Scripts that write outside the API (db_backup.py restore, customer_data.py
# import) call forget_startup_jobs so the next boot repairs their data.
STARTUP_JOBS_VERSION = 1
STARTUP_JOBS_ID = "startup_jobs"


def startup_jobs_fingerprint() -> str:
    import hashlib
    from ..models.installation import DEFAULT_SITE_WORKERS, OFFICE_WORKERS
    data = repr((STARTUP_JOBS_VERSION, NEW_FROM, sorted(RENAMED_VALUES.items()),
                 sorted(CATALOG_DEFAULTS.items()), sorted(DEFAULT_SITE_WORKERS),
                 sorted(OFFICE_WORKERS.items())))
    return hashlib.sha256(data.encode()).hexdigest()[:16]


def forget_startup_jobs(sync_db) -> None:
    """For scripts (pymongo, not motor): make the next server start run the
    data jobs again, after writing customers / lists outside the API."""
    try:
        sync_db.app_meta.delete_one({"_id": STARTUP_JOBS_ID})
    except Exception as e:
        print(f"Could not reset startup jobs (the next deploy runs them anyway): {e}")


async def run_startup_jobs(database, force: bool = False) -> bool:
    """Run the data jobs if their fingerprint isn't the one stored in
    `app_meta`. Returns True when they ran."""
    fingerprint = startup_jobs_fingerprint()
    try:
        done = await database.app_meta.find_one({"_id": STARTUP_JOBS_ID})
    except Exception as e:
        print(f"Startup jobs check warning: {e}")
        done = None
    if not force and done and done.get("fingerprint") == fingerprint:
        print("Startup data jobs already done for this version (skipped)")
        return False
    await _migrate_user_roles(database)
    try:
        await _migrate_user_emails(database)
    except Exception as e:
        print(f"User email migration warning: {e}")
    await rename_catalog_values(database)
    await seed_catalog(database)
    await seed_workers(database)
    await sync_registered_dates(database)
    await sync_new_from_date(database)
    try:
        await database.app_meta.update_one(
            {"_id": STARTUP_JOBS_ID},
            {"$set": {"fingerprint": fingerprint, "at": datetime.now(timezone.utc).isoformat()}},
            upsert=True,
        )
    except Exception as e:
        print(f"Startup jobs mark warning: {e}")
    print("Startup data jobs done")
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


async def seed_workers(database):
    """Make sure the starting workers (DEFAULT_SITE_WORKERS + the office list)
    are in the Workers list, so the admin only adds their mobiles on the
    Dropdown Lists screen. Existing items (phones, hidden ones) are never
    touched, so a worker the admin hid stays hidden."""
    from ..models.installation import DEFAULT_SITE_WORKERS, OFFICE_WORKERS
    try:
        now = datetime.now(timezone.utc).isoformat()
        names = {*DEFAULT_SITE_WORKERS, *(n for names in OFFICE_WORKERS.values() for n in names)}
        n = 0
        for name in sorted(names):
            value = normalize_catalog_value("worker", name)
            if await database.catalog_items.find_one({"type": "worker", "key": value_key(value)}):
                continue
            await database.catalog_items.insert_one({
                "type": "worker", "value": value, "key": value_key(value), "active": True,
                "created_by": None, "created_at": now, "updated_at": now,
            })
            n += 1
        if n:
            print(f"Added {n} workers to the Workers list")
    except Exception as e:
        print(f"Worker seed warning: {e}")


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


async def _drop_activity_expiry():
    """An early version expired activity records after 180 days (a TTL index
    on `at`). The log is now kept for good: drop that index if it exists."""
    async for ix in db.activity_log.list_indexes():
        if "expireAfterSeconds" in ix:
            await db.activity_log.drop_index(ix["name"])
            print(f"activity_log: dropped expiry index {ix['name']} (log is kept for good)")


async def _setup_auth_indexes():
    """The unique / expiry indexes the auth flows rely on (emails are
    lower-cased first, in run_startup_jobs)."""
    for args, kwargs, label in [
        (("email",), {"unique": True}, "unique users.email"),
        # Only real usernames are unique; older accounts may not have one yet.
        (("username",), {"unique": True, "partialFilterExpression": {"username": {"$type": "string"}}},
         "unique users.username"),
        (([("purpose", 1), ("subject", 1)],), {"unique": True}, "auth_codes key"),
        (("expires_at",), {"expireAfterSeconds": 0}, "auth_codes expiry"),
    ]:
        coll = db.users if label.startswith("unique users") else db.auth_codes
        try:
            await coll.create_index(*args, **kwargs)
        except Exception as e:
            print(f"Index {label} not created: {e}")
    try:
        await db.auth_attempts.create_index([("key", 1), ("created_at", 1)])
        await db.auth_attempts.create_index("expires_at", expireAfterSeconds=0)
    except Exception as e:
        print(f"auth_attempts index warning: {e}")


async def close_db():
    global client
    if client:
        client.close()


def get_db():
    return db
