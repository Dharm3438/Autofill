"""Subsidy check: the portal's MIS export against the customers, and ticking
Subsidy Received from it (services/subsidy_check.py, routers/subsidy_check.py).

Run from backend/: python -m unittest tests.test_subsidy_check (needs mongomock).
"""
import csv
import io
import os
import sys
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException, UploadFile  # noqa: E402

from app.core import database  # noqa: E402
from app.core.localtime import local_today  # noqa: E402
from app.models.installation import merge_steps  # noqa: E402
from app.routers import subsidy_check as router  # noqa: E402
from app.services import portal_mis, work_steps  # noqa: E402
from app.services.subsidy_check import PORTAL_MIS_BY, NotMisFile, compare, read_mis  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402

HEADER = list(portal_mis.MIS_HEADERS.values())


def mis_csv(*lines: dict) -> bytes:
    """A MIS export with these lines ({column key: value}, other columns blank)."""
    out = io.StringIO()
    w = csv.writer(out)
    w.writerow(HEADER)
    for ln in lines:
        w.writerow([ln.get(k, "") for k in portal_mis.MIS_HEADERS])
    return ("﻿" + out.getvalue()).encode("utf-8")


def line(consumer_no, app_no="NP/1/2025", status="Subsidy Disbursal", disbursed="", verified="",
         amount="78000.00", name="Portal Name"):
    return {"consumer_no": f"'{consumer_no}", "app_no": app_no, "status": status, "name": name,
            "subsidy_disbursed_on": disbursed, "subsidy_verified_on": verified, "subsidy_amount": amount}


def steps(subsidy_done=False, date=None):
    out = merge_steps(None)
    for s in out:
        if s["key"] == "subsidy_received" and subsidy_done:
            s.update(status="done", completed_date=date)
    return out


class ReadTest(unittest.TestCase):
    def test_reads_the_mis_columns(self):
        rows = read_mis(mis_csv(line("119762079493", disbursed="2026-12-08 00:00:00", verified="01-DEC-2026")))
        self.assertEqual(rows[0].pop("mis")["subsidy_disbursed_on"], "2026-12-08 00:00:00")
        self.assertEqual(rows, [{"consumer_no": "119762079493", "app_no": "NP/1/2025", "name": "Portal Name",
                                 "status": "Subsidy Disbursal", "amount": 78000,
                                 "verified_on": "2026-12-01", "disbursed_on": "2026-12-08"}])

    def test_other_files_are_refused(self):
        with self.assertRaises(NotMisFile):
            read_mis(b"Name,Phone\nA,1\n")
        with self.assertRaises(NotMisFile):
            read_mis(b"")


class CompareTest(unittest.TestCase):
    def setUp(self):
        from bson import ObjectId
        self.a = {"_id": ObjectId(), "CONSUMER_NAME": "A", "CONSUMER_NO": "119762079493-U2",
                  "installation_steps": steps()}
        self.b = {"_id": ObjectId(), "CONSUMER_NAME": "B", "CONSUMER_NO": "222",
                  "installation_steps": steps(True, "2026-12-01")}
        self.c = {"_id": ObjectId(), "CONSUMER_NAME": "C", "CONSUMER_NO": None, "SUBSIDY_APP_NO": "np/9/2025",
                  "installation_steps": steps(), "on_hold": {"since": "x"}, "customer_category": "old"}
        self.d = {"_id": ObjectId(), "CONSUMER_NAME": "D", "CONSUMER_NO": "444",
                  "installation_steps": steps(True, "2026-11-01")}

    def run_compare(self, *lines):
        return compare(read_mis(mis_csv(*lines)), [self.a, self.b, self.c, self.d])

    def test_sorts_every_line(self):
        r = self.run_compare(
            line("119762079493", disbursed="2026-12-01 00:00:00"),           # A: new (suffix ignored)
            line("222", disbursed="01-DEC-2026"),                             # B: already, same date
            line("999", app_no="NP/9/2025", disbursed="2026-12-08 00:00:00"),  # C by app no: new
            line("444", status="Inspection"),                                 # D: ticked, not disbursed
            line("555", disbursed="2026-12-08 00:00:00"),                     # nobody: not in app
            line("666", status="Subsidy Disbursal"),                          # coming
            line("777", status="Installation"),                               # nothing to say
        )
        self.assertEqual([x["name"] for x in r["new"]], ["C", "A"])  # newest date first
        self.assertTrue(r["new"][0]["on_hold"])
        self.assertEqual(r["new"][0]["category"], "old")
        self.assertEqual(r["new"][1]["date"], "2026-12-01")
        self.assertEqual(r["counts"], {"lines": 7, "disbursed": 4, "already": 1, "new": 2, "new_amount": 156000,
                                       "awaited": 0, "date_awaited": 0, "coming": 1, "look": 2})
        self.assertEqual(sorted(x["kind"] for x in r["look"]), ["not_disbursed", "not_in_app"])
        self.assertEqual(r["coming"][0]["portal_consumer_no"], "666")

    def test_a_different_tick_date_needs_a_look(self):
        r = self.run_compare(line("222", disbursed="2026-12-08 00:00:00"))
        self.assertEqual(r["look"][0]["kind"], "date_differs")
        self.assertEqual((r["look"][0]["date"], r["look"][0]["our_date"]), ("2026-12-08", "2026-12-01"))


    def test_the_lists_disbursed_status_counts_without_an_mis_date(self):
        lines = read_mis(mis_csv(line("119762079493"), line("222"), line("555", app_no="NP/5"), line("666", app_no="NP/6")))
        for ln, sub in zip(lines, ("Disbursed", "Disbursed", "Disbursed", "Pending")):
            ln["list"] = {"status": "Subsidy Disbursal", "sub_status": sub}
        r = compare(lines, [self.a, self.b, self.c, self.d])
        self.assertEqual([x["name"] for x in r["awaited"]], ["A"])
        self.assertIsNone(r["awaited"][0]["date"])
        self.assertEqual([x["kind"] for x in r["look"]], ["not_in_app"])     # B is ticked: nothing to look at
        self.assertEqual([x["portal_consumer_no"] for x in r["coming"]], ["666"])

    def test_coming_waits_longest_first(self):
        r = self.run_compare(line("1", app_no="a"), line("2", app_no="b", verified="10-DEC-2026"),
                             line("3", app_no="c", verified="01-DEC-2026"))
        self.assertEqual([x["portal_consumer_no"] for x in r["coming"]], ["3", "2", "1"])

    def test_a_tick_waiting_for_its_date(self):
        step = next(s for s in self.b["installation_steps"] if s["key"] == "subsidy_received")
        step.update(source="portal_check", ticked_at="2026-12-10T05:00:00+00:00")
        lines = read_mis(mis_csv(line("222")))
        r = compare(lines, [self.b], today=date(2026, 12, 20))
        self.assertEqual((r["look"], r["counts"]["date_awaited"]), ([], 1))
        r = compare(lines, [self.b], today=date(2026, 12, 21))
        self.assertEqual([x["kind"] for x in r["look"]], ["date_overdue"])
        r = compare(read_mis(mis_csv(line("222", disbursed="2026-12-09 00:00:00"))), [self.b])
        self.assertEqual(([x["date"] for x in r["dated"]], r["look"]), (["2026-12-09"], []))


class _Checks(_Coll):
    async def insert_one(self, doc):
        return self.c.insert_one(doc)

    async def update_many(self, q, u):
        return self.c.update_many(q, u)

    async def bulk_write(self, ops, ordered=True):
        # mongomock's bulk_write doesn't take today's pymongo UpdateOne: apply one by one.
        for op in ops:
            self.c.update_one(op._filter, op._doc)

    def find(self, q, projection=None):
        cur = self.c.find(q, projection)

        class Cursor:
            def sort(self, *a):
                cur.sort(*a)
                return self

            def limit(self, n):
                cur.limit(n)
                return self

            def __aiter__(self):
                self.it = iter(cur)
                return self

            async def __anext__(self):
                try:
                    return next(self.it)
                except StopIteration:
                    raise StopAsyncIteration
        return Cursor()


@unittest.skipIf(mongomock is None, "pip install mongomock")
class MarkTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Checks(self.raw.customers),
            "catalog_items": _Coll(self.raw.catalog_items),
            "subsidy_checks": _Checks(self.raw.subsidy_checks),
        })()
        self.admin = make_user("admin")
        self.a = self.raw.customers.insert_one({"CONSUMER_NAME": "A", "CONSUMER_NO": "111", "portal": None}).inserted_id
        self.b = self.raw.customers.insert_one({"CONSUMER_NAME": "B", "CONSUMER_NO": "222",
                                                "portal": {"status": "x"}}).inserted_id

    def upload(self, data, name="Vendor_My_Applications_List.csv"):
        return run(router.upload_check(files=[], file=UploadFile(file=io.BytesIO(data), filename=name),
                                       user=self.admin))["data"]

    def step(self, oid):
        c = self.raw.customers.find_one({"_id": oid})
        return next(s for s in c["installation_steps"] if s["key"] == "subsidy_received")

    def test_upload_syncs_the_portal_only_then_mark_ticks_with_the_portal_date(self):
        check = self.upload(mis_csv(line("111", disbursed="2026-12-08 00:00:00", amount="61800.00"),
                                    line("222", disbursed="2026-12-01 00:00:00")))
        self.assertEqual(check["counts"]["new"], 2)
        a = self.raw.customers.find_one({"_id": self.a})
        self.assertNotIn("installation_steps", a)        # the upload ticks nothing
        self.assertNotIn("portal_stage", a)              # nothing is saved until approved
        self.assertEqual(check["status"]["counts"]["subsidy_received"], 2)

        out = run(router.mark_received(check["id"], router.MarkIn(customer_ids=[str(self.a)]), user=self.admin))
        self.assertEqual(out["data"]["ticked"], [str(self.a)])
        s = self.step(self.a)
        self.assertEqual((s["status"], s["completed_date"], s["performed_by"], s["source"]),
                         ("done", "2026-12-08", PORTAL_MIS_BY, "portal"))
        portal = self.raw.customers.find_one({"_id": self.a})["portal"]
        self.assertEqual((portal["subsidy_disbursed_on"], portal["subsidy_amount"]), ("2026-12-08", 61800))
        self.assertNotIn("installation_steps", self.raw.customers.find_one({"_id": self.b}))

        again = run(router.get_check(check["id"], user=self.admin))["data"]
        self.assertEqual([r["ticked"] for r in again["new"]], [True, False])
        self.assertEqual(run(router.list_checks(user=self.admin))["data"][0]["ticked_count"], 1)

        run(router.mark_received(check["id"], router.MarkIn(customer_ids=[str(self.b)]), user=self.admin))
        portal = self.raw.customers.find_one({"_id": self.b})["portal"]
        self.assertEqual((portal["subsidy_disbursed_on"], portal["subsidy_amount"]), ("2026-12-01", 78000))

    def test_a_step_ticked_meanwhile_is_left_alone(self):
        check = self.upload(mis_csv(line("111", disbursed="2026-12-08 00:00:00")))
        done = steps(True, "2026-12-10")
        self.raw.customers.update_one({"_id": self.a}, {"$set": {"installation_steps": done}})
        out = run(router.mark_received(check["id"], router.MarkIn(customer_ids=[str(self.a)]), user=self.admin))
        self.assertEqual((out["data"]["ticked"], out["data"]["already"]), ([], [str(self.a)]))
        self.assertEqual(self.step(self.a)["completed_date"], "2026-12-10")

    def test_only_customers_on_the_checks_list(self):
        check = self.upload(mis_csv(line("111", disbursed="2026-12-08 00:00:00")))
        with self.assertRaises(HTTPException) as e:
            run(router.mark_received(check["id"], router.MarkIn(customer_ids=[str(self.b)]), user=self.admin))
        self.assertEqual(e.exception.status_code, 400)

    def upload_files(self, *files):
        ups = [UploadFile(file=io.BytesIO(d), filename=n) for n, d in files]
        return run(router.upload_check(files=ups, file=None, user=self.admin))["data"]

    def test_both_files_in_one_upload(self):
        from test_portal_status import list_xlsx
        check = self.upload_files(("My_Applications_List.xlsx", list_xlsx(("111", "Subsidy Disbursal (Disbursed)"),
                                                                          ("222", "Subsidy Request (Return)"))),
                                  ("Vendor.csv", mis_csv(line("111", disbursed="2026-12-08 00:00:00"),
                                                         line("222", status="Subsidy Request"))))
        self.assertEqual(check["files"], {"mis": "Vendor.csv", "list": "My_Applications_List.xlsx"})
        self.assertTrue(check["subsidy_checked"])
        self.assertEqual(check["counts"]["new"], 1)
        self.assertNotIn("portal_stage", self.raw.customers.find_one({"_id": self.b}))
        run(router.apply_status(check["id"], router.ApplyIn(details=True, customer_ids=[str(self.b)]),
                                user=self.admin))
        self.assertEqual(self.raw.customers.find_one({"_id": self.b})["portal_stage"], "subsidy_returned")

    def test_the_list_alone_syncs_status_but_checks_no_subsidy(self):
        from test_portal_status import list_xlsx
        check = self.upload_files(("My_Applications_List.xlsx", list_xlsx(("111", "Subsidy Disbursal (Disbursed)"))))
        self.assertFalse(check["subsidy_checked"])
        self.assertEqual(check["new"], [])
        run(router.apply_status(check["id"], router.ApplyIn(details=True, customer_ids=[str(self.a)]),
                                user=self.admin))
        self.assertEqual(self.raw.customers.find_one({"_id": self.a})["portal_stage"], "subsidy_received")
        with self.assertRaises(HTTPException) as e:
            self.upload_files(("a.xlsx", list_xlsx(("111", "Installation (Pending)"))),
                              ("b.xlsx", list_xlsx(("111", "Installation (Pending)"))))
        self.assertEqual(e.exception.status_code, 400)

    def came(self, check, oid):
        return run(router.mark_received(check["id"], router.MarkIn(customer_ids=[str(oid)]), user=self.admin))["data"]

    def test_came_without_a_date_then_a_later_mis_fills_it_in(self):
        check = self.upload(mis_csv(line("111", verified="01-DEC-2026", amount="61800.00"), line("222")))
        self.assertEqual([r["name"] for r in check["coming"]], ["A", "B"])
        out = self.came(check, self.a)
        self.assertEqual([r["ticked"] for r in out["check"]["coming"]], [True, False])
        s = self.step(self.a)
        self.assertEqual((s["status"], s["completed_date"], s["performed_by"], s["source"]),
                         ("done", local_today().isoformat(), "Portal", "portal_check"))
        portal = self.raw.customers.find_one({"_id": self.a})["portal"]
        self.assertEqual(portal, {"subsidy_amount": 61800})       # no made-up portal date

        again = self.upload(mis_csv(line("111"), line("222")))    # the MIS still lags
        self.assertEqual((again["counts"]["date_awaited"], again["look"], again["dated"]), (1, [], []))

        last = self.upload(mis_csv(line("111", disbursed="2026-12-08 00:00:00"), line("222")))
        self.assertEqual([r["name"] for r in last["dated"]], ["A"])
        s = self.step(self.a)
        self.assertEqual((s["completed_date"], s["performed_by"], s["source"]), ("2026-12-08", PORTAL_MIS_BY, "portal"))
        self.assertEqual(self.raw.customers.find_one({"_id": self.a})["portal"]["subsidy_disbursed_on"], "2026-12-08")
        self.assertEqual(self.upload(mis_csv(line("111", disbursed="2026-12-08 00:00:00")))["dated"], [])

    def test_a_date_corrected_in_manage_is_kept(self):
        self.came(self.upload(mis_csv(line("111"))), self.a)
        run(work_steps.set_step(database.db, str(self.a), "subsidy_received", status="done",
                                completed_date="2026-12-05", user=self.admin))
        check = self.upload(mis_csv(line("111", disbursed="2026-12-08 00:00:00")))
        self.assertEqual((check["dated"], [r["kind"] for r in check["look"]]), ([], ["date_differs"]))
        self.assertEqual(self.step(self.a)["completed_date"], "2026-12-05")

    def test_a_portal_date_that_cannot_be_saved_needs_a_look(self):
        self.came(self.upload(mis_csv(line("111"))), self.a)
        check = self.upload(mis_csv(line("111", disbursed="2099-12-08 00:00:00")))
        self.assertEqual((check["dated"], check["counts"]["look"]), ([], 1))
        self.assertEqual(self.step(self.a)["source"], "portal_check")

    def test_unticked_in_manage_can_be_ticked_again(self):
        check = self.upload(mis_csv(line("111")))
        self.came(check, self.a)
        run(work_steps.set_step(database.db, str(self.a), "subsidy_received", status="pending",
                                completed_date=None, user=self.admin))
        self.assertFalse(run(router.get_check(check["id"], user=self.admin))["data"]["coming"][0]["ticked"])

    def not_yet(self, check, oid, on=True):
        return run(router.not_yet(check["id"], router.NotYetIn(customer_id=str(oid), on=on), user=self.admin))["data"]

    def test_not_yet_is_remembered_across_uploads_for_the_day(self):
        check = self.upload(mis_csv(line("111")))
        self.assertTrue(self.not_yet(check, self.a)["coming"][0]["checked_today"])
        check = self.upload(mis_csv(line("111")))
        self.assertTrue(check["coming"][0]["checked_today"])
        self.assertFalse(self.not_yet(check, self.a, on=False)["coming"][0]["checked_today"])

        old = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
        self.raw.customers.update_one({"_id": self.a}, {"$set": {"subsidy_not_yet": {"at": old}}})
        row = run(router.get_check(check["id"], user=self.admin))["data"]["coming"][0]
        self.assertFalse(row["checked_today"])
        self.assertEqual(row["checked_on"], (local_today() - timedelta(days=1)).isoformat())
        with self.assertRaises(HTTPException) as e:
            self.not_yet(check, self.b)
        self.assertEqual(e.exception.status_code, 400)

    def test_an_older_uploads_undated_rows_are_refused(self):
        first = self.upload(mis_csv(line("111"), line("222", disbursed="2026-12-08 00:00:00")))
        self.upload(mis_csv(line("111")))
        for call in (lambda: self.came(first, self.a), lambda: self.not_yet(first, self.a)):
            with self.assertRaises(HTTPException) as e:
                call()
            self.assertEqual(e.exception.status_code, 409)
        self.assertEqual(self.came(first, self.b)["ticked"], [str(self.b)])     # a real date never goes stale

    def sheet(self, start, end, by="portal"):
        return run(router.received(date.fromisoformat(start), date.fromisoformat(end), by, user=self.admin))["data"]

    def test_the_day_wise_sheet(self):
        self.raw.customers.update_one({"_id": self.a}, {"$set": {
            "SYSTEM_COST": 180000, "received_payments": [{"amount": 100000}, {"amount": 2000}]}})
        check = self.upload(mis_csv(line("111", disbursed="2026-12-08 00:00:00", amount="61800.00"),
                                    line("222", amount="")))
        self.came(check, self.a)
        self.came(check, self.b)
        today = local_today().isoformat()
        rows = self.sheet("2026-12-08", "2026-12-08")
        self.assertEqual([(r["name"], r["date"], r["amount"], r["balance"], r["date_awaited"]) for r in rows],
                         [("A", "2026-12-08", 61800, 78000, False)])
        self.assertEqual(self.sheet("2026-12-09", "2026-12-09"), [] if today != "2026-12-09" else rows)
        b = next(r for r in self.sheet(today, today, "ticked") if r["name"] == "B")
        self.assertEqual((b["date"], b["amount"], b["balance"], b["date_awaited"]), (today, None, None, True))
        self.assertEqual({r["name"] for r in self.sheet(today, today, "ticked")}, {"A", "B"})
        for start, end in (("2026-12-09", "2026-12-08"), ("2024-01-01", "2026-12-08")):
            with self.assertRaises(HTTPException) as e:
                self.sheet(start, end)
            self.assertEqual(e.exception.status_code, 422)

    def test_filling_the_date_keeps_the_day_it_was_ticked(self):
        self.came(self.upload(mis_csv(line("111"))), self.a)
        ticked = "2026-12-05T20:00:00+00:00"       # 6 December in India
        c = self.raw.customers.find_one({"_id": self.a})
        next(s for s in c["installation_steps"] if s["key"] == "subsidy_received")["ticked_at"] = ticked
        self.raw.customers.replace_one({"_id": self.a}, c)
        self.upload(mis_csv(line("111", disbursed="2026-12-03 00:00:00")))
        self.assertEqual((self.step(self.a)["ticked_at"], self.step(self.a)["completed_date"]), (ticked, "2026-12-03"))
        self.assertEqual([r["name"] for r in self.sheet("2026-12-06", "2026-12-06", "ticked")], ["A"])
        self.assertEqual(self.sheet("2026-12-05", "2026-12-05", "ticked"), [])

    def test_status_changes_are_saved_only_when_approved(self):
        self.raw.customers.update_one({"_id": self.b}, {"$set": {"portal_found": True, "portal_stage": "inspection"}})
        check = self.upload(mis_csv(line("111", status="Installation")))     # 222 is not in the file
        self.assertEqual([r["name"] for r in check["status"]["missing"]], ["B"])
        self.assertEqual(set(check["approval"]["ticks"]), {str(self.a), str(self.b)})   # A moves, B is missing
        b = self.raw.customers.find_one({"_id": self.b})
        self.assertEqual((b["portal_found"], b["portal_stage"]), (True, "inspection"))   # untouched

        out = run(router.apply_status(check["id"], router.ApplyIn(customer_ids=[str(self.b)]), user=self.admin))
        b = self.raw.customers.find_one({"_id": self.b})
        self.assertEqual((b["portal_found"], b["portal_stage"]), (False, "not_on_portal"))
        self.assertEqual(out["data"]["approval"]["ticks"], [str(self.a)])   # A still waits
        self.assertNotIn("portal_stage", self.raw.customers.find_one({"_id": self.a}))   # not ticked: unchanged

        with self.assertRaises(HTTPException) as e:                       # asked twice
            run(router.apply_status(check["id"], router.ApplyIn(customer_ids=[str(self.b)]), user=self.admin))
        self.assertEqual(e.exception.status_code, 400)
        with self.assertRaises(HTTPException) as e:                       # not on the list
            run(router.apply_status(check["id"], router.ApplyIn(customer_ids=["f" * 24]), user=self.admin))
        self.assertEqual(e.exception.status_code, 400)

    def test_an_old_upload_cannot_be_approved_after_a_newer_one(self):
        first = self.upload(mis_csv(line("111", status="Installation")))
        self.upload(mis_csv(line("111", status="Inspection")))
        with self.assertRaises(HTTPException) as e:
            run(router.apply_status(first["id"], router.ApplyIn(details=True), user=self.admin))
        self.assertEqual(e.exception.status_code, 409)

    def test_wrong_file_is_a_422(self):
        with self.assertRaises(HTTPException) as e:
            self.upload(b"a,b\n1,2\n", name="list.csv")
        self.assertEqual(e.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()
