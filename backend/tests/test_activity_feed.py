"""
Activity page (GET /api/activity, services/activity_feed.py). Run from backend/:

    pip install mongomock
    python -m unittest tests.test_activity_feed -v
"""
import asyncio
import os
import sys
import unittest
from datetime import datetime, timedelta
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

from app.core.permissions import P, ROLE_PERMISSIONS  # noqa: E402
from app.routers import activity as activity_router  # noqa: E402
from app.services import activity_feed  # noqa: E402
from app.services.activity import ACTIONS  # noqa: E402


def at(h, m=0):
    """h:m India time on 1 Dec 2026, as Mongo returns it (naive UTC)."""
    return datetime(2026, 12, 1, h, m) - timedelta(hours=5, minutes=30)


PRIYA = {"_id": ObjectId(), "name": "Priya", "roles": ["data_entry"], "is_active": True}
RAHUL = {"_id": ObjectId(), "name": "Rahul", "roles": ["installation"], "is_active": True}
POOJA = {"_id": ObjectId(), "name": "Pooja", "roles": ["data_entry"], "is_active": True}
PENDING = {"_id": ObjectId(), "name": "Nobody", "roles": [], "is_active": True}
GONE = {"_id": ObjectId(), "name": "Old", "roles": ["admin"], "is_active": False}
USERS = [PRIYA, RAHUL, POOJA, PENDING, GONE]


def rec(action, user, h, m=0, customer="Ravindra Chavan", cid="c1", detail=None):
    return {"_id": ObjectId(), "at": at(h, m), "day": "2026-12-01", "action": action,
            "user_id": str(user["_id"]) if user else None, "user_name": user["name"] if user else None,
            "customer_id": cid, "customer_name": customer, "detail": detail or {}}


class DescribeTest(unittest.TestCase):
    def test_every_action_has_a_category_and_words(self):
        for action in ACTIONS:
            out = activity_feed.describe({"action": action, "detail": {}})
            self.assertTrue(out["verb"], action)
            cat = activity_feed.ACTION_CATEGORY.get(action, "acc")
            self.assertIn(cat, activity_feed.CATEGORIES)

    def test_customer_edit_shows_old_and_new_and_hides_derived(self):
        out = activity_feed.describe(rec("customer_updated", PRIYA, 10, detail={"changes": {
            "CONSUMER_ADDRESS": {"from": None, "to": "Plot 14, Jalna"},
            "SYSTEM_COST": {"from": 150000, "to": 195000},
            "SUBSIDY_APP_DATE": {"from": None, "to": "2026-11-30"},
            "CONSUMER_AADHAR": {"from": None, "to": "123456789012"},
            "TOTAL_PANEL_CAPACITY": {"from": 3300, "to": 3850},
            "REGISTERED_DATE": {"from": "2026-12-01", "to": "2026-11-30"},
        }}))
        rows = {r["label"]: (r["from"], r["to"]) for r in out["changes"]}
        self.assertEqual(rows["Address"], ("—", "Plot 14, Jalna"))
        self.assertEqual(rows["System Cost"], ("₹1,50,000", "₹1,95,000"))
        self.assertEqual(rows["Subsidy Portal Application Date"], ("—", "30-11-2026"))
        self.assertEqual(rows["Aadhaar Number"], ("—", "xxxx xxxx 9012"))  # never the whole number
        self.assertNotIn("Total Panel Capacity", rows)
        self.assertNotIn("Registered Date", rows)
        self.assertEqual(out["subject"], "Ravindra Chavan")

    def test_old_edit_records_list_field_names(self):
        out = activity_feed.describe(rec("customer_updated", PRIYA, 10,
                                         detail={"fields": ["CONSUMER_ADDRESS", "REGISTERED_DATE"]}))
        self.assertEqual(out["changes"], [])
        self.assertEqual(out["note"], "Changed: Address")

    def test_steps_show_status_date_and_worker(self):
        out = activity_feed.describe(rec("steps_changed", RAHUL, 11, detail={
            "done": ["panels"], "undone": ["structure"],
            "steps": {
                "panels": {"from": {"status": "pending"},
                           "to": {"status": "done", "completed_date": "2026-12-01", "performed_by": "Manoj Agone"}},
                "structure": {"from": {"status": "done", "completed_date": "2026-11-30"}, "to": {"status": "pending"}},
            }}))
        rows = {r["label"]: (r["from"], r["to"]) for r in out["changes"]}
        self.assertEqual(rows["Solar Panel Installation"], ("Pending", "Done · 01-12-2026 · Manoj Agone"))
        self.assertEqual(rows["Solar Structure"], ("Done · 30-11-2026", "Pending"))

    def test_payments_list_each_entry_added_and_removed(self):
        out = activity_feed.describe(rec("payment_saved", PRIYA, 12, detail={
            "added": [{"amount": 40000, "date": "2026-12-01", "mode": "online"}],
            "removed": [{"amount": 5000, "date": "2026-11-20", "mode": "cash"}],
            "added_count": 1, "added_amount": 40000, "removed_count": 1, "removed_amount": 5000}))
        self.assertEqual(out["changes"], [
            {"label": "Payment added", "from": "—", "to": "₹40,000 · Online · 01-12-2026"},
            {"label": "Payment removed", "from": "₹5,000 · Cash · 20-11-2026", "to": "—"},
        ])

    def test_quotation_and_user_access_name_their_subject(self):
        q = activity_feed.describe(rec("quotation_created", PRIYA, 9, customer=None, cid=None,
                                       detail={"name": "Deepak Kale", "kw": 3, "total": 185000}))
        self.assertEqual((q["subject"], q["note"]), ("Deepak Kale", "3 kW · ₹1,85,000"))
        u = activity_feed.describe(rec("user_access_changed", PRIYA, 9, customer=None, cid=None, detail={
            "target": "Sagar", "changes": {"roles": {"from": [], "to": ["data_entry"]}}}))
        self.assertEqual(u["subject"], "Sagar")
        self.assertEqual(u["changes"], [{"label": "Roles", "from": "—", "to": "Data Entry"}])


class BuildFeedTest(unittest.TestCase):
    def setUp(self):
        self.acts = [
            rec("login", PRIYA, 9, 20, customer=None, cid=None),
            rec("customer_created", PRIYA, 11, 50, customer="Yogesh Pawar", cid="c2"),
            rec("customer_updated", PRIYA, 16, 10, detail={"changes": {"PIN_CODE": {"from": None, "to": "431203"}}}),
            rec("steps_changed", RAHUL, 17, 15, detail={"done": ["panels", "inverter"], "undone": ["structure"],
                                                        "steps": {}}),
            rec("payment_saved", RAHUL, 18, 0, detail={"added": [], "added_count": 2, "added_amount": 65000,
                                                       "removed_count": 0}),
            rec("customer_signed", None, 12, customer="Kiran Jadhav", cid="c3"),
            rec("login", POOJA, 10, customer=None, cid=None),
        ]
        self.feed = activity_feed.build_feed(self.acts, USERS, {"c2": {"SOLAR_CAPACITY": 5.0, "DEALER_NAME": "Sai Solar"}})

    def test_entries_newest_first_with_india_time(self):
        times = [e["time"] for e in self.feed["entries"]]
        self.assertEqual(times[0], "6:00 PM")
        self.assertEqual(times[-1], "9:20 AM")
        new = next(e for e in self.feed["entries"] if e["action"] == "customer_created")
        self.assertEqual(new["note"], "5 kW · Dealer: Sai Solar")
        signed = next(e for e in self.feed["entries"] if e["action"] == "customer_signed")
        self.assertEqual(signed["who"], "The customer")

    def test_summary_tiles(self):
        s = self.feed["summary"]
        self.assertEqual(s["changes"], 5)            # sign-ins are not changes
        self.assertEqual(s["people_working"], 2)     # Priya, Rahul (the customer has no user)
        self.assertEqual(s["customers_touched"], 3)  # c1, c2, c3
        self.assertEqual(s["new_customers"], 1)
        self.assertEqual((s["steps_done"], s["steps_undone"]), (2, 1))
        self.assertEqual((s["payments_amount"], s["payments_count"]), (65000, 2))
        cats = {c["id"]: c["count"] for c in self.feed["categories"]}
        self.assertEqual((cats["login"], cats["reg"], cats["pay"]), (2, 1, 1))

    def test_people_cards_include_idle_staff_not_pending_or_inactive(self):
        people = {p["name"]: p for p in self.feed["people"]}
        self.assertEqual(set(people), {"Priya", "Rahul", "Pooja"})
        self.assertEqual(people["Priya"]["count"], 2)
        self.assertEqual((people["Priya"]["first"], people["Priya"]["last"]), ("11:50 AM", "4:10 PM"))
        self.assertEqual(people["Priya"]["summary"], "1 new customer · 1 edit")
        self.assertEqual(people["Pooja"]["summary"], "Signed in, no changes")
        self.assertEqual(self.feed["people"][0]["name"], "Priya")  # busiest first (tie → name)

    def test_someone_in_the_log_without_access_still_gets_a_card(self):
        feed = activity_feed.build_feed([rec("account_created", PENDING, 9, customer=None, cid=None)], USERS)
        card = next(p for p in feed["people"] if p["name"] == "Nobody")
        self.assertEqual((card["count"], card["role"]), (1, "No access yet"))


class PermissionTest(unittest.TestCase):
    def test_only_admin_sees_activity(self):
        for role, perms in ROLE_PERMISSIONS.items():
            self.assertEqual(P.ACTIVITY_VIEW in perms, role == "admin", role)


# ── Endpoint over mongomock ───────────────────────────────────────────────────

class _Cursor:
    def __init__(self, cursor):
        self.c = cursor

    def sort(self, *a, **k):
        self.c = self.c.sort(*a, **k)
        return self

    def limit(self, n):
        self.c = self.c.limit(n)
        return self

    def __aiter__(self):
        self._it = iter(list(self.c))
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


class _DB:
    def __init__(self):
        self.sync = mongomock.MongoClient()["t"]

    def __getattr__(self, name):
        return _Coll(self.sync[name])


@unittest.skipIf(mongomock is None, "pip install mongomock")
class EndpointTest(unittest.TestCase):
    def setUp(self):
        self.db = _DB()
        self.db.sync.users.insert_many([dict(u) for u in USERS])
        cid = ObjectId()
        self.db.sync.customers.insert_one({"_id": cid, "CONSUMER_NAME": "Yogesh", "SOLAR_CAPACITY": 3.0,
                                           "INSTALLATION_DISTRICT": "Jalna"})
        self.db.sync.activity_log.insert_many([
            rec("customer_created", PRIYA, 11, customer="Yogesh", cid=str(cid)),
            {**rec("customer_updated", PRIYA, 12), "day": "2026-11-30"},  # another day
        ])
        p = mock.patch.object(activity_router, "get_db", return_value=self.db)
        p.start()
        self.addCleanup(p.stop)

    def call(self, day=None):
        return asyncio.run(activity_router.day_activity(day=day, user={"_id": ObjectId(), "roles": ["admin"]}))

    def test_answers_one_day(self):
        data = self.call("2026-12-01")["data"]
        self.assertEqual([e["action"] for e in data["entries"]], ["customer_created"])
        self.assertEqual(data["entries"][0]["note"], "3 kW · Jalna")
        self.assertEqual(data["date"], "2026-12-01")
        self.assertFalse(data["truncated"])
        self.assertNotIn("password_hash", str(data))

    def test_bad_date_is_422(self):
        with self.assertRaises(HTTPException) as e:
            self.call("01-12-2026")
        self.assertEqual(e.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()
