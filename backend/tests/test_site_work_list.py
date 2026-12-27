"""The Site work list: paged views (came back / waiting), filters, counts,
the side menu's summary and the per-worker team summary.

Run: python -m unittest tests.test_site_work_list (from backend/)."""
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from test_site_capture import _SiteBase, mongomock, run, site  # noqa: E402
from app.core.localtime import local_today  # noqa: E402


@unittest.skipIf(mongomock is None, "pip install mongomock")
class SiteWorkListTest(_SiteBase):
    def token_of(self, link):
        return link["url"].rsplit("/", 1)[-1]

    def send_photos(self, token, part, slots):
        self.upload(part, *slots)
        return run(site.site_send(token, part, site.SendIn(device_key="a" * 24, photos={x: True for x in slots})))

    def setUp(self):
        super().setUp()
        self.raw.customers.update_one({"_id": self.oid}, {"$unset": {"site": ""}, "$set": {
            "CONSUMER_NO": "170233815520", "SUBSIDY_APP_NO": "NP-MHSED26-104823", "DEALER_NAME": "Om Traders",
            "SOLAR_CAPACITY": 3.0, "INVERTER_CAPACITY": 3.0, "PANEL_WATT": 550}})

    def page(self, **kw):
        return run(site.list_site_work(self.admin, **kw))["data"]

    def test_only_links_out_show_as_waiting_not_as_came_back(self):
        self.assign("structure", "Ramesh")
        self.assign("panels", "Sunil")                       # assigned, link never sent: on neither view
        self.send_links("Ramesh")
        back, waiting = self.page(), self.page(view="waiting")
        self.assertEqual((back["total"], back["counts"]), (0, {"back": 0, "look": 0, "waiting": 1, "unopened": 0,
                                                                "dcr_pending": 0, "rts_pending": 0}))
        self.assertEqual(len(waiting["rows"]), 1)
        row = waiting["rows"][0]
        self.assertEqual((row["job"], row["worker"], row["consumer_no"], row["dealer"], row["days"]),
                         ("structure", "Ramesh", "170233815520", "Om Traders", 0))
        self.assertTrue(row["url"].endswith("/site/" + self.raw.customers.find_one()["site"]["links"][0]["token"]))

    def test_came_back_row_carries_the_customer_basics_and_the_last_job(self):
        self.assign("structure", "Ramesh")
        token = self.token_of(self.send_links("Ramesh")[self.id])
        self.send_photos(token, "structure", ["photo_1", "photo_2"])
        data = self.page()
        self.assertEqual(data["counts"]["back"], 1)
        row = data["rows"][0]
        self.assertEqual((row["np_no"], row["inverter"], row["panels"], row["kw"]),
                         ("NP-MHSED26-104823", "UTL 3 kW", "Waaree 550 W × 2", 3.0))
        self.assertEqual((row["last"]["part"], row["last"]["worker"]), ("structure", "Ramesh"))
        self.assertEqual({j["part"]: j["status"] for j in row["jobs"]}["structure"], "sent")
        self.assertEqual(self.page(view="waiting")["total"], 0)   # it came back

    def test_wiring_and_inverter_out_together_are_one_waiting_job(self):
        self.assign("wiring", "Sunil")
        self.send_links("Sunil")
        rows = self.page(view="waiting")["rows"]
        self.assertEqual([(r["job"], r["job_label"]) for r in rows], [("wiring", "Wiring & inverter")])

    def test_filters_look_and_paging(self):
        for i in range(25):
            oid = self.raw.customers.insert_one({"CONSUMER_NAME": f"Customer {i:02}", "NO_OF_PANEL": 2}).inserted_id
            sent = (datetime.now(timezone.utc) - timedelta(hours=i)).isoformat()
            self.raw.customers.update_one({"_id": oid}, {"$set": {
                "site.last_sent_at": sent,
                "site.structure": {"worker": "Ramesh" if i % 2 else "Sunil", "sent_at": sent, "photos": {}},
                **({"site.inverter": {"worker": "Sunil", "sent_at": sent}} if i < 3 else {})}})
        first = self.page(limit=10)
        self.assertEqual((first["total"], first["pages"], len(first["rows"])), (25, 3, 10))
        self.assertEqual(first["rows"][0]["name"], "Customer 00")        # latest first
        last = self.page(limit=10, page=3)
        self.assertEqual(len(last["rows"]), 5)
        self.assertEqual(self.page(limit=7)["limit"], 20)                # only 10 / 20 / 50
        self.assertEqual(self.page(sort="oldest", limit=10)["rows"][0]["name"], "Customer 24")
        self.assertEqual(self.page(worker="Ramesh")["total"], 12)
        self.assertEqual(self.page(job="wiring")["total"], 3)            # inverter counts as wiring & inverter
        look = self.page(look=True)                                       # inverter sent without a serial
        self.assertEqual((look["total"], look["counts"]["look"]), (3, 3))
        self.assertEqual(self.page(search="Customer 07")["total"], 1)
        self.assertEqual(sorted(self.page()["workers"]), ["Ramesh", "Sunil"])

    def test_search_lists_exact_matches_first(self):
        for i, name in enumerate(["Sunil Chaudhary", "Anil Chowdhary"]):
            oid = self.raw.customers.insert_one({"CONSUMER_NAME": name, "NO_OF_PANEL": 2}).inserted_id
            # Anil sent later, so "latest first" alone would list him first.
            sent = (datetime.now(timezone.utc) - timedelta(hours=5 - i)).isoformat()
            self.raw.customers.update_one({"_id": oid}, {"$set": {
                "site.last_sent_at": sent, "site.structure": {"worker": "Ramesh", "sent_at": sent, "photos": {}}}})
        rows = self.page(search="Chaudhary")["rows"]
        self.assertEqual([(r["name"], bool(r.get("similar"))) for r in rows],
                         [("Sunil Chaudhary", False), ("Anil Chowdhary", True)])

    def test_summary_counts(self):
        self.assign("structure", "Ramesh")
        self.send_links("Ramesh")
        data = run(site.site_work_summary(self.admin))["data"]
        self.assertEqual(data, {"back": 0, "look": 0, "waiting": 1})

    def test_team_counts_panels_in_units_on_the_work_day(self):
        today = local_today()
        old = (today - timedelta(days=60)).isoformat()
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {
            "site.last_sent_at": datetime.now(timezone.utc).isoformat(),
            "site.panels": {"worker": "Ramesh", "work_day": today.isoformat(),
                            "serials": [{"value": "A1"}, {"value": None}]},
            "site.inverter": {"worker": "Sunil", "work_day": today.isoformat(), "serial": {"value": "X9"}},
            "site.structure": {"worker": "Ramesh", "work_day": old}}})
        data = run(site.site_work_team(self.admin, date_from=today.isoformat()[:8] + "01",
                                       date_to=today.isoformat()))["data"]
        people = {r["worker"]: r for r in data["rows"]}
        self.assertEqual((people["Ramesh"]["panels"], people["Ramesh"]["panel_units"], people["Ramesh"]["structure"]),
                         (1, 2, 0))                                       # structure was 60 days ago
        self.assertEqual(people["Sunil"]["inverter"], 1)
        self.assertEqual(people["Ramesh"]["look"], 1)                     # a panel serial to read
        self.assertEqual((data["totals"]["jobs"], data["totals"]["panel_units"]), (2, 2))
        with self.assertRaises(Exception):
            run(site.site_work_team(self.admin, date_from="2026-13-40"))

    def days(self, **kw):
        return run(site.site_work_days(self.admin, **kw))["data"]

    def test_days_list_every_job_on_the_day_it_was_done(self):
        today = local_today()
        yesterday, older = (today - timedelta(days=1)).isoformat(), (today - timedelta(days=5)).isoformat()
        today = today.isoformat()
        now = datetime.now(timezone.utc).isoformat()
        done = lambda key, day, who, **kw: {"key": key, "status": "done", "completed_date": day, "performed_by": who, **kw}  # noqa: E731
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {
            "site.last_sent_at": now,
            # Wiring done yesterday, photos sent today; the inverter today.
            "site.wiring": {"worker": "Sunil", "work_day": yesterday, "sent_at": now, "first_sent_at": now, "photos": {}},
            "site.inverter": {"worker": "Sunil", "work_day": today, "sent_at": now, "serial": {"value": "X9"}},
            "installation_steps": [
                done("structure", yesterday, "Ramesh"), done("painting", older, "Ramesh"),
                done("inverter", yesterday, "Sunil"),            # its photos came: counted once, on their day
                done("panels", None, "Anil", ticked_at=now),     # no date: the day it was ticked
                done("net_meter", today, "Anil")]}})             # not site work
        rows = self.days()["rows"]
        got = [(r["day"], r["worker"], r["photos"], [j["part"] for j in r["jobs"]]) for r in rows]
        self.assertCountEqual(got, [
            (today, "Sunil", True, ["inverter"]), (today, "Anil", False, ["panels"]),
            (yesterday, "Sunil", True, ["wiring"]), (yesterday, "Ramesh", False, ["structure"])])
        self.assertEqual([r["day"] for r in rows], [today, today, yesterday, yesterday])
        jobs = {j["part"]: j for r in rows for j in r["jobs"]}
        self.assertEqual((jobs["wiring"]["late"], jobs["inverter"]["late"]), (today, None))
        self.assertEqual(jobs["panels"]["units"], 2)
        self.assertEqual(self.days()["workers"], ["Anil", "Ramesh", "Sunil"])
        self.assertEqual(len(self.days(worker="Sunil")["rows"]), 2)
        self.assertEqual(self.days(search="nobody at all")["rows"], [])
        self.assertEqual([j["part"] for r in self.days(date_from=older, date_to=older)["rows"] for j in r["jobs"]],
                         ["painting"])

    def test_days_wiring_ticked_over_two_days_names_the_steps(self):
        today = local_today()
        keys = site.PART_STEPS["wiring"]
        steps = [{"key": k, "status": "done", "performed_by": "Sunil",
                  "completed_date": (today - timedelta(days=int(i == 0))).isoformat()} for i, k in enumerate(keys)]
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"installation_steps": steps}})
        named = [len(r["jobs"][0]["steps"]) for r in self.days()["rows"]]
        self.assertEqual(named, [len(keys) - 1, 1])
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"installation_steps": [
            {**s, "completed_date": today.isoformat()} for s in steps]}})
        self.assertEqual([r["jobs"][0]["steps"] for r in self.days()["rows"]], [None])

    def test_days_refuses_bad_periods(self):
        for kw in ({"date_from": "2026-12-05", "date_to": "2026-12-01"}, {"date_from": "2026-01-01", "date_to": "2026-12-01"},
                   {"date_from": "x"}):
            with self.assertRaises(Exception):
                self.days(**kw)


if __name__ == "__main__":
    unittest.main()
