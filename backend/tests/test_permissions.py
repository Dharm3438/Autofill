"""
RBAC tests. Run from backend/:

    venv\\Scripts\\python -m unittest discover -s tests -v

No real database is needed: a tiny in-memory stand-in for the Motor collections
is swapped in, and route functions are called directly with a user dict.
"""
import asyncio
import os
import re
import sys
import unittest
import zlib

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

from bson import ObjectId  # noqa: E402
from fastapi import HTTPException  # noqa: E402
from fastapi.routing import APIRoute  # noqa: E402

from app.main import app  # noqa: E402
from app.core import database  # noqa: E402
from app.core.permissions import ROLE_PERMISSIONS, P, require, user_permissions  # noqa: E402
from app.models.customer import CustomerCreate, CustomerUpdate  # noqa: E402
from app.models.user import UserAccessUpdate  # noqa: E402
from app.routers import customers, users  # noqa: E402


# ── In-memory Motor stand-in (only what the routers under test use) ───────────

def _match(doc, flt):
    for key, cond in flt.items():
        if key == "$and":
            if not all(_match(doc, f) for f in cond):
                return False
            continue
        if key == "$or":
            if not any(_match(doc, f) for f in cond):
                return False
            continue
        val = doc.get(key)
        if isinstance(cond, dict) and any(k.startswith("$") for k in cond):
            for op, arg in cond.items():
                if op == "$ne" and (val == arg or (isinstance(val, list) and arg in val)):
                    return False
                if op == "$exists" and ((key in doc) != arg):
                    return False
                if op == "$regex":
                    flags = re.I if "i" in cond.get("$options", "") else 0
                    if not isinstance(val, str) or not re.search(arg, val, flags):
                        return False
        elif isinstance(val, list):
            if cond not in val:
                return False
        elif val != cond:
            return False
    return True


class _Cursor:
    def __init__(self, docs):
        self._docs = docs

    def sort(self, *_a, **_k):
        return self

    def skip(self, n):
        self._docs = self._docs[n:]
        return self

    def limit(self, n):
        self._docs = self._docs[:n]
        return self

    def __aiter__(self):
        self._it = iter(self._docs)
        return self

    async def __anext__(self):
        try:
            return dict(next(self._it))
        except StopIteration:
            raise StopAsyncIteration


class _Result:
    def __init__(self, **kw):
        self.__dict__.update(kw)


class FakeCollection:
    def __init__(self):
        self.docs = []

    async def find_one(self, flt, projection=None):
        for d in self.docs:
            if _match(d, flt):
                return dict(d)
        return None

    def find(self, flt=None, projection=None):
        return _Cursor([d for d in self.docs if _match(d, flt or {})])

    async def count_documents(self, flt):
        return sum(1 for d in self.docs if _match(d, flt))

    async def distinct(self, key, flt=None):
        out = []
        for d in self.docs:
            if _match(d, flt or {}) and d.get(key) is not None and d[key] not in out:
                out.append(d[key])
        return out

    async def insert_one(self, doc):
        doc = dict(doc)
        doc.setdefault("_id", ObjectId())
        self.docs.append(doc)
        return _Result(inserted_id=doc["_id"])

    async def update_one(self, flt, update):
        for d in self.docs:
            if _match(d, flt):
                d.update(update.get("$set", {}))
                return _Result(matched_count=1)
        return _Result(matched_count=0)

    async def update_many(self, flt, update):
        n = 0
        for d in self.docs:
            if _match(d, flt):
                d.update(update.get("$set", {}))
                n += 1
        return _Result(matched_count=n, modified_count=n)

    async def delete_one(self, flt):
        for i, d in enumerate(self.docs):
            if _match(d, flt):
                del self.docs[i]
                return _Result(deleted_count=1)
        return _Result(deleted_count=0)


class FakeDB:
    def __init__(self):
        self.customers = FakeCollection()
        self.users = FakeCollection()
        self.catalog_items = FakeCollection()


def seeded_db() -> "FakeDB":
    """A FakeDB whose dealer / equipment lists hold the default options."""
    db = FakeDB()
    run(database.seed_catalog(db))
    return db


def run(coro):
    return asyncio.run(coro)


def make_user(*roles, active=True):
    return {"_id": ObjectId(), "name": "u", "email": "u@x.com", "roles": list(roles), "is_active": active}


# ── 1. Every API route is guarded ─────────────────────────────────────────────

# Routes that intentionally carry no permission: login/signup/session, health,
# and the customer-facing signing page (authorised by its unguessable token).
PUBLIC_ROUTES = {
    ("POST", "/api/auth/login"),
    ("POST", "/api/auth/logout"),
    ("POST", "/api/auth/register"),
    ("POST", "/api/auth/register/verify"),
    ("POST", "/api/auth/forgot-password"),
    ("POST", "/api/auth/reset-password"),
    # The rest need login (get_current_user) and act only on the caller.
    ("GET", "/api/auth/me"),
    ("POST", "/api/auth/logout-all"),
    ("POST", "/api/auth/change-password"),
    ("PUT", "/api/auth/me/name"),
    ("PUT", "/api/auth/me/username"),
    ("POST", "/api/auth/me/email"),
    ("POST", "/api/auth/me/email/confirm"),
    ("GET", "/api/health"),
    # Called by the daily scheduler; authorised by the X-Digest-Key secret.
    ("POST", "/api/digest/daily"),
    ("POST", "/api/dealer-updates/daily"),   # the morning timer, checks X-Digest-Key
    ("GET", "/api/signing/verify/{token}"),
    ("GET", "/api/signing/document/{token}/{key}"),
    ("POST", "/api/signing/send-otp/{token}"),
    ("POST", "/api/signing/verify-otp/{token}"),
    ("POST", "/api/signing/submit/{token}"),
    ("GET", "/api/signing/download/{token}"),
    ("GET", "/api/signing/download/{token}/links"),
    # Site work link (routers/site.py): authorised by its unguessable token.
    ("GET", "/api/inverter-photo/{token}"),   # the customer's photo link (token is the key)
    ("POST", "/api/inverter-photo/{token}/upload-urls"),
    ("POST", "/api/inverter-photo/{token}/send"),
    ("GET", "/api/site/{token}"),
    ("POST", "/api/site/{token}/upload-urls"),
    ("POST", "/api/site/{token}/send/{part}"),
}


def _has_permission_dep(dependant):
    for dep in dependant.dependencies:
        if getattr(dep.call, "__required_permissions__", None):
            return True
        if _has_permission_dep(dep):
            return True
    return False


def _iter_api_routes(routes, prefix=""):
    """
    Yield (full_path, APIRoute). Older FastAPI flattens included routers into
    app.routes; newer releases keep them as lazily-included wrappers holding
    `original_router` + `include_context`. Handle both so the check can never
    silently pass by seeing zero routes.
    """
    for r in routes:
        if isinstance(r, APIRoute):
            yield prefix + r.path, r
        elif hasattr(r, "original_router") and hasattr(r, "include_context"):
            yield from _iter_api_routes(r.original_router.routes, prefix + (r.include_context.prefix or ""))


def _all_api_routes():
    return [(m, path, r) for path, r in _iter_api_routes(app.routes)
            if path.startswith("/api") for m in r.methods]


class RouteCoverageTest(unittest.TestCase):
    def test_every_route_requires_a_permission_or_is_public(self):
        routes = _all_api_routes()
        self.assertGreater(len(routes), 30, "Route discovery found suspiciously few routes")
        unguarded = [
            f"{m} {path}" for m, path, r in routes
            if (m, path) not in PUBLIC_ROUTES and not _has_permission_dep(r.dependant)
        ]
        self.assertEqual(unguarded, [], "Routes without a require(...) permission check")

    def test_public_allowlist_has_no_stale_entries(self):
        existing = {(m, path) for m, path, _ in _all_api_routes()}
        self.assertEqual(PUBLIC_ROUTES - existing, set())


# ── 2. Role → permission matrix ───────────────────────────────────────────────

class RoleMatrixTest(unittest.TestCase):
    def test_pending_user_has_nothing(self):
        self.assertEqual(user_permissions(make_user()), set())

    def test_unknown_roles_are_ignored(self):
        self.assertEqual(user_permissions(make_user("superuser")), set())

    def test_data_entry(self):
        p = user_permissions(make_user("data_entry"))
        self.assertEqual(p, {P.CUSTOMERS_READ_OWN, P.CUSTOMERS_CREATE, P.CUSTOMERS_UPDATE, P.QUOTATIONS_MANAGE})

    def test_installation(self):
        p = user_permissions(make_user("installation"))
        self.assertEqual(p, {P.INSTALLATIONS_READ, P.INSTALLATIONS_WRITE, P.PAYMENTS_RECORD,
                             P.QUOTATIONS_MANAGE})

    def test_worker_payments_are_admin_only_for_now(self):
        for perm in (P.WORKER_PAYMENTS_RECORD, P.WORKER_PAYMENTS_MANAGE):
            holders = {r for r in ROLE_PERMISSIONS if perm in user_permissions(make_user(r))}
            self.assertEqual(holders, {"admin"})

    def test_dealer_views_own_customers_and_adds_new(self):
        self.assertEqual(user_permissions(make_user("dealer")), {
            P.CUSTOMERS_READ_DEALER, P.CUSTOMERS_CREATE, P.INSTALLATIONS_READ,
            P.PAYMENTS_VIEW, P.QUOTATIONS_MANAGE,
        })

    def test_documents(self):
        p = user_permissions(make_user("documents"))
        self.assertIn(P.CUSTOMERS_READ_ALL, p)
        self.assertIn(P.CUSTOMERS_UPDATE, p)
        self.assertNotIn(P.CUSTOMERS_DELETE, p)
        self.assertNotIn(P.USERS_MANAGE, p)
        # Installations: see progress + amounts and print, change nothing.
        for perm in (P.INSTALLATIONS_READ, P.INSTALLATIONS_PRINT, P.PAYMENTS_VIEW, P.PAYMENTS_LIST):
            self.assertIn(perm, p)
        for perm in (P.INSTALLATIONS_WRITE, P.PAYMENTS_RECORD, P.PAYMENTS_MANAGE, P.CUSTOMERS_HOLD, P.TODAY_VIEW):
            self.assertNotIn(perm, p)

    def test_inventory_is_admin_only(self):
        for role in ("data_entry", "installation", "documents"):
            self.assertNotIn(P.INVENTORY_MANAGE, user_permissions(make_user(role)))
        self.assertIn(P.INVENTORY_MANAGE, user_permissions(make_user("admin")))

    def test_installations_print_and_amounts_are_admin_and_documents_only(self):
        for perm in (P.INSTALLATIONS_PRINT, P.PAYMENTS_LIST):
            for role in ("data_entry", "installation", "dealer"):
                self.assertNotIn(perm, user_permissions(make_user(role)))
            for role in ("admin", "documents"):
                self.assertIn(perm, user_permissions(make_user(role)))

    def test_installer_cannot_fetch_every_row_for_print(self):
        from app.routers.installations import installations_overview
        with self.assertRaises(HTTPException) as ctx:
            run(installations_overview(
                search="", status="", pending_step="", done_step="", payment="",
                dealer="", category="", date_from="", date_to="", missing="", flag="", sort="progress", page=1, limit=10, fetch_all=True,
                user=make_user("installation"),
            ))
        self.assertEqual(ctx.exception.status_code, 403)

    def test_multiple_roles_union(self):
        p = user_permissions(make_user("installation", "documents"))
        self.assertIn(P.INSTALLATIONS_WRITE, p)
        self.assertIn(P.DOCUMENTS_MANAGE, p)
        self.assertNotIn(P.CUSTOMERS_DELETE, p)

    def test_require_rejects_and_accepts(self):
        with self.assertRaises(HTTPException) as ctx:
            run(require(P.CUSTOMERS_DELETE)(user=make_user("documents")))
        self.assertEqual(ctx.exception.status_code, 403)
        u = make_user("admin")
        self.assertIs(run(require(P.CUSTOMERS_DELETE)(user=u)), u)

    def test_require_any_of(self):
        dep = require(P.CUSTOMERS_READ_ALL, P.CUSTOMERS_READ_OWN, any_of=True)
        run(dep(user=make_user("data_entry")))
        with self.assertRaises(HTTPException):
            run(dep(user=make_user("installation")))


# ── 3. Customer router behaviour per role ─────────────────────────────────────

# A complete, valid customer as the form would send it.
VALID_CUSTOMER = {
    "CONSUMER_ADDRESS": "1 Main Road", "PIN_CODE": "425001", "DEALER_NAME": "Office",
    "CONSUMER_APP_DATE": "2026-01-01",
    "SOLAR_CAPACITY": 3, "INSTALLATION_TYPE": "Residential", "PHASE": "Single Phase",
    "INVERTER_MAKE": "UTL", "INVERTER_CAPACITY": 3,
    "PANEL_COMPANY": "WAAREE", "PANEL_WATT": 540, "NO_OF_PANEL": 6,
    "INSTALLATION_DISTRICT": "Jalgaon", "INSTALLATION_CITY": "Chalisgaon",
    "DISCOM_REGISTERED_OFFICE": "Chalisgaon",
    "SYSTEM_COST": 1, "AGREEMENT_SYSTEM_COST": 99000,
}


def test_ids(no: str) -> dict:
    """Valid, unique-per-`no` consumer no / phone / Aadhaar / application no
    for a short test id like "A1" (they must be unique across customers)."""
    n = zlib.crc32(no.encode())
    return {"CONSUMER_NO": f"{n:012d}", "CONSUMER_PHONE": f"9{n % 10**9:09d}",
            "CONSUMER_AADHAR": f"{n + 1:012d}", "CONSUMER_APP_NO": f"{n % 10**8:08d}"}


def _body(name, no):
    return CustomerCreate(**VALID_CUSTOMER, CONSUMER_NAME=name, **test_ids(no))


class CustomerScopeTest(unittest.TestCase):
    def setUp(self):
        self.db = seeded_db()
        database.db = self.db
        self.alice = make_user("data_entry")
        self.bob = make_user("data_entry")
        self.docs = make_user("documents")
        self.admin = make_user("admin")
        self.a1 = run(customers.create_customer(_body("Alice One", "A1"), user=self.alice))["data"]
        self.b1 = run(customers.create_customer(_body("Bob One", "B1"), user=self.bob))["data"]
        # A legacy customer created before RBAC (no created_by).
        self.db.customers.docs.append({"_id": ObjectId(), "CONSUMER_NAME": "Legacy", "signing_token": "secret"})

    def _list(self, user, search=""):
        return run(customers.list_customers(search=search, page=1, limit=100, sort="newest", category="", date_from="", date_to="", user=user))

    def test_data_entry_lists_only_own(self):
        res = self._list(self.alice)
        self.assertEqual([c["CONSUMER_NAME"] for c in res["data"]], ["Alice One"])
        self.assertEqual(res["total"], 1)

    def test_data_entry_search_stays_scoped(self):
        res = self._list(self.alice, search="One")
        self.assertEqual([c["CONSUMER_NAME"] for c in res["data"]], ["Alice One"])

    def test_documents_and_admin_list_all(self):
        self.assertEqual(self._list(self.docs)["total"], 3)
        self.assertEqual(self._list(self.admin)["total"], 3)

    def test_data_entry_cannot_get_others_customer(self):
        with self.assertRaises(HTTPException) as ctx:
            run(customers.get_customer(self.b1["id"], user=self.alice))
        self.assertEqual(ctx.exception.status_code, 404)

    def test_data_entry_cannot_update_others_customer(self):
        with self.assertRaises(HTTPException) as ctx:
            run(customers.update_customer(self.b1["id"], CustomerUpdate(CONSUMER_NAME="hacked"), user=self.alice))
        self.assertEqual(ctx.exception.status_code, 404)
        stored = next(d for d in self.db.customers.docs if str(d["_id"]) == self.b1["id"])
        self.assertEqual(stored["CONSUMER_NAME"], "Bob One")

    def test_data_entry_can_update_own(self):
        res = run(customers.update_customer(self.a1["id"], CustomerUpdate(SYSTEM_COST="150000"), user=self.alice))
        self.assertEqual(res["data"]["SYSTEM_COST"], 150000)

    def test_update_cannot_change_owner_or_status(self):
        body = CustomerUpdate.model_validate({"created_by": str(self.bob["_id"]), "doc_status": "complete"})
        run(customers.update_customer(self.a1["id"], body, user=self.alice))
        stored = next(d for d in self.db.customers.docs if str(d["_id"]) == self.a1["id"])
        self.assertEqual(stored["created_by"], str(self.alice["_id"]))
        self.assertEqual(stored["doc_status"], "none")

    def test_documents_can_update_any(self):
        run(customers.update_customer(self.b1["id"], CustomerUpdate(INSTALLATION_CITY="Bhusawal"), user=self.docs))

    def test_malformed_id_is_404(self):
        with self.assertRaises(HTTPException) as ctx:
            run(customers.get_customer("not-an-id", user=self.admin))
        self.assertEqual(ctx.exception.status_code, 404)

    def test_response_shaping(self):
        legacy = next(c for c in self._list(self.admin)["data"] if c["CONSUMER_NAME"] == "Legacy")
        self.assertNotIn("signing_token", legacy)
        mine = self._list(self.alice)["data"][0]
        for f in ("doc_status", "signing_status", "uploads", "installation_steps", "signing_token"):
            self.assertNotIn(f, mine)
        self.assertIn("doc_status", self._list(self.docs)["data"][0])
        self.assertIn("installation_steps", self._list(self.docs)["data"][0])
        self.assertIn("installation_steps", self._list(self.admin)["data"][0])

    def test_created_by_is_set_from_session(self):
        stored = next(d for d in self.db.customers.docs if str(d["_id"]) == self.a1["id"])
        self.assertEqual(stored["created_by"], str(self.alice["_id"]))

    # A data_entry + installation user sees everyone on Installations, so the
    # Customers page shows — and lets them edit — everyone too.
    def test_data_entry_with_installation_lists_and_edits_all(self):
        carol = make_user("data_entry", "installation")
        self.assertEqual(self._list(carol)["total"], 3)
        self.assertEqual(run(customers.get_customer(self.b1["id"], user=carol))["data"]["CONSUMER_NAME"], "Bob One")
        run(customers.update_customer(self.b1["id"], CustomerUpdate(INSTALLATION_CITY="Bhusawal"), user=carol))
        stored = next(d for d in self.db.customers.docs if str(d["_id"]) == self.b1["id"])
        self.assertEqual(stored["INSTALLATION_CITY"], "Bhusawal")


# ── 4. User management guard rails ────────────────────────────────────────────

class UserAdminTest(unittest.TestCase):
    def setUp(self):
        self.db = FakeDB()
        database.db = self.db
        self.admin = make_user("admin")
        self.newbie = make_user()
        self.db.users.docs.extend([dict(self.admin), dict(self.newbie)])

    def test_assign_multiple_roles(self):
        res = run(users.update_user_access(
            str(self.newbie["_id"]), UserAccessUpdate(roles=["documents", "installation"]), current_user=self.admin))
        self.assertEqual(res["data"]["roles"], ["installation", "documents"])

    def test_unknown_role_rejected(self):
        with self.assertRaises(HTTPException) as ctx:
            run(users.update_user_access(str(self.newbie["_id"]), UserAccessUpdate(roles=["root"]), current_user=self.admin))
        self.assertEqual(ctx.exception.status_code, 400)

    def test_admin_cannot_demote_self(self):
        with self.assertRaises(HTTPException):
            run(users.update_user_access(str(self.admin["_id"]), UserAccessUpdate(roles=[]), current_user=self.admin))

    def test_admin_cannot_disable_self(self):
        with self.assertRaises(HTTPException):
            run(users.update_user_access(str(self.admin["_id"]), UserAccessUpdate(is_active=False), current_user=self.admin))

    def test_last_admin_cannot_be_removed_by_another_admin(self):
        other = make_user("admin", active=False)  # inactive admins don't count
        self.db.users.docs.append(dict(other))
        acting = make_user("admin")  # acting admin not in DB as admin -> target is the only active admin
        with self.assertRaises(HTTPException) as ctx:
            run(users.update_user_access(str(self.admin["_id"]), UserAccessUpdate(roles=["documents"]), current_user=acting))
        self.assertIn("one active admin", ctx.exception.detail)


# ── 5. Hardening: CSRF origin check, search escaping, password policy ─────────

class HardeningTest(unittest.TestCase):
    def test_signup_rejects_short_password(self):
        from pydantic import ValidationError
        from app.models.user import RegisterStart
        with self.assertRaises(ValidationError):
            RegisterStart(email="a@example.com", password="short", name="Ab", username="abc")
        RegisterStart(email="a@example.com", password="long-enough", name="Ab", username="abc")

    def test_search_input_is_literal_not_regex(self):
        database.db = seeded_db()
        admin = make_user("admin")
        run(customers.create_customer(_body("Plain Name", "N1"), user=admin))
        res = run(customers.list_customers(search="(", page=1, limit=10, sort="newest", category="", date_from="", date_to="", user=admin))
        self.assertEqual(res["total"], 0)
        res = run(customers.list_customers(search=".*", page=1, limit=10, sort="newest", category="", date_from="", date_to="", user=admin))
        self.assertEqual(res["total"], 0)  # ".*" must not match everything

    def test_cross_site_writes_blocked(self):
        try:
            from fastapi.testclient import TestClient
        except Exception:  # httpx not installed
            self.skipTest("fastapi.testclient needs httpx")
        client = TestClient(app)  # not used as a context manager: no DB lifespan
        evil = client.post("/api/auth/logout", headers={"Origin": "https://evil.example"})
        self.assertEqual(evil.status_code, 403)
        ours = client.post("/api/auth/logout", headers={"Origin": "http://localhost:5173"})
        self.assertEqual(ours.status_code, 200)
        no_origin = client.post("/api/auth/logout")
        self.assertEqual(no_origin.status_code, 200)
        reads = client.get("/api/health", headers={"Origin": "https://evil.example"})
        self.assertEqual(reads.status_code, 200)


if __name__ == "__main__":
    unittest.main()
