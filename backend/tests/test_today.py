"""
Today page: which team list each customer lands on, what blocks them, and
what each role is allowed to see. Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_today.py" -v
"""
import os
import sys
import unittest
from datetime import date

from bson import ObjectId

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from app.core import database  # noqa: E402
from app.models.installation import INSTALLATION_STEPS  # noqa: E402
from app.routers import today as today_router  # noqa: E402
from app.routers.today import WIRING_KEYS, build_today  # noqa: E402

TODAY = date(2026, 11, 29)
WIRING = list(WIRING_KEYS)
PANEL = ("panel", "Waaree", "550")
INVERTER = ("inverter", "Growatt", "3 kW")


def steps(done):
    """done: {step_key: "YYYY-MM-DD"}."""
    return [{"key": s["key"], "status": "done" if s["key"] in done else "pending",
             "completed_date": done.get(s["key"]), "performed_by": None} for s in INSTALLATION_STEPS]


def on(day, *keys):
    return {k: day for k in keys}


def customer(name, done=None, received=0, cost=180_000, kw=3, **extra):
    doc = {
        "_id": ObjectId(), "CONSUMER_NAME": name, "CONSUMER_PHONE": "9876543210",
        "DEALER_NAME": "Sai Solar", "INSTALLATION_CITY": "Paithan",
        "INSTALLATION_DISTRICT": "Chhatrapati Sambhajinagar", "SOLAR_CAPACITY": kw,
        "PANEL_COMPANY": "Waaree", "PANEL_WATT": 550, "NO_OF_PANEL": 6,
        "INVERTER_MAKE": "Growatt", "INVERTER_CAPACITY": 3,
        "SYSTEM_COST": cost, "received_payments": [{"amount": received}] if received else [],
        "installation_steps": steps(done or {}), "CONSUMER_APP_DATE": "2026-11-20",
    }
    doc.update(extra)
    return doc


# 3 kW at ₹1,80,000: subsidy 78,000 → their own share is 1,02,000.
PAID = 102_000
SITE_DONE = {**on("2026-11-20", "structure", "cement_grouting", "painting", *WIRING, "inverter")}


def board(customers, stock=None, money=True, order=True):
    stock = {PANEL: 100, INVERTER: 100} if stock is None else stock
    return build_today(customers, stock, TODAY, show_money=money, show_order=order)


def jobs_of(data, name):
    ids = {cid for cid, p in data["customers"].items() if p["name"] == name}
    return sorted(job for job, rows in data["jobs"].items() if any(r["id"] in ids for r in rows))


def row_of(data, job, name):
    return next(r for r in data["jobs"][job] if data["customers"][r["id"]]["name"] == name)


class PlacementTest(unittest.TestCase):
    def test_each_stage_lands_on_the_right_lists(self):
        d = board([
            customer("New"),
            customer("Structure up", on("2026-11-27", "structure")),
            customer("Wired", on("2026-11-25", "structure", "cement_grouting", "painting", *WIRING), received=PAID),
            customer("Panels next", SITE_DONE, received=PAID),
            customer("Installed", {**SITE_DONE, "panels": "2026-11-26"}, received=PAID),
            customer("Docs in", {**SITE_DONE, **on("2026-11-26", "panels", "dcr_ready", "rts_upload", "document_upload")}),
            customer("Meter in", {**SITE_DONE, **on("2026-11-26", "panels", "dcr_ready", "rts_upload",
                                                     "document_upload", "net_meter")}),
            customer("Finished", {s["key"]: "2026-11-01" for s in INSTALLATION_STEPS}),
        ])
        self.assertEqual(jobs_of(d, "New"), ["structure"])
        # Grouting, colour and wiring can all start once the structure is up.
        self.assertEqual(jobs_of(d, "Structure up"), ["grouting", "inverter", "painting", "panels", "wiring"])
        self.assertFalse(row_of(d, "panels", "Structure up")["ready"])
        self.assertEqual(jobs_of(d, "Wired"), ["inverter", "panels"])
        self.assertEqual(row_of(d, "inverter", "Wired")["actions"], ["inverter"])
        self.assertEqual(jobs_of(d, "Panels next"), ["panels"])
        self.assertEqual(jobs_of(d, "Installed"), ["office"])
        self.assertEqual(row_of(d, "office", "Installed")["actions"], ["dcr_ready"])
        self.assertEqual(jobs_of(d, "Docs in"), ["net_meter"])
        self.assertEqual(jobs_of(d, "Meter in"), ["subsidy"])
        self.assertEqual(jobs_of(d, "Finished"), [])
        self.assertNotIn("Finished", [p["name"] for p in d["customers"].values()])

    def test_wait_and_late(self):
        d = board([customer("A", on("2026-11-20", "structure")), customer("B", on("2026-11-27", "structure"))])
        rows = d["jobs"]["grouting"]
        # Longest waiting first; red after 7 days.
        self.assertEqual([(d["customers"][r["id"]]["name"], r["wait"], r["late"]) for r in rows],
                         [("A", 9, True), ("B", 2, False)])
        self.assertEqual(d["customers"][rows[0]["id"]]["day"], 9)

    def test_stuck_after_ten_idle_days(self):
        d = board([
            customer("Idle", on("2026-11-10", "structure", "cement_grouting")),
            customer("Busy", on("2026-11-25", "structure")),
            customer("Waiting subsidy", {s["key"]: "2026-09-01" for s in INSTALLATION_STEPS[:-1]}),
        ])
        self.assertEqual([d["customers"][r["id"]]["name"] for r in d["jobs"]["stuck"]], ["Idle"])
        self.assertEqual(d["jobs"]["stuck"][0]["last_step"], "Cement Grouting")


class PanelsGateTest(unittest.TestCase):
    def test_panels_blocked_until_own_share_is_paid(self):
        d = board([customer("Short", SITE_DONE, received=PAID - 1), customer("Paid", SITE_DONE, received=PAID)])
        short, paid = row_of(d, "panels", "Short"), row_of(d, "panels", "Paid")
        self.assertFalse(short["ready"])
        self.assertEqual(short["actions"], [])
        self.assertIn("Collect ₹1 first", short["notes"][0]["text"])
        self.assertTrue(paid["ready"])
        self.assertEqual(paid["actions"], ["panels"])
        self.assertEqual([(c["due"], c["panels_next"]) for c in d["collect"]], [(1, True)])

    def test_panels_need_only_the_structure_payment_and_stock(self):
        d = board([customer("Structure only", on("2026-11-25", "structure"), received=PAID)],
                  stock={PANEL: 6, INVERTER: 0})
        r = row_of(d, "panels", "Structure only")
        self.assertEqual((r["ready"], r["actions"], r["since_what"]), (True, ["panels"], "since structure"))
        # Wiring / inverter left is only a reminder.
        self.assertEqual([n["text"] for n in r["notes"] if n["tone"] == "warn"],
                         ["Wiring not done yet", "Inverter not installed yet",
                          "Grouting not done yet", "Colour not done yet"])

    def test_panels_list_shows_what_is_still_missing(self):
        d = board([customer("No stock", on("2026-11-25", "structure"), received=PAID - 1)],
                  stock={PANEL: 0, INVERTER: 0})
        r = row_of(d, "panels", "No stock")
        self.assertEqual((r["ready"], r["actions"]), (False, []))
        self.assertEqual([n["text"] for n in r["notes"] if n["tone"] == "bad"],
                         ["Collect ₹1 first (their share ₹1,02,000, received ₹1,01,999)",
                          "Need 6 × Waaree · 550 W, 0 in stock"])

    def test_unpaid_customers_do_not_take_panel_stock(self):
        d = board([customer("Unpaid older", on("2026-11-01", "structure")),
                    customer("Paid newer", on("2026-11-25", "structure"), received=PAID)],
                  stock={PANEL: 6, INVERTER: 0})
        self.assertTrue(row_of(d, "panels", "Paid newer")["ready"])
        self.assertEqual(d["jobs"]["panels"][0]["id"], row_of(d, "panels", "Paid newer")["id"])   # ready first
        unpaid = row_of(d, "panels", "Unpaid older")
        self.assertIn("Need 6 × Waaree · 550 W, 0 in stock", [n["text"] for n in unpaid["notes"]])

    def test_grouting_and_colour_only_warn(self):
        done = {k: v for k, v in SITE_DONE.items() if k not in ("cement_grouting", "painting")}
        r = row_of(board([customer("No colour", done, received=PAID)]), "panels", "No colour")
        self.assertTrue(r["ready"])
        self.assertEqual([n["text"] for n in r["notes"] if n["tone"] == "warn"],
                         ["Grouting not done yet", "Colour not done yet"])

    def test_stock_goes_to_the_longest_waiting(self):
        older = on("2026-11-10", "structure")
        d = board([customer("Newer", SITE_DONE, received=PAID), customer("Older", older, received=PAID)],
                  stock={PANEL: 8, INVERTER: 0})
        self.assertTrue(row_of(d, "panels", "Older")["ready"])
        newer = row_of(d, "panels", "Newer")
        self.assertFalse(newer["ready"])
        self.assertEqual(newer["notes"][0]["text"], "Need 6 × Waaree · 550 W, 2 in stock")

    def test_inverter_needs_stock_but_wiring_does_not(self):
        d = board([
            customer("Both left", on("2026-11-25", "structure")),
            customer("Inverter left", on("2026-11-25", "structure", *WIRING)),
        ], stock={PANEL: 0, INVERTER: 0})
        wiring = row_of(d, "wiring", "Both left")
        self.assertEqual((wiring["ready"], wiring["actions"], wiring["notes"]), (True, ["group:wiring"], []))
        self.assertNotIn("Inverter left", [d["customers"][r["id"]]["name"] for r in d["jobs"]["wiring"]])
        for name in ("Both left", "Inverter left"):
            inv = row_of(d, "inverter", name)
            self.assertEqual((inv["ready"], inv["actions"]), (False, []))
            self.assertIn("No Growatt · 3 kW inverter in stock", [n["text"] for n in inv["notes"]])

    def test_inverter_stock_goes_to_the_longest_waiting(self):
        d = board([
            customer("Newer", on("2026-11-25", "structure")),
            customer("Older", on("2026-11-10", "structure", *WIRING)),
        ], stock={PANEL: 0, INVERTER: 1})
        older, newer = row_of(d, "inverter", "Older"), row_of(d, "inverter", "Newer")
        self.assertEqual((older["ready"], older["actions"]), (True, ["inverter"]))
        self.assertEqual(older["notes"][0], {"tone": "ok", "text": "Growatt · 3 kW in stock"})
        self.assertFalse(newer["ready"])
        self.assertEqual(d["jobs"]["inverter"][0]["id"], older["id"])   # ready first

    def test_inverter_without_make_can_still_be_ticked(self):
        r = row_of(board([customer("No make", on("2026-11-25", "structure"), INVERTER_MAKE=None)]),
                   "inverter", "No make")
        self.assertEqual((r["ready"], r["actions"]), (True, ["inverter"]))
        self.assertEqual(r["notes"][0]["text"], "Inverter make not set")

    def test_left_lists_the_work_still_to_do(self):
        d = board([
            customer("Structure up", on("2026-11-25", "structure")),
            customer("Panels next", SITE_DONE),
            customer("Meter in", {s["key"]: "2026-11-01" for s in INSTALLATION_STEPS[:-1]}),
        ])
        left = {p["name"]: p["left"] for p in d["customers"].values()}
        self.assertEqual(left["Structure up"], ["Colour", "Grouting", "Wiring", "Inverter", "Panels",
                                                "DCR", "RTS", "Documents", "Net meter"])
        self.assertEqual(left["Panels next"], ["Panels", "DCR", "RTS", "Documents", "Net meter"])
        self.assertEqual(left["Meter in"], [])

    def test_order_counts_everyone_whose_structure_is_up(self):
        d = board([customer("A", on("2026-11-25", "structure")), customer("B", on("2026-11-25", "structure")),
                   customer("Not started")], stock={PANEL: 4, INVERTER: 2})
        self.assertEqual([(o["label"], o["need"], o["in_stock"], o["order"]) for o in d["order"]],
                         [("Waaree · 550 W", 12, 4, 8)])


class RoleTest(unittest.TestCase):
    def test_installation_team_sees_no_money(self):
        d = board([customer("Short", SITE_DONE, received=10_000),
                   customer("Meter in", {s["key"]: "2026-11-01" for s in INSTALLATION_STEPS[:-1]})],
                  money=False, order=False)
        self.assertNotIn("collect", d)
        self.assertNotIn("order", d)
        self.assertEqual(row_of(d, "panels", "Short")["notes"][0]["text"], "Waiting for office to clear payment")
        self.assertNotIn("₹", str(d))
        self.assertTrue(row_of(d, "panels", "Short")["notes"])


@unittest.skipIf(mongomock is None, "pip install mongomock")
class EndpointTest(unittest.TestCase):
    def setUp(self):
        from test_new_customer_focus import _Coll
        from test_permissions import make_user
        self.raw = mongomock.MongoClient().db

        class Coll(_Coll):
            async def insert_one(self, doc):
                return self.c.insert_one(doc)

            async def delete_one(self, q):
                return self.c.delete_one(q)

        database.db = type("DB", (), {
            "customers": Coll(self.raw.customers), "inventory": Coll(self.raw.inventory),
            "plan_items": Coll(self.raw.plan_items), "catalog_items": Coll(self.raw.catalog_items),
        })()
        self.make_user = make_user

    def call(self, *roles):
        from test_permissions import run
        return run(today_router.today_board(user=self.make_user(*roles)))["data"]

    def test_leaves_out_on_hold_and_imported_old(self):
        self.raw.customers.insert_many([
            customer("Active"),
            customer("Held", on_hold={"reason": "x"}),
            customer("Imported old", {s["key"]: "2026-01-01" for s in INSTALLATION_STEPS[:-1]},
                     customer_category="old", import_batch="b1"),
        ])
        d = self.call("admin")
        self.assertEqual([p["name"] for p in d["customers"].values()], ["Active"])
        self.assertEqual(d["on_hold"], 1)
        self.assertIn("collect", d)
        self.assertNotIn("collect", self.call("documents", "installation"))

    def test_admin_only(self):
        from app.core.permissions import P, has_perm
        self.assertTrue(has_perm(self.make_user("admin"), P.TODAY_VIEW))
        for role in ("installation", "data_entry", "documents"):
            self.assertFalse(has_perm(self.make_user(role), P.TODAY_VIEW), role)

    def test_uses_stock_on_hand(self):
        self.raw.inventory.insert_one({"category": "panel", "company": "Waaree", "spec": "550", "stock": 10})
        self.raw.customers.insert_many([
            customer("Panels next", SITE_DONE, received=PAID),
            customer("Installed", {**SITE_DONE, "panels": "2026-11-26"}),   # used 6 of the 10
        ])
        r = self.call("admin")["jobs"]["panels"][0]
        self.assertFalse(r["ready"])
        self.assertEqual(r["notes"][0]["text"], "Need 6 × Waaree · 550 W, 4 in stock")


    def test_paid_registered_and_workers(self):
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Sonu Jadhav", "phone": "9000000001"})
        self.raw.customers.insert_many([
            customer("Paid", received=5_000),
            customer("Unpaid", CONSUMER_APP_DATE=None, created_at="2026-11-25T10:00:00+00:00"),
        ])
        d = self.call("admin")
        by_name = {p["name"]: p for p in d["customers"].values()}
        self.assertTrue(by_name["Paid"]["paid"])
        self.assertEqual(by_name["Paid"]["received"], 5_000)
        self.assertFalse(by_name["Unpaid"]["paid"])
        self.assertEqual(by_name["Unpaid"]["registered"], "2026-11-25")
        self.assertIn("Sonu Jadhav", d["workers"]["grouting"])
        self.assertEqual(set(d["workers"]), {"structure", "grouting", "painting", "wiring", "inverter", "panels"})
        self.assertEqual(d["worker_phones"], {"Sonu Jadhav": "9000000001"})

    def test_assign_worker(self):
        from fastapi import HTTPException
        from test_permissions import run
        cid = str(self.raw.customers.insert_one(customer("Asha")).inserted_id)
        admin = self.make_user("admin")
        worker = today_router.job_workers()["structure"][0]

        def assign(job, name):
            body = today_router.AssignBody(customer_id=cid, job=job, worker=name)
            return run(today_router.assign_worker(body, user=admin))

        assign("structure", worker)
        p = next(iter(self.call("admin")["customers"].values()))
        self.assertEqual(p["assigned"], {"structure": worker})
        for job, name, code in (("structure", "Nobody", 422), ("office", worker, 400)):
            with self.assertRaises(HTTPException) as ctx:
                assign(job, name)
            self.assertEqual(ctx.exception.status_code, code)
        assign("structure", None)
        p = next(iter(self.call("admin")["customers"].values()))
        self.assertEqual(p["assigned"], {})


@unittest.skipIf(mongomock is None, "pip install mongomock")
class PlanTest(EndpointTest):
    """Phase 2: day plans per team."""

    def setUp(self):
        super().setUp()
        from app.core.localtime import local_today
        from datetime import timedelta
        self.today = local_today()
        self.tomorrow = (self.today + timedelta(days=1)).isoformat()
        self.yesterday = (self.today - timedelta(days=1)).isoformat()
        self.admin = self.make_user("admin")

    def r(self, coro):
        from test_permissions import run
        return run(coro)

    def add(self, cid, job="structure", actions=("structure",), day=None):
        from app.models.work_plan import PlanItemCreate
        body = PlanItemCreate(date=day or self.tomorrow, customer_id=cid, job=job, actions=list(actions))
        return self.r(today_router.add_plan_item(body, user=self.admin))["data"]["id"]

    def plan(self, day=None):
        return self.r(today_router.get_plan(date_=day or self.tomorrow, _=None))["data"]["items"]

    def result(self, item_id, status, reason=None):
        from app.models.work_plan import PlanResult
        return self.r(today_router.set_plan_result(item_id, PlanResult(status=status, reason=reason), user=self.admin))["data"]

    def steps_of(self, cid):
        c = self.raw.customers.find_one({"_id": ObjectId(cid)})
        return {s["key"]: s for s in c["installation_steps"]}

    def insert(self, *a, **kw):
        return str(self.raw.customers.insert_one(customer(*a, **kw)).inserted_id)

    def test_plan_then_today_row_says_planned(self):
        cid = self.insert("New")
        self.add(cid)
        items = self.plan()
        self.assertEqual([(i["team"], i["what"], i["status"], i["customer"]["name"]) for i in items],
                         [("structure", "Structure", "planned", "New")])
        row = self.call("admin")["jobs"]["structure"][0]
        self.assertEqual(row["planned"]["date"], self.tomorrow)

    def test_rules_for_adding(self):
        from fastapi import HTTPException
        cid = self.insert("New")
        self.add(cid)
        with self.assertRaises(HTTPException) as e:
            self.add(cid)                                   # twice
        self.assertEqual(e.exception.status_code, 409)
        with self.assertRaises(HTTPException) as e:
            self.add(cid, day=self.yesterday)               # the past
        self.assertEqual(e.exception.status_code, 400)
        with self.assertRaises(HTTPException) as e:
            self.add(cid, job="structure", actions=["panels"])   # wrong step for the job
        self.assertEqual(e.exception.status_code, 400)

    def test_done_ticks_the_checklist_and_undo_puts_it_back(self):
        cid = self.insert("New")
        item = self.add(cid)
        out = self.result(item, "done")
        self.assertEqual(out["status"], "done")
        s = self.steps_of(cid)["structure"]
        self.assertEqual((s["status"], s["completed_date"]), ("done", self.today.isoformat()))
        self.assertEqual(self.call("admin")["jobs"]["structure"], [])
        self.result(item, "planned")
        self.assertEqual(self.steps_of(cid)["structure"]["status"], "pending")

    def test_wiring_done_ticks_the_whole_group(self):
        cid = self.insert("Up", on("2026-11-20", "structure"))
        item = self.add(cid, job="wiring", actions=["group:wiring"])
        self.result(item, "done")
        s = self.steps_of(cid)
        self.assertTrue(all(s[k]["status"] == "done" for k in WIRING))
        self.assertEqual(s["inverter"]["status"], "pending")

    def test_inverter_is_its_own_job_for_the_fitting_team(self):
        from fastapi import HTTPException
        cid = self.insert("Up", on("2026-11-20", "structure"))
        with self.assertRaises(HTTPException) as e:
            self.add(cid, job="wiring", actions=["group:wiring", "inverter"])
        self.assertEqual(e.exception.status_code, 400)
        self.add(cid, job="wiring", actions=["group:wiring"])
        item = self.add(cid, job="inverter", actions=["inverter"])
        self.assertEqual(sorted(i["team"] for i in self.plan()), ["fitting", "fitting"])
        self.result(item, "done")
        self.assertEqual(self.steps_of(cid)["inverter"]["status"], "done")

    def test_missed_and_not_marked(self):
        cid = self.insert("New")
        item = self.add(cid)
        self.result(item, "missed", "Customer not home")
        row = self.call("admin")["jobs"]["structure"][0]
        self.assertEqual(row["missed"], {"date": self.tomorrow, "reason": "Customer not home"})
        # An item left open after its day counts as missed.
        other = self.insert("Other")
        self.raw.plan_items.insert_one({"date": self.yesterday, "team": "structure", "customer_id": other,
                                        "job": "structure", "actions": ["structure"], "order": 0, "status": "planned"})
        self.assertEqual([(i["status"], i["reason"]) for i in self.plan(self.yesterday)], [("missed", "Not marked")])

    def test_ticked_elsewhere_counts_as_done(self):
        cid = self.insert("New")
        self.add(cid)
        self.raw.customers.update_one({"_id": ObjectId(cid)}, {"$set": {"installation_steps": steps({"structure": "2026-11-29"})}})
        self.assertEqual(self.plan()[0]["status"], "done")

    def test_review(self):
        a, b = self.insert("A"), self.insert("B")
        for cid, status in ((a, "done"), (b, "missed")):
            self.raw.plan_items.insert_one({"date": self.yesterday, "team": "structure", "customer_id": cid,
                                            "job": "structure", "actions": ["structure"], "order": 0,
                                            "status": status, "reason": "Rain / weather" if status == "missed" else None})
        d = self.r(today_router.review(date_=self.yesterday, _=None))["data"]
        team = next(t for t in d["teams"] if t["key"] == "structure")
        self.assertEqual((team["planned"], team["done"], [m["name"] for m in team["missed"]]), (2, 1, ["B"]))
        self.assertEqual(d["reasons"], [{"reason": "Rain / weather", "count": 1}])
        self.assertEqual((d["week"]["planned"], d["week"]["done"]), (2, 1))

    def test_installation_team_cannot_plan(self):
        from app.core.permissions import P, has_perm
        self.assertFalse(has_perm(self.make_user("installation"), P.TODAY_VIEW))


if __name__ == "__main__":
    unittest.main()


def splice(board_data, part):
    """What the page does with a customer slice (TodayPage.jsx applySlice):
    drop the customer's old rows and put the fresh ones at their position."""
    import copy
    out = copy.deepcopy(board_data)
    cid = part["id"]
    if part["customer"] is None:
        out["customers"].pop(cid, None)
    else:
        out["customers"][cid] = part["customer"]
    for job, rows in out["jobs"].items():
        rows[:] = [r for r in rows if r["id"] != cid]
        hit = part["jobs"].get(job)
        if hit:
            rows.insert(hit["at"], hit["row"])
    if "collect" in part:
        out["collect"] = [r for r in out["collect"] if r["id"] != cid]
        if part["collect"]:
            out["collect"].insert(part["collect"]["at"], part["collect"]["row"])
    return out


class CustomerSliceTest(unittest.TestCase):
    """A change that isn't a stock step touches only that customer's rows, so
    splicing their slice into the old board gives exactly the new board."""

    def people(self):
        tight = {PANEL: 12, INVERTER: 1}   # stock for the first in the queue only
        return tight, [
            customer("Asha", on("2026-11-01", "structure"), received=PAID),
            customer("Bhim", on("2026-11-05", "structure", *WIRING)),
            customer("Chetan", on("2026-11-10", "structure", "painting"), received=PAID),
            customer("Dev", {**SITE_DONE, **on("2026-11-21", "panels", "dcr_ready")}),
            customer("Esha"),
        ]

    def check(self, name, add_done):
        stock, people = self.people()
        before = board(people, stock)
        target = next(c for c in people if c["CONSUMER_NAME"] == name)
        done = {s["key"]: s["completed_date"] for s in target["installation_steps"] if s["status"] == "done"}
        target["installation_steps"] = steps({**done, **add_done})
        after = board(people, stock)
        part = today_router.customer_slice(after, str(target["_id"]))
        self.assertEqual(splice(before, part), after)

    def test_non_stock_steps_splice_exactly(self):
        self.check("Bhim", on("2026-11-28", "painting"))
        self.check("Asha", on("2026-11-28", *WIRING))            # changes Asha's panel notes too
        self.check("Chetan", on("2026-11-28", "cement_grouting"))
        self.check("Dev", on("2026-11-28", "rts_upload"))
        self.check("Dev", on("2026-11-28", "rts_upload", "document_upload", "net_meter", "subsidy_received"))

    def test_stock_steps_are_the_ones_that_move_others(self):
        self.assertEqual(set(today_router.STOCK_STEPS), {"structure", "inverter", "panels"})
        stock, people = self.people()
        before = board(people, stock)
        asha = people[0]
        asha["installation_steps"] = steps(on("2026-11-01", "structure", "inverter"))
        after = board(people, stock)
        # Asha no longer queues for an inverter, so Bhim (behind her) now gets
        # the one in stock: someone else's row changed, a slice would be wrong.
        self.assertNotEqual(splice(before, today_router.customer_slice(after, str(asha["_id"]))), after)
