"""Worker payments: what a job pays, who earned it, and the entries.

Run from backend/: python -m unittest tests.test_worker_payments (needs mongomock).
"""
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import os  # noqa: E402

os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

from fastapi import HTTPException  # noqa: E402
from pydantic import ValidationError  # noqa: E402

from app.core import database  # noqa: E402
from app.models.work_rules import WIRING_KEYS  # noqa: E402
from app.models.worker_pay import (  # noqa: E402
    DEFAULT_RATES, GattuIn, OpeningIn, WorkerPaymentIn, WorkerPaySettingsIn, job_pay,
)
from app.routers import worker_payments as wp  # noqa: E402
from app.services import activity_feed, catalog_usage  # noqa: E402
from test_catalog_edit import _Async, mongomock  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


class RatesTest(unittest.TestCase):
    def pay(self, job, **c):
        return job_pay(job, c, DEFAULT_RATES)[0]

    def test_the_agreed_rates(self):
        self.assertEqual(self.pay("structure", SOLAR_CAPACITY=3.3), 3300)
        self.assertEqual(self.pay("colour", SOLAR_CAPACITY=3), 800)
        self.assertEqual(self.pay("colour", SOLAR_CAPACITY=5), 1333)
        self.assertEqual(self.pay("gattu"), 2200)
        self.assertEqual(self.pay("gattu", gattu_count=6), 3300)
        self.assertEqual(self.pay("wiring"), 3000)
        self.assertEqual(self.pay("panels", NO_OF_PANEL=4), 1000)
        self.assertEqual(self.pay("panels", NO_OF_PANEL=6), 1000)
        self.assertEqual(self.pay("panels", NO_OF_PANEL=8), 1300)

    def test_missing_size_is_not_zero(self):
        self.assertIsNone(self.pay("structure"))
        self.assertIsNone(self.pay("panels"))

    def test_bad_entries_are_refused(self):
        ok = {"worker_id": "x", "amount": 5, "date": "2026-12-01", "mode": "cash"}
        WorkerPaymentIn(**ok)
        for bad in ({"amount": 0}, {"amount": -5}, {"mode": "gold"}, {"date": ""}, {"date": "x"}):
            with self.assertRaises(ValidationError):
                WorkerPaymentIn(**{**ok, **bad})


def done(key, day="2027-01-05", by="Ramesh", **extra):
    return {"key": key, "status": "done", "completed_date": day, "performed_by": by, **extra}


@unittest.skipIf(mongomock is None, "pip install mongomock")
class AccountsTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        self.raw.worker_payments.create_index("client_key", unique=True,
                                              partialFilterExpression={"client_key": {"$type": "string"}})
        self.db = type("DB", (), {n: _Async(self.raw[n]) for n in
                                  ("customers", "catalog_items", "activity_log", "app_meta", "worker_payments")})()
        database.db = self.db
        # staff: someone without worker_payments:manage (no role has only :record for now)
        self.admin, self.staff = make_user("admin"), make_user("installation")
        self.ramesh, self.suresh = self.worker("Ramesh"), self.worker("Suresh")
        for name in ("app.models.installation.local_today",):
            p = mock.patch(name, return_value=__import__("datetime").date(2027, 1, 20))
            p.start()
            self.addCleanup(p.stop)

    def worker(self, name, **extra):
        return str(self.raw.catalog_items.insert_one(
            {"type": "worker", "value": name, "key": name.lower(), "active": True, **extra}).inserted_id)

    def site(self, *steps, **fields):
        return str(self.raw.customers.insert_one({
            "CONSUMER_NAME": "Patil", "SOLAR_CAPACITY": 3, "NO_OF_PANEL": 6,
            "installation_steps": list(steps), **fields}).inserted_id)

    def accounts(self, user=None):
        data = run(wp.list_accounts(user or self.admin))["data"]
        return data, {w["name"]: w for w in data["workers"]}

    def add(self, worker=None, amount=1000, date="2027-01-10", user=None, **kw):
        return run(wp.add_payment(WorkerPaymentIn(worker_id=worker or self.ramesh, amount=amount, date=date,
                                                  **{"mode": "cash", **kw}), user or self.staff))["data"]

    def refused(self, status, fn, *a, **k):
        with self.assertRaises(HTTPException) as e:
            fn(*a, **k)
        self.assertEqual(e.exception.status_code, status)
        return e.exception

    def test_earned_less_given_is_the_balance(self):
        self.site(done("structure"), done("cement_grouting"), done("panels", by="suresh"))
        self.add(amount=4000)
        self.add(self.suresh, amount=1500)
        _, w = self.accounts()
        self.assertEqual([w["Ramesh"][k] for k in ("earned", "given", "balance")], [5200, 4000, 1200])
        self.assertEqual(w["Suresh"]["balance"], -500)      # an advance
        run(wp.save_opening(self.ramesh, OpeningIn(amount=700), self.admin))
        self.assertEqual(self.accounts()[1]["Ramesh"]["balance"], 1900)

    def test_only_work_and_payments_from_the_start_date_count(self):
        self.site(done("structure", "2026-12-31"), done("painting", "2027-01-01"))
        self.add(amount=500, date="2026-12-30")
        a = run(wp.get_account(self.ramesh, self.staff))["data"]
        self.assertEqual((a["earned"], a["given"]), (800, 0))
        self.assertFalse(a["payments"][0]["counted"])

    def test_undated_tick_counts_on_the_indian_day_it_was_ticked(self):
        self.site(done("structure", None, ticked_at="2026-12-31T19:00:00+00:00"))   # 00:30 on 1 Jan in India
        self.site(done("structure", None, ticked_at="2026-12-31T17:00:00+00:00"))
        self.site(done("structure", None))
        self.assertEqual(self.accounts()[1]["Ramesh"]["earned"], 3000)

    def test_wiring_needs_the_whole_group_and_pays_the_wiring_worker(self):
        self.site(done("wiring"))
        self.assertEqual(self.accounts()[1]["Ramesh"]["earned"], 0)
        self.site(*[done(k, by="Ramesh" if k == "wiring" else "Suresh") for k in WIRING_KEYS],
                  done("inverter", by="Suresh"))
        _, w = self.accounts()
        self.assertEqual((w["Ramesh"]["earned"], w["Suresh"]["earned"]), (3000, 0))

    def test_work_nobody_can_be_paid_for_is_listed(self):
        self.site(done("structure", by=None), done("painting", by="Stranger"))
        self.site(done("structure"), SOLAR_CAPACITY=None)
        reasons = sorted(p["reason"] for p in self.accounts()[0]["problems"])
        self.assertEqual(reasons, ["No worker name", "Stranger is not on the Workers list", "System kW is not set"])

    def test_a_new_rate_leaves_earlier_work_alone(self):
        self.site(done("structure", "2027-01-05"))
        self.site(done("structure", "2027-01-15"))
        new = {**DEFAULT_RATES, "structure_per_kw": 1200}
        body = WorkerPaySettingsIn(start="2027-01-01", rates_from="2027-01-10", rates=new)
        saved = run(wp.save_settings(body, self.admin))["data"]
        self.assertEqual(self.accounts()[1]["Ramesh"]["earned"], 3000 + 3600)
        self.refused(409, lambda: run(wp.save_settings(body, self.admin)))      # an out-of-date window
        body.base = saved["updated_at"]
        run(wp.save_settings(body, self.admin))
        self.assertEqual(self.raw.app_meta.count_documents({}), 1)

    def test_opening_before_rates_still_lets_rates_be_saved(self):
        run(wp.save_opening(self.ramesh, OpeningIn(amount=700), self.admin))
        self.refused(409, lambda: run(wp.save_opening(self.ramesh, OpeningIn(amount=1), self.admin)))
        base = self.accounts()[0]["updated_at"]
        run(wp.save_settings(WorkerPaySettingsIn(start="2027-01-01", rates_from="2027-01-01",
                                                 rates=DEFAULT_RATES, base=base), self.admin))
        self.assertEqual(self.accounts()[1]["Ramesh"]["opening"], 700)

    def test_same_form_twice_is_one_payment_and_a_twin_is_asked_about(self):
        a = self.add(client_key="k1")
        self.assertEqual(self.add(client_key="k1")["id"], a["id"])
        e = self.refused(409, self.add, client_key="k2")
        self.assertEqual(e.extra["conflict"], "duplicate")
        self.add(client_key="k2", confirm_duplicate=True)
        self.assertEqual(self.raw.worker_payments.count_documents({}), 2)

    def test_edit_is_refused_over_someone_elses_change(self):
        p = self.add()
        def edit(base, amount):
            return run(wp.edit_payment(p["id"], WorkerPaymentIn(
                worker_id=self.ramesh, amount=amount, date="2027-01-10", mode="online", base=base), self.staff))
        edit(p["updated_at"], 1200)
        self.refused(409, edit, p["updated_at"], 1300)
        self.assertEqual(self.raw.worker_payments.find_one()["amount"], 1200)
        log = self.raw.activity_log.find_one({"action": "worker_payment_updated"})
        out = activity_feed.describe(log)
        self.assertEqual(out["subject"], "Ramesh")
        self.assertIn({"label": "Amount", "from": "₹1,000", "to": "₹1,200"}, out["changes"])
        self.assertIn({"label": "Mode", "from": "Cash", "to": "Online"}, out["changes"])

    def test_dates_and_workers_are_checked(self):
        self.refused(422, self.add, date="2027-01-21")
        self.refused(422, self.add, date="2019-12-31")
        self.refused(422, self.add, self.worker("Gone", active=False))
        self.refused(404, self.add, "nonsense")

    def test_only_admins_delete_change_rates_and_see_totals(self):
        self.assertNotIn("totals", self.accounts(self.staff)[0])
        self.assertIn("totals", self.accounts()[0])
        from app.main import app
        from test_permissions import _iter_api_routes
        need = {}
        for path, r in _iter_api_routes(app.routes):
            if "/worker-payments" in path:
                for m in r.methods:
                    need[(m, path.split("/worker-payments")[1])] = r.dependant.dependencies[0].call.__required_permissions__
        manage = {k for k, v in need.items() if v == (wp.MANAGE,)}
        self.assertEqual(manage, {("DELETE", "/{payment_id}"), ("PUT", "/settings"), ("PUT", "/opening/{worker_id}")})
        p = self.add()
        run(wp.delete_payment(p["id"], self.admin))
        self.assertEqual(self.raw.worker_payments.count_documents({}), 0)

    def test_site_card_and_gattu(self):
        cid = self.site(done("cement_grouting"))
        self.assertEqual(run(wp.get_site(cid, self.staff))["data"]["total"], 2200)
        d = run(wp.set_gattu(cid, GattuIn(count=6), self.staff))["data"]
        self.assertEqual((d["total"], d["jobs"][0]["worker_id"]), (3300, self.ramesh))
        self.refused(409, lambda: run(wp.set_gattu(cid, GattuIn(count=5), self.staff)))

    def test_a_worker_with_payments_cannot_be_deleted(self):
        self.add()
        item = self.raw.catalog_items.find_one({"value": "Ramesh"})
        u = run(catalog_usage.usage(self.db, item))
        self.assertFalse(u["can_delete"])
        self.assertIn("1 worker payment", u["delete_reason"])


if __name__ == "__main__":
    unittest.main()
