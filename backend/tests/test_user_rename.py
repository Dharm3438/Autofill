"""Renaming a user updates every copy of their name, by id, and nobody else's.
Run from backend/:

    python -m unittest discover -s tests -p "test_user_rename.py" -v
"""
import asyncio
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from bson import ObjectId  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from app.models.user import NameUpdate, UserAccessUpdate  # noqa: E402
from app.routers.today import JOB_WORKER_STEP  # noqa: E402
from app.services.user_rename import rename_user  # noqa: E402


class _Cursor:
    def __init__(self, rows):
        self.rows = list(rows)

    def sort(self, key, direction=1):
        self.rows.sort(key=lambda d: d.get(key), reverse=direction < 0)
        return self

    def __aiter__(self):
        async def gen():
            for r in self.rows:
                yield r
        return gen()


class _Coll:
    """mongomock behind the async calls the service makes."""
    def __init__(self, coll):
        self.c = coll

    def find(self, q=None, projection=None):
        return _Cursor(self.c.find(q or {}, projection))

    async def find_one(self, q, projection=None):
        return self.c.find_one(q, projection)

    async def update_one(self, q, u):
        return self.c.update_one(q, u)

    async def update_many(self, q, u):
        return self.c.update_many(q, u)

    async def count_documents(self, q):
        return self.c.count_documents(q)


def run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


@unittest.skipIf(mongomock is None, "pip install mongomock")
class RenameUserTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.db = type("DB", (), {n: _Coll(getattr(self.raw, n))
                                  for n in ("users", "activity_log", "customers", "quotations", "worker_payments")})()
        # Two people called "Indresh": the one being renamed and an admin.
        self.me = self.raw.users.insert_one({"name": "Indresh", "username": "asus", "email": "a@x.com"}).inserted_id
        self.other = self.raw.users.insert_one({"name": "Indresh", "username": "ind", "email": "b@x.com"}).inserted_id
        self.uid, self.oid = str(self.me), str(self.other)

    def stamp(self, uid, name="Indresh"):
        return {"by": uid, "by_name": name}

    def customer(self, **fields):
        return self.raw.customers.insert_one(fields).inserted_id

    def test_every_copy_of_the_name_changes(self):
        c = self.customer(
            created_by=self.uid, created_by_name="Indresh",
            customer_saved={"at": "t", **self.stamp(self.uid)},
            payments_saved={"at": "t", **self.stamp(self.uid)},
            on_hold={"since": "t", **self.stamp(self.uid), "reason": None},
            today_assign={"structure": {"name": "Firoz", **self.stamp(self.uid)},
                          "panels": {"name": "Ravi", **self.stamp(self.uid)}},
        )
        self.raw.activity_log.insert_many([
            {"user_id": self.uid, "user_name": "Indresh", "action": "login"},
            {"user_id": self.oid, "user_name": "Indresh", "action": "login",
             "detail": {"target_id": self.uid, "target": "Indresh"}},
            {"user_id": self.oid, "user_name": "Indresh", "action": "customer_deleted",
             "detail": {"record": {"created_by": self.uid, "created_by_name": "Indresh"}}},
        ])
        self.raw.quotations.insert_one({"created_by": self.uid, "created_by_name": "Indresh"})

        counts = run(rename_user(self.db, self.me, "Office"))

        doc = self.raw.customers.find_one({"_id": c})
        self.assertEqual(doc["created_by_name"], "Office")
        for k in ("customer_saved", "payments_saved", "on_hold"):
            self.assertEqual(doc[k]["by_name"], "Office", k)
        self.assertEqual({j: v["by_name"] for j, v in doc["today_assign"].items()},
                         {"structure": "Office", "panels": "Office"})
        self.assertEqual(self.raw.users.find_one({"_id": self.me})["name"], "Office")
        self.assertEqual(self.raw.quotations.find_one({})["created_by_name"], "Office")
        acts = {a["action"]: a for a in self.raw.activity_log.find({})}
        self.assertEqual(self.raw.activity_log.find_one({"user_id": self.uid})["user_name"], "Office")
        self.assertEqual(self.raw.activity_log.find_one({"detail.target_id": self.uid})["detail"]["target"], "Office")
        self.assertEqual(acts["customer_deleted"]["detail"]["record"]["created_by_name"], "Office")
        self.assertGreaterEqual(counts["total"], 9)

    def test_the_other_person_with_the_same_name_is_untouched(self):
        c = self.customer(created_by=self.oid, created_by_name="Indresh",
                          customer_saved={"at": "t", **self.stamp(self.oid)},
                          today_assign={"structure": {"name": "Firoz", **self.stamp(self.oid)}})
        self.raw.activity_log.insert_one({"user_id": self.oid, "user_name": "Indresh", "action": "login"})
        self.raw.quotations.insert_one({"created_by": self.oid, "created_by_name": "Indresh"})
        run(rename_user(self.db, self.me, "Office"))
        doc = self.raw.customers.find_one({"_id": c})
        self.assertEqual(doc["created_by_name"], "Indresh")
        self.assertEqual(doc["customer_saved"]["by_name"], "Indresh")
        self.assertEqual(doc["today_assign"]["structure"]["by_name"], "Indresh")
        self.assertEqual(self.raw.activity_log.find_one({})["user_name"], "Indresh")
        self.assertEqual(self.raw.quotations.find_one({})["created_by_name"], "Indresh")
        self.assertEqual(self.raw.users.find_one({"_id": self.other})["name"], "Indresh")

    def test_every_worker_job_is_covered(self):
        assign = {job: {"name": "W", **self.stamp(self.uid)} for job in JOB_WORKER_STEP}
        c = self.customer(today_assign=assign)
        run(rename_user(self.db, self.me, "Office"))
        got = self.raw.customers.find_one({"_id": c})["today_assign"]
        self.assertTrue(all(v["by_name"] == "Office" for v in got.values()), got)

    def test_invoices_with_ids_and_old_ones_tied_to_a_person_by_the_activity_log(self):
        new = self.customer(invoice={"created_by": self.uid, "created_by_name": "Indresh",
                                     "updated_by": self.uid, "updated_by_name": "Indresh"})
        mine = self.customer(invoice={"created_by_name": "Indresh", "updated_by_name": "Indresh"})
        theirs = self.customer(invoice={"created_by_name": "Indresh", "updated_by_name": "Indresh"})
        self.raw.activity_log.insert_many([
            {"customer_id": str(mine), "action": "invoice_saved", "user_id": self.uid, "at": 1},
            {"customer_id": str(theirs), "action": "invoice_saved", "user_id": self.oid, "at": 1},
        ])
        counts = run(rename_user(self.db, self.me, "Office"))
        inv = lambda i: self.raw.customers.find_one({"_id": i})["invoice"]  # noqa: E731
        self.assertEqual((inv(new)["created_by_name"], inv(new)["updated_by_name"]), ("Office", "Office"))
        self.assertEqual((inv(mine)["created_by_name"], inv(mine)["created_by"]), ("Office", self.uid))
        self.assertEqual((inv(theirs)["created_by_name"], inv(theirs).get("created_by")), ("Indresh", None))
        self.assertEqual(counts["invoices_unresolved"], 0)

    def test_an_old_invoice_nobody_can_vouch_for_is_left_and_reported_when_the_name_is_shared(self):
        c = self.customer(invoice={"created_by_name": "Indresh", "updated_by_name": "Indresh"})
        counts = run(rename_user(self.db, self.me, "Office"))
        self.assertEqual(self.raw.customers.find_one({"_id": c})["invoice"]["created_by_name"], "Indresh")
        self.assertEqual(counts["invoices_unresolved"], 2)

    def test_a_name_that_only_this_person_had_is_safe_to_change_on_old_invoices(self):
        self.raw.users.update_one({"_id": self.other}, {"$set": {"name": "Someone Else"}})
        c = self.customer(invoice={"created_by_name": "Indresh", "updated_by_name": "Indresh"})
        run(rename_user(self.db, self.me, "Office"))
        self.assertEqual(self.raw.customers.find_one({"_id": c})["invoice"]["updated_by_name"], "Office")

    def test_dry_run_changes_nothing_and_can_be_rerun(self):
        self.customer(created_by=self.uid, created_by_name="Indresh")
        counts = run(rename_user(self.db, self.me, "Office", dry_run=True))
        self.assertEqual(counts["customers_created"], 1)
        self.assertEqual(self.raw.users.find_one({"_id": self.me})["name"], "Indresh")
        self.assertEqual(self.raw.customers.find_one({})["created_by_name"], "Indresh")
        run(rename_user(self.db, self.me, "Office"))
        again = run(rename_user(self.db, self.me, "Office"))     # nothing left to change
        self.assertEqual(again["total"], 0)

    def test_unknown_user(self):
        with self.assertRaises(LookupError):
            run(rename_user(self.db, ObjectId(), "Office"))


class NothingLeftBehindTest(unittest.TestCase):
    def test_every_stored_copy_of_a_users_name_is_renamed(self):
        """A new `…by_name` / `user_name` field written anywhere in app/ must be added to
        services/user_rename.py (and its docstring), or a rename would leave it behind."""
        import re
        from pathlib import Path
        app = Path(__file__).resolve().parent.parent / "app"
        service = (app / "services" / "user_rename.py").read_text(encoding="utf-8")
        found = set()
        for f in app.rglob("*.py"):
            if f.name in ("user_rename.py", "activity_feed.py", "daily_digest.py", "errors.py"):
                continue    # these only read the copies
            found |= set(re.findall(r"""["'](\w*by_name|user_name)["']""", f.read_text(encoding="utf-8")))
        self.assertTrue(found)
        for key in found:
            self.assertIn(key, service, f"{key} is stored but services/user_rename.py does not rename it")


class NameRulesTest(unittest.TestCase):
    def test_spaces_collapsed_capitals_kept(self):
        self.assertEqual(NameUpdate(name="  Office   Staff ").name, "Office Staff")
        self.assertEqual(UserAccessUpdate(name="Office").name, "Office")

    def test_too_short_or_long_refused(self):
        for bad in ("", " ", "A", "x" * 101):
            with self.assertRaises(ValidationError):
                NameUpdate(name=bad)

    def test_the_admin_body_may_leave_the_name_out(self):
        self.assertIsNone(UserAccessUpdate(roles=["admin"]).name)


if __name__ == "__main__":
    unittest.main()
