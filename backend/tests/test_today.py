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


def board(customers, money=True):
    return build_today(customers, TODAY, show_money=money)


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
        self.assertEqual(jobs_of(d, "Structure up"), ["grouting", "painting", "panels", "wiring"])
        self.assertEqual(row_of(d, "wiring", "Structure up")["actions"], ["group:wiring", "inverter"])
        self.assertFalse(row_of(d, "panels", "Structure up")["ready"])
        # Wiring & inverter is one list: the row stays until the inverter is in too.
        self.assertEqual(jobs_of(d, "Wired"), ["panels", "wiring"])
        self.assertEqual(row_of(d, "wiring", "Wired")["actions"], ["inverter"])
        self.assertEqual(jobs_of(d, "Panels next"), ["panels"])
        self.assertEqual(jobs_of(d, "Installed"), ["office"])
        # One button per pending office step: Documents ready first, then DCR, RTS.
        self.assertEqual(row_of(d, "office", "Installed")["actions"], ["document_upload", "dcr_ready", "rts_upload"])
        self.assertEqual(jobs_of(d, "Docs in"), ["net_meter"])
        self.assertEqual(jobs_of(d, "Meter in"), ["subsidy"])
        self.assertEqual(jobs_of(d, "Finished"), [])
        # Subsidy received within DONE_DAYS: on no list, kept for the Subsidy Done table.
        fin = next(p for p in d["customers"].values() if p["name"] == "Finished")
        self.assertEqual(fin["off"], {"kind": "finished", "date": "2026-11-01"})

    def test_finished_long_ago_is_left_out(self):
        d = board([customer("Old finish", {s["key"]: "2026-10-29" for s in INSTALLATION_STEPS}),
                   customer("Recent finish", {s["key"]: "2026-10-30" for s in INSTALLATION_STEPS})])
        self.assertEqual([p["name"] for p in d["customers"].values()], ["Recent finish"])   # 30 days back

    def test_office_row_stays_until_all_three_are_done(self):
        installed = {**SITE_DONE, "panels": "2026-11-26"}
        d = board([
            customer("Docs only", {**installed, "document_upload": "2026-11-27"}),
            customer("DCR + RTS", {**installed, **on("2026-11-27", "dcr_ready", "rts_upload")}),
            customer("All three", {**installed, **on("2026-11-27", "document_upload", "dcr_ready", "rts_upload")}),
        ])
        self.assertEqual(row_of(d, "office", "Docs only")["actions"], ["dcr_ready", "rts_upload"])
        self.assertEqual(row_of(d, "office", "DCR + RTS")["actions"], ["document_upload"])
        self.assertEqual(jobs_of(d, "Docs only"), ["office"])   # net meter waits for all three
        self.assertEqual(jobs_of(d, "DCR + RTS"), ["office"])
        self.assertEqual(jobs_of(d, "All three"), ["net_meter"])
        self.assertNotIn("office", d["workers"])   # nobody set to do Documents ready: no assigning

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
        self.assertEqual(short["actions"], ["panels"])   # not ready, still markable
        self.assertIn("Collect ₹1 first", short["notes"][0]["text"])
        self.assertTrue(paid["ready"])
        self.assertEqual(paid["actions"], ["panels"])

    def test_panels_need_only_the_structure_and_payment(self):
        d = board([customer("Structure only", on("2026-11-25", "structure"), received=PAID)])
        r = row_of(d, "panels", "Structure only")
        self.assertEqual((r["ready"], r["actions"], r["since_what"]), (True, ["panels"], "since structure"))
        # Wiring / inverter left is only a reminder.
        self.assertEqual([n["text"] for n in r["notes"] if n["tone"] == "warn"],
                         ["Wiring not done yet", "Inverter not installed yet",
                          "Grouting not done yet", "Colour not done yet"])

    def test_panels_list_shows_what_is_still_missing(self):
        d = board([customer("Short", on("2026-11-25", "structure"), received=PAID - 1)])
        r = row_of(d, "panels", "Short")
        self.assertEqual((r["ready"], r["actions"]), (False, ["panels"]))
        self.assertEqual([n["text"] for n in r["notes"] if n["tone"] == "bad"],
                         ["Collect ₹1 first (their share ₹1,02,000, received ₹1,01,999)"])

    def test_grouting_and_colour_only_warn(self):
        done = {k: v for k, v in SITE_DONE.items() if k not in ("cement_grouting", "painting")}
        r = row_of(board([customer("No colour", done, received=PAID)]), "panels", "No colour")
        self.assertTrue(r["ready"])
        self.assertEqual([n["text"] for n in r["notes"] if n["tone"] == "warn"],
                         ["Grouting not done yet", "Colour not done yet"])

    def test_wiring_and_inverter_share_one_row(self):
        d = board([customer("Both left", on("2026-11-25", "structure")),
                   customer("Inverter left", on("2026-11-25", "structure", *WIRING)),
                   customer("Wiring left", on("2026-11-25", "structure", "inverter")),
                   customer("Both in", on("2026-11-25", "structure", *WIRING, "inverter"))])
        r = row_of(d, "wiring", "Both left")
        self.assertEqual((r["ready"], r["actions"], r["notes"]), (True, ["group:wiring", "inverter"], []))
        r = row_of(d, "wiring", "Inverter left")
        self.assertEqual((r["actions"], [n["text"] for n in r["notes"]]), (["inverter"], ["Wiring done — inverter left"]))
        r = row_of(d, "wiring", "Wiring left")
        self.assertEqual((r["actions"], [n["text"] for n in r["notes"]]), (["group:wiring"], ["Inverter done — wiring left"]))
        self.assertNotIn("wiring", jobs_of(d, "Both in"))
        self.assertNotIn("inverter", d["jobs"])
        self.assertNotIn("in stock", str(d))

    def test_inverter_without_make_can_still_be_ticked(self):
        r = row_of(board([customer("No make", on("2026-11-25", "structure"), INVERTER_MAKE=None)]),
                   "wiring", "No make")
        self.assertEqual((r["ready"], r["actions"]), (True, ["group:wiring", "inverter"]))
        self.assertEqual(r["notes"][0]["text"], "Inverter make not set")

    def test_left_lists_the_work_still_to_do(self):
        d = board([
            customer("Structure up", on("2026-11-25", "structure")),
            customer("Panels next", SITE_DONE),
            customer("Meter in", {s["key"]: "2026-11-01" for s in INSTALLATION_STEPS[:-1]}),
        ])
        left = {p["name"]: p["left"] for p in d["customers"].values()}
        self.assertEqual(left["Structure up"], ["Colour", "Grouting", "Wiring", "Inverter", "Panels",
                                                "Documents", "DCR", "RTS", "Net meter"])
        self.assertEqual(left["Panels next"], ["Panels", "Documents", "DCR", "RTS", "Net meter"])
        self.assertEqual(left["Meter in"], [])


class DoneRecordTest(unittest.TestCase):
    def test_done_steps_with_date_and_worker(self):
        c = customer("Asha", {**on("2026-11-20", "structure", "painting"), **on("2026-11-21", *WIRING[:-1]),
                              "panels": None})
        by = {"structure": "Sonu", "painting": "Anil"}
        for s in c["installation_steps"]:
            s["performed_by"] = by.get(s["key"])
        d = board([c])
        done = next(iter(d["customers"].values()))["done"]
        # Wiring group: only once every member is done. A step ticked without a date keeps None.
        self.assertEqual(done, {"structure": ["2026-11-20", "Sonu"], "painting": ["2026-11-20", "Anil"],
                                "panels": [None]})
        c["installation_steps"] = steps({**on("2026-11-20", "structure"), **on("2026-11-21", WIRING[0]),
                                         **on("2026-11-23", *WIRING[1:])})
        c["installation_steps"][[s["key"] for s in INSTALLATION_STEPS].index(WIRING[0])]["performed_by"] = "Firoz"
        done = next(iter(board([c])["customers"].values()))["done"]
        self.assertEqual(done["wiring"], ["2026-11-23", "Firoz"])   # latest date, first worker

    def test_office_parts_are_separate(self):
        d = board([customer("Dev", {**SITE_DONE, **on("2026-11-26", "panels", "dcr_ready")})])
        done = next(iter(d["customers"].values()))["done"]
        self.assertIn("dcr", done)
        self.assertNotIn("documents", done)
        self.assertNotIn("rts", done)


class SiteLinkStatusTest(unittest.TestCase):
    def test_live_scoped_links_and_sent_parts(self):
        from datetime import datetime, timedelta, timezone
        t = datetime.now(timezone.utc)
        iso = lambda d: d.isoformat()   # stored as ISO text, like the site router writes
        now = iso(t)
        c = customer("Ravi", {**on("2026-11-20", "structure")})
        c["site"] = {
            "links": [
                {"token": "a", "worker": "Firoz", "scoped": True, "jobs": ["structure"],
                 "issued_at": now, "sent_at": now, "opened_at": now, "expires_at": iso(t + timedelta(days=30))},
                {"token": "b", "worker": "Vaibhav", "scoped": True, "jobs": ["wiring"],
                 "issued_at": now, "expires_at": iso(t - timedelta(days=1))},   # expired: left out
                {"token": "c", "worker": "Old", "issued_at": now, "expires_at": iso(t + timedelta(days=3))},  # unscoped
            ],
            "structure": {"sent_at": now, "worker": "Firoz"},
        }
        p = next(iter(board([c])["customers"].values()))
        self.assertEqual(set(p["links"]), {"Firoz"})
        self.assertTrue(p["links"]["Firoz"]["url"].endswith("/site/a"))
        self.assertEqual(p["links"]["Firoz"]["opened_at"], now)
        self.assertEqual(p["site_sent"], {"structure": [now, "Firoz"]})

    def test_nothing_without_links(self):
        p = next(iter(board([customer("Asha")])["customers"].values()))
        self.assertNotIn("links", p)
        self.assertNotIn("site_sent", p)


class RoleTest(unittest.TestCase):
    def test_installation_team_sees_no_money(self):
        d = board([customer("Short", SITE_DONE, received=10_000),
                   customer("Meter in", {s["key"]: "2026-11-01" for s in INSTALLATION_STEPS[:-1]})],
                  money=False)
        self.assertEqual(row_of(d, "panels", "Short")["notes"][0]["text"], "Waiting for office to clear payment")
        self.assertNotIn("₹", str(d))
        self.assertNotIn("balance", next(iter(d["customers"].values())))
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
            "catalog_items": Coll(self.raw.catalog_items),
        })()
        self.make_user = make_user

    def call(self, *roles):
        from test_permissions import run
        return run(today_router.today_board(user=self.make_user(*roles)))["data"]

    def test_leaves_out_on_hold_and_imported_installed(self):
        def imported_installed(name, category):
            c = customer(name, {s["key"]: "2026-01-01" for s in INSTALLATION_STEPS[:-1]},
                         customer_category=category, import_batch="b1")
            for s in c["installation_steps"]:
                if s["status"] == "done":
                    s["performed_by"] = today_router.IMPORTED_BY
            return c
        self.raw.customers.insert_many([
            customer("Active"),
            customer("Held", on_hold={"reason": "x"}),
            imported_installed("Imported old", "old"),
            # Registered from 1 April 2026 (New), but installed before the import: not on Today either.
            imported_installed("Imported new", "new"),
            # Imported while still pending: tracked here like any other.
            customer("Imported pending", customer_category="new", import_batch="b1"),
        ])
        d = self.call("admin")
        self.assertEqual(sorted(p["name"] for p in d["customers"].values()), ["Active", "Imported pending"])
        self.assertEqual(d["on_hold"], 1)
        self.assertNotIn("collect", d)
        self.assertNotIn("order", d)

    def lookup(self, search, *roles):
        from test_permissions import run
        return run(today_router.today_lookup(search=search, user=self.make_user(*(roles or ("admin",)))))["data"]

    def test_lookup_finds_customers_on_no_list(self):
        imported = customer("Kiran Imported", {s["key"]: "2026-01-01" for s in INSTALLATION_STEPS[:-1]},
                            import_batch="b1")
        for s in imported["installation_steps"]:
            if s["status"] == "done":
                s["performed_by"] = today_router.IMPORTED_BY
        self.raw.customers.insert_many([
            customer("Kiran Active", on("2026-11-20", "structure")),
            customer("Kiran Held", on("2026-11-20", "structure"),
                     on_hold={"since": "2026-11-25T08:00:00+00:00", "by_name": "Admin", "reason": "Roof issue"}),
            imported,
            customer("Kiran Finished", {s["key"]: "2026-06-01" for s in INSTALLATION_STEPS}),
            customer("Ravi Finished", {s["key"]: "2026-06-01" for s in INSTALLATION_STEPS}),
        ])
        d = self.lookup("kiran")
        off = {p["name"]: p["off"] for p in d["customers"].values()}
        self.assertEqual(off, {
            "Kiran Held": {"kind": "on_hold", "since": "2026-11-25", "by": "Admin", "reason": "Roof issue"},
            "Kiran Imported": {"kind": "imported"},
            "Kiran Finished": {"kind": "finished", "date": "2026-06-01"},
        })   # Kiran Active is on the board already
        self.assertFalse(d["more"])
        held = next(p for p in d["customers"].values() if p["name"] == "Kiran Held")
        self.assertEqual(held["done"], {"structure": ["2026-11-20"]})
        self.assertIn("received", held)
        # Misspelt names are found too (same rules as Installations).
        self.assertEqual([p["name"] for p in self.lookup("Ravee Finishd")["customers"].values()], ["Ravi Finished"])
        self.assertEqual(self.lookup("  ")["customers"], {})

    def test_lookup_is_capped(self):
        self.raw.customers.insert_many([customer(f"Same {i:02d}", on_hold={"reason": "x"})
                                        for i in range(today_router.LOOKUP_LIMIT + 3)])
        d = self.lookup("same")
        self.assertEqual(len(d["customers"]), today_router.LOOKUP_LIMIT)
        self.assertTrue(d["more"])

    def test_admin_only(self):
        from app.core.permissions import P, has_perm
        self.assertTrue(has_perm(self.make_user("admin"), P.TODAY_VIEW))
        for role in ("installation", "data_entry", "documents"):
            self.assertFalse(has_perm(self.make_user(role), P.TODAY_VIEW), role)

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
        self.assertEqual(by_name["Paid"]["balance"], 175_000)   # 1,80,000 − 5,000
        self.assertFalse(by_name["Unpaid"]["paid"])
        self.assertEqual(by_name["Unpaid"]["registered"], "2026-11-25")
        self.assertIn("Sonu Jadhav", d["workers"]["grouting"])
        # Nobody is set to do an office task: those jobs aren't offered.
        self.assertEqual(set(d["workers"]), {"structure", "grouting", "painting", "wiring", "panels",
                                             "net_meter"})
        self.assertEqual(d["worker_phones"], {"Sonu Jadhav": "9000000001"})

    def test_search_fields_are_sent(self):
        # The page's search box looks at name, phone, consumer no and both app numbers.
        self.raw.customers.insert_many([
            customer("Numbered", CONSUMER_NO="123456789012", SUBSIDY_APP_NO="NP-MHSED26-0001",
                     CONSUMER_APP_NO="12345678"),
            customer("Blank"),
        ])
        by_name = {p["name"]: p for p in self.call("admin")["customers"].values()}
        p = by_name["Numbered"]
        self.assertEqual((p["phone"], p["consumer_no"], p["subsidy_app_no"], p["app_no"]),
                         ("9876543210", "123456789012", "NP-MHSED26-0001", "12345678"))
        self.assertIsNone(by_name["Blank"]["subsidy_app_no"])
        self.assertIsNone(by_name["Blank"]["app_no"])

    def test_assign_worker(self):
        from fastapi import HTTPException
        from test_permissions import run
        cid = str(self.raw.customers.insert_one(customer("Asha")).inserted_id)
        admin = self.make_user("admin")
        self.raw.catalog_items.insert_many([
            {"type": "worker", "value": w, "active": True} for w in ("Anil Bachav", "Firoz Bhai")])
        # Office workers: set on the Workers list (Dropdown Lists → Workers → Does).
        self.raw.catalog_items.insert_many([
            {"type": "worker", "value": "Ayush", "active": True, "tasks": ["documents"]},
            {"type": "worker", "value": "Dharmesh", "active": True, "tasks": ["dcr_rts"]},
        ])
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Gone", "active": False})
        worker = "Anil Bachav"   # the painter: any worker may take any site job

        def assign(job, name):
            body = today_router.AssignBody(customer_id=cid, job=job, worker=name)
            return run(today_router.assign_worker(body, user=admin))

        assign("structure", worker)
        p = next(iter(self.call("admin")["customers"].values()))
        self.assertEqual(p["assigned"], {"structure": worker})
        for job, name, code in (("structure", "Nobody", 422), ("office", worker, 422), ("dcr_rts", worker, 422),
                                ("dcr_rts", "Ayush", 422), ("office", "Dharmesh", 422),
                                ("subsidy", worker, 400)):
            with self.assertRaises(HTTPException) as ctx:
                assign(job, name)
            self.assertEqual(ctx.exception.status_code, code)
        for job in ("structure", "panels"):
            for name in ("Ayush", "Dharmesh", "Gone"):    # office only / hidden
                with self.assertRaises(HTTPException):
                    assign(job, name)
        self.assertEqual(self.call("admin")["workers"]["wiring"], ["Anil Bachav", "Firoz Bhai"])
        self.assertEqual(self.call("admin")["workers"]["office"], ["Ayush"])
        self.assertEqual(self.call("admin")["workers"]["dcr_rts"], ["Dharmesh"])
        self.assertEqual(self.call("admin")["workers"]["net_meter"], ["Anil Bachav", "Firoz Bhai"])
        assign("office", "Ayush")      # Documents ready
        assign("dcr_rts", "Dharmesh")   # DCR ready + RTS upload
        assign("net_meter", worker)    # any worker
        p = next(iter(self.call("admin")["customers"].values()))
        self.assertEqual(p["assigned"], {"structure": worker, "office": "Ayush", "dcr_rts": "Dharmesh",
                                         "net_meter": worker})
        for job in ("office", "dcr_rts", "net_meter"):
            assign(job, None)
        assign("structure", None)
        p = next(iter(self.call("admin")["customers"].values()))
        self.assertEqual(p["assigned"], {})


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
    return out


class CustomerSliceTest(unittest.TestCase):
    """A step change touches only that customer's rows, so splicing their
    slice into the old board gives exactly the new board."""

    def people(self):
        return [
            customer("Asha", on("2026-11-01", "structure"), received=PAID),
            customer("Bhim", on("2026-11-05", "structure", *WIRING)),
            customer("Chetan", on("2026-11-10", "structure", "painting"), received=PAID),
            customer("Dev", {**SITE_DONE, **on("2026-11-21", "panels", "dcr_ready")}),
            customer("Esha"),
        ]

    def check(self, name, add_done):
        people = self.people()
        before = board(people)
        target = next(c for c in people if c["CONSUMER_NAME"] == name)
        done = {s["key"]: s["completed_date"] for s in target["installation_steps"] if s["status"] == "done"}
        target["installation_steps"] = steps({**done, **add_done})
        after = board(people)
        part = today_router.customer_slice(after, str(target["_id"]))
        self.assertEqual(splice(before, part), after)

    def test_steps_splice_exactly(self):
        self.check("Bhim", on("2026-11-28", "painting"))
        self.check("Asha", on("2026-11-28", *WIRING))            # changes Asha's panel notes too
        self.check("Chetan", on("2026-11-28", "cement_grouting"))
        self.check("Dev", on("2026-11-28", "rts_upload"))
        self.check("Dev", on("2026-11-28", "rts_upload", "document_upload", "net_meter", "subsidy_received"))
        self.check("Asha", on("2026-11-28", "inverter"))
        self.check("Chetan", on("2026-11-28", "panels"))
