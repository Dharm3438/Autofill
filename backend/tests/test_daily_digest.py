"""
Activity log + super admin daily digest. Run from backend/:

    pip install mongomock
    python -m unittest tests.test_daily_digest -v
"""
import asyncio
import os
import sys
import unittest
from datetime import date, datetime, timezone
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from bson import ObjectId  # noqa: E402
from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.core.config import settings  # noqa: E402
from app.models.installation import InstallationStepUpdate, PaymentUpdate  # noqa: E402
from app.routers import digest, installations  # noqa: E402
from app.services import activity, daily_digest  # noqa: E402


def run(coro):
    return asyncio.run(coro)


# ── Async face over mongomock (just what the code under test uses) ────────────

class _Cursor:
    def __init__(self, cursor):
        self._it = iter(list(cursor))

    def __aiter__(self):
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration


class _Coll:
    def __init__(self, coll):
        self.sync = coll

    def find(self, *a, **k):
        return _Cursor(self.sync.find(*a, **k))

    async def find_one(self, *a, **k):
        return self.sync.find_one(*a, **k)

    async def insert_one(self, doc):
        return self.sync.insert_one(doc)

    async def update_one(self, *a, **k):
        return self.sync.update_one(*a, **k)

    async def count_documents(self, *a, **k):
        return self.sync.count_documents(*a, **k)

    async def find_one_and_update(self, *a, **k):
        return self.sync.find_one_and_update(*a, **k)


class _DB:
    def __init__(self):
        self.sync = mongomock.MongoClient()["t"]

    def __getattr__(self, name):
        return _Coll(self.sync[name])


DAY = date(2026, 12, 1)
# 10:00 India time on DAY
AT = datetime(2026, 12, 1, 4, 30, tzinfo=timezone.utc)


class PureHelpersTest(unittest.TestCase):
    def test_step_changes(self):
        before = [{"key": "structure", "status": "done"}, {"key": "panels", "status": "pending"},
                  {"key": "wiring", "status": "done"}]
        after = [{"key": "structure", "status": "done"}, {"key": "panels", "status": "done"},
                 {"key": "wiring", "status": "pending"}]
        diff = activity.step_changes(before, after)
        self.assertEqual((diff["done"], diff["undone"]), (["panels"], ["wiring"]))
        self.assertEqual(diff["steps"]["wiring"]["from"]["status"], "done")
        self.assertNotIn("structure", diff["steps"])

    def test_step_date_edit_is_a_change(self):
        before = [{"key": "panels", "status": "done", "completed_date": "2026-11-01"}]
        after = [{"key": "panels", "status": "done", "completed_date": "2026-11-03"}]
        diff = activity.step_changes(before, after)
        self.assertEqual((diff["done"], diff["undone"]), ([], []))
        self.assertEqual(diff["steps"]["panels"]["to"]["completed_date"], "2026-11-03")

    def test_field_changes_keeps_old_and_new_values(self):
        self.assertEqual(
            activity.field_changes({"A": 1, "B": "x", "C": None}, {"A": 1, "B": "y", "C": date(2026, 1, 2), "T": 5},
                                   skip=("T",)),
            {"B": {"from": "x", "to": "y"}, "C": {"from": None, "to": "2026-01-02"}})

    def test_payment_changes_counts_new_and_removed_entries(self):
        a = {"amount": 10000, "date": "2026-11-30", "mode": "cash"}
        b = {"amount": 5000, "date": "2026-12-01", "mode": "online"}
        diff = activity.payment_changes([a], [a, b, dict(b)])
        self.assertEqual((diff["added_count"], diff["added_amount"]), (2, 10000))
        self.assertEqual(diff["added_by_mode"], {"online": 10000})
        self.assertEqual(diff["added"], [b, b])
        diff = activity.payment_changes([a, b], [b])
        self.assertEqual((diff["added_count"], diff["removed_count"], diff["removed_amount"]), (0, 1, 10000))
        self.assertEqual(diff["removed"], [a])

    def test_day_bounds_are_india_days(self):
        start, end = daily_digest.day_bounds(DAY)
        self.assertEqual(start, datetime(2026, 11, 30, 18, 30, tzinfo=timezone.utc))
        self.assertEqual((end - start).days, 1)


@unittest.skipIf(mongomock is None, "pip install mongomock")
class DigestTest(unittest.TestCase):
    def setUp(self):
        self.db = _DB()
        s = self.db.sync
        self.boss = {"_id": ObjectId(), "name": "Boss", "email": "boss@x.com", "roles": ["admin"],
                     "is_super_admin": True, "created_at": "2026-01-01T00:00:00+00:00"}
        self.ravi = {"_id": ObjectId(), "name": "Ravi", "email": "ravi@x.com", "roles": ["installation"],
                     "created_at": "2026-02-01T00:00:00+00:00"}
        self.idle = {"_id": ObjectId(), "name": "Idle <b>", "email": "idle@x.com", "roles": ["data_entry"],
                     "created_at": "2026-02-01T00:00:00+00:00"}
        # Signed up at 23:00 India time on DAY (17:30 UTC) — still DAY.
        self.newbie = {"_id": ObjectId(), "name": "Newbie", "email": "new@x.com", "roles": [],
                       "created_at": "2026-12-01T17:30:00+00:00"}
        # 00:30 India time on the NEXT day — not DAY.
        self.tomorrow = {"_id": ObjectId(), "name": "Later", "email": "later@x.com", "roles": [],
                         "created_at": "2026-12-01T19:00:00+00:00"}
        s.users.insert_many([self.boss, self.ravi, self.idle, self.newbie, self.tomorrow])
        s.customers.insert_many([
            {"CONSUMER_NAME": "A", "created_by": str(self.boss["_id"]), "created_by_name": "Boss",
             "created_at": "2026-12-01T05:00:00+00:00"},
            {"CONSUMER_NAME": "Old", "created_at": "2026-11-20T05:00:00+00:00", "on_hold": {"since": "x"}},
        ])
        s.quotations.insert_one({"customer_name": "Prospect", "system_kw": 3, "total_pay": 180000,
                                 "created_by_name": "Boss", "created_at": AT.replace(tzinfo=None)})

        async def log():
            cust = {"_id": ObjectId(), "CONSUMER_NAME": "A"}
            await activity.record("login", self.ravi, db=self.db)
            await activity.record("steps_changed", self.ravi, customer=cust, db=self.db,
                                  detail={"done": ["structure", "panels"], "undone": []})
            await activity.record("payment_saved", self.boss, customer=cust, db=self.db,
                                  detail=activity.payment_changes([], [{"amount": 25000, "mode": "cash"}]))
            await activity.record("customer_created", self.boss, customer=cust, db=self.db)
            await activity.record("customer_signed", None, customer=cust, db=self.db)
        with mock.patch.object(activity, "datetime", wraps=datetime) as dt:
            dt.now.return_value = AT
            run(log())

    def test_record_uses_india_day(self):
        doc = self.db.sync.activity_log.find_one({"action": "login"})
        self.assertEqual(doc["day"], "2026-12-01")
        self.assertEqual(doc["user_name"], "Ravi")

    def test_build_digest(self):
        d = run(daily_digest.build_digest(self.db, DAY))
        t = d["totals"]
        self.assertEqual(t["new_accounts"], 1)
        self.assertEqual([a["name"] for a in d["new_accounts"]], ["Newbie"])
        self.assertEqual(t["customers_added"], 1)
        self.assertEqual(t["steps_done"], 2)
        self.assertEqual((t["payments"], t["payment_amount"]), (1, 25000))
        self.assertEqual((t["quotations"], t["quotation_value"]), (1, 180000))
        self.assertEqual(t["signed"], 1)
        self.assertEqual(d["payment_modes"], {"Cash": 25000})
        self.assertEqual(dict(d["steps"]), {"Solar Structure": 1, "Solar Panel Installation": 1})
        staff = {s["name"]: s for s in d["staff"]}
        self.assertEqual(set(staff), {"Boss", "Ravi", "Idle <b>"})  # no-role accounts aren't staff
        self.assertEqual(staff["Ravi"]["steps"], 1)
        self.assertEqual(staff["Boss"]["customers_added"], 1)
        self.assertEqual(staff["Idle <b>"]["work"], 0)
        self.assertEqual(t["people_active"], 2)
        self.assertEqual(d["snapshot"]["on_hold"], 1)
        self.assertEqual(d["snapshot"]["pending_accounts"], 2)
        self.assertEqual(d["trend"][-1], {"day": "2026-12-01", "entries": 3, "people": 2})
        self.assertEqual(len(d["trend"]), daily_digest.TREND_DAYS)

    def test_email_escapes_names_and_lists_idle_staff(self):
        subject, html = daily_digest.render_digest(run(daily_digest.build_digest(self.db, DAY)))
        self.assertIn("1 customers, 2 steps, 1 payments, 1 quotations", subject)
        self.assertIn("No entries today: Idle &lt;b&gt;", html)
        self.assertNotIn("Idle <b>", html)
        self.assertIn("₹25,000", html)
        self.assertIn("needs a role", html)

    def test_sends_once_a_day_to_super_admins(self):
        with mock.patch.object(daily_digest, "send_email") as send:
            first = run(daily_digest.send_daily_digest(self.db, DAY))
            again = run(daily_digest.send_daily_digest(self.db, DAY))
            forced = run(daily_digest.send_daily_digest(self.db, DAY, force=True))
        self.assertTrue(first["sent"])
        self.assertEqual(again, {"sent": False, "reason": "already sent", "day": "2026-12-01"})
        self.assertTrue(forced["sent"])
        self.assertEqual([c.args[0] for c in send.call_args_list], ["boss@x.com", "boss@x.com"])

    def test_no_super_admin_sends_nothing(self):
        self.db.sync.users.update_many({}, {"$unset": {"is_super_admin": ""}})
        with mock.patch.object(daily_digest, "send_email") as send:
            res = run(daily_digest.send_daily_digest(self.db, DAY))
        self.assertFalse(res["sent"])
        send.assert_not_called()


@unittest.skipIf(mongomock is None, "pip install mongomock")
class HooksTest(unittest.TestCase):
    """The installation endpoints write what changed to the activity log."""

    def setUp(self):
        self.db = _DB()
        self._old = database.db
        database.db = self.db
        self.cid = self.db.sync.customers.insert_one({"CONSUMER_NAME": "Asha", "SYSTEM_COST": 100000}).inserted_id
        self.user = {"_id": ObjectId(), "name": "Ravi", "roles": ["admin"]}

    def tearDown(self):
        database.db = self._old

    def logs(self, action):
        return list(self.db.sync.activity_log.find({"action": action}))

    def test_step_tick_and_untick_are_logged(self):
        cid = str(self.cid)
        run(installations.update_installation_step(cid, "structure", InstallationStepUpdate(status="done"), user=self.user))
        run(installations.update_installation_step(cid, "structure", InstallationStepUpdate(status="done"), user=self.user))
        run(installations.update_installation_step(cid, "structure", InstallationStepUpdate(status="pending"), user=self.user))
        logs = self.logs("steps_changed")
        self.assertEqual([(l["detail"]["done"], l["detail"]["undone"]) for l in logs],
                         [(["structure"], []), ([], ["structure"])])
        self.assertEqual(logs[1]["detail"]["steps"]["structure"]["from"]["status"], "done")
        self.assertEqual((logs[0]["user_name"], logs[0]["customer_name"]), ("Ravi", "Asha"))

    def test_payment_entries_are_logged(self):
        body = PaymentUpdate(received_payments=[{"amount": 20000, "date": "2026-12-01", "mode": "online"}])
        saved = run(installations.update_installation_payment(str(self.cid), body, user=self.user))
        # Unchanged: the form sends the saved entry back with its receipt number.
        again = PaymentUpdate(received_payments=saved["data"]["received_payments"])
        run(installations.update_installation_payment(str(self.cid), again, user=self.user))
        logs = self.logs("payment_saved")
        self.assertEqual(len(logs), 1)
        self.assertEqual((logs[0]["detail"]["added_count"], logs[0]["detail"]["added_amount"]), (1, 20000))
        self.assertEqual(logs[0]["detail"]["added"][0]["mode"], "online")


class KeptForGoodTest(unittest.TestCase):
    def test_activity_log_has_no_expiry(self):
        import inspect
        src = inspect.getsource(database._drop_retired)
        self.assertIn("expireAfterSeconds", src)
        self.assertFalse(any(c == "activity_log" and "expireAfterSeconds" in o
                             for c, _k, o in database.INDEXES))
        self.assertNotIn("activity_log.create_index(\"at\", expireAfterSeconds", src)


class EndpointTest(unittest.TestCase):
    def call(self, key):
        return run(digest.send_daily(x_digest_key=key, day=None, force=False))

    def test_off_without_a_key(self):
        with mock.patch.object(settings, "DIGEST_KEY", ""):
            with self.assertRaises(HTTPException) as ctx:
                self.call("")
        self.assertEqual(ctx.exception.status_code, 503)

    def test_wrong_key_is_refused(self):
        with mock.patch.object(settings, "DIGEST_KEY", "k" * 40):
            with self.assertRaises(HTTPException) as ctx:
                self.call("nope")
        self.assertEqual(ctx.exception.status_code, 403)

    def test_right_key_sends(self):
        with mock.patch.object(settings, "DIGEST_KEY", "k" * 40), \
                mock.patch.object(digest, "send_daily_digest", mock.AsyncMock(return_value={"sent": True})) as send:
            res = self.call("k" * 40)
        self.assertTrue(res["data"]["sent"])
        send.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
