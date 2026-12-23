"""
Dealers' daily WhatsApp update: who goes on the sheet, the amounts, the PDF, and the morning run
(once per dealer per day, paused stops only the timer). Run from backend/:

    python -m unittest tests.test_dealer_updates -v
"""
import asyncio
import os
import sys
import unittest
from datetime import date, timedelta
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from app.core.config import settings  # noqa: E402
from app.services import dealer_update_send as dus  # noqa: E402
from app.services.dealer_update import build_dealer_updates, message_values, system_text  # noqa: E402
from app.services.dealer_agreement import agreement_values, build_agreement_updates  # noqa: E402
from app.services.dealer_update_pdf import agreement_pdf, dealer_pdf  # noqa: E402

TODAY = date(2026, 12, 23)


def ago(days):
    return (TODAY - timedelta(days=days)).isoformat()


def cust(name, dealer="Om Traders", steps=(), days=10, paid=0, cost=185000, kw=3, **extra):
    return {"_id": name, "CONSUMER_NAME": name, "DEALER_NAME": dealer, "SOLAR_CAPACITY": kw,
            "SYSTEM_COST": cost, "received_payments": [{"amount": paid}] if paid else [],
            "SUBSIDY_APP_DATE": ago(days) if days is not None else None,
            "REGISTERED_DATE": ago(days or 0), "portal_found": days is not None,
            "installation_steps": [{"key": k, "status": "done"} for k in steps], **extra}


DEALERS = [{"value": "Om Traders", "phone": "9876543210"}, {"value": "Sai Solar", "phone": None}]


class BuildTest(unittest.TestCase):
    def build(self, customers):
        return build_dealer_updates(customers, DEALERS, TODAY)

    def test_sections_amounts_and_order(self):
        out = self.build([
            cust("A", steps=["structure"], days=40, paid=50000),   # own share 107000 → 57000
            cust("B", steps=["structure", "inverter"], days=50, paid=107000),  # paid up
            cust("C", days=20, paid=0),
            cust("D", days=None),                                  # no portal date: last
            cust("E", days=35),
        ])
        d = out["dealers"][0]
        self.assertEqual([r["name"] for r in d["sections"]["panels"]], ["B", "A"])
        self.assertEqual([r["name"] for r in d["sections"]["not_started"]], ["E", "C", "D"])
        a = d["sections"]["panels"][1]
        self.assertEqual((a["own_share"], a["received"], a["subsidy"], a["to_collect"]), (107000, 50000, 78000, 57000))
        self.assertEqual(d["sections"]["panels"][0]["to_collect"], 0)
        self.assertTrue(d["sections"]["panels"][0]["inverter_done"])
        self.assertEqual(d["totals"]["panels"]["to_collect"], 57000)
        self.assertEqual(d["totals"]["panels"]["subsidy"], 156000)
        self.assertEqual(d["late"], 3)  # A, B, E are past 30 days

    def test_left_out(self):
        out = self.build([
            cust("Panels in", steps=["structure", "panels"]),
            cust("Net meter in", steps=["net_meter"]),           # proves the panels
            cust("Subsidy in", steps=["subsidy_received"]),
            cust("No dealer", dealer=None),
        ])
        self.assertEqual(out["dealers"], [])
        self.assertEqual(out["no_dealer"], 1)

    def test_wiring_counts_as_structure_up(self):
        d = self.build([cust("W", steps=["wiring"])])["dealers"][0]
        self.assertEqual(len(d["sections"]["panels"]), 1)

    def test_cost_not_set_commercial_and_portal_subsidy(self):
        d = self.build([
            cust("No cost", cost=0),
            cust("Shop", INSTALLATION_TYPE="Commercial", cost=200000),
            cust("Portal", cost=185000, portal={"subsidy_amount": 60000}),
        ])["dealers"][0]
        rows = {r["name"]: r for r in d["sections"]["not_started"]}
        self.assertIsNone(rows["No cost"]["to_collect"])
        self.assertEqual(rows["Shop"]["to_collect"], 200000)
        self.assertEqual(rows["Portal"]["to_collect"], 125000)
        self.assertEqual(d["totals"]["not_started"]["no_cost"], 1)

    def test_dealer_matched_case_blind_and_phone_from_list(self):
        d = self.build([cust("A", dealer="om traders ")])["dealers"][0]
        self.assertEqual((d["dealer"], d["phone"]), ("Om Traders", "9876543210"))

    def test_message_values(self):
        d = self.build([cust("A", steps=["structure"], days=40, paid=50000), cust("C", days=5)])["dealers"][0]
        self.assertEqual(message_values(d, TODAY),
                         ["Om Traders", "23-12-2026", "1", "57,000", "1", "1,07,000", "1"])

    def test_system_text(self):
        self.assertEqual(system_text({"SOLAR_CAPACITY": 3.3, "PANEL_COMPANY": "WAAREE", "PANEL_WATT": 550,
                                      "NO_OF_PANEL": 6, "INVERTER_MAKE": "UTL", "INVERTER_CAPACITY": 3}),
                         "3.3 kW · WAAREE 550 W x 6 · UTL 3 kW")
        self.assertEqual(system_text({}), "")

    def test_pdf_runs_onto_more_pages(self):
        many = [cust(f"Customer {i}", days=i, BANK_LOAN="SBI" if i % 3 else None) for i in range(60)]
        pdf = dealer_pdf(self.build(many)["dealers"][0], TODAY)
        self.assertTrue(pdf.startswith(b"%PDF"))
        import fitz
        self.assertGreater(fitz.open("pdf", pdf).page_count, 1)

    def test_page_breaks_never_split_a_customer(self):
        """Each customer is printed whole on one page, and every page of a list repeats the
        column header (PyMuPDF left to itself cut rows in half at a page break)."""
        import fitz
        many = [cust(f"Zed{i:03d} " + "LONGNAME " * (i % 4), steps=["structure"] if i < 25 else [], days=i,
                     BANK_LOAN="Union Bank of India" if i % 2 else None) for i in range(120)]
        doc = fitz.open("pdf", dealer_pdf(self.build(many)["dealers"][0], TODAY))
        seen = []
        for page in doc:
            text = page.get_text()
            self.assertIn("To collect", text)
            for line in text.splitlines():
                if line.startswith("Zed"):
                    seen.append(line.split()[0])
            for x0, y0, x1, y1, words, *_ in page.get_text("blocks"):   # nothing past the bottom margin
                if not words.startswith("Page "):                       # but the page number
                    self.assertLessEqual(y1, page.rect.height - 30)
        self.assertEqual(sorted(seen), sorted(f"Zed{i:03d}" for i in range(120)))


# ── async face over mongomock, just what the code uses ─────────────────────────

class _Cursor:
    def __init__(self, docs):
        self._it = iter(list(docs))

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

    async def find_one_and_update(self, *a, **k):
        return self.sync.find_one_and_update(*a, **k)


class _DB:
    def __init__(self):
        self.sync = mongomock.MongoClient()["t"]  # no unique index: the claim must hold without it

    def __getattr__(self, name):
        return _Coll(self.sync[name])


@unittest.skipIf(mongomock is None, "pip install mongomock")
class RunDailyTest(unittest.TestCase):
    def setUp(self):
        self.db = _DB()
        for d in DEALERS:
            self.db.sync.catalog_items.insert_one({"type": "dealer", **d})
        self.db.sync.customers.insert_many([
            {**cust("A", steps=["structure"], days=40), "_id": "a", "customer_category": "new"},
            {**cust("B", dealer="Sai Solar"), "_id": "b", "customer_category": "new"},
        ])
        self.sent = []
        patches = [
            mock.patch.multiple(settings, MSG91_AUTHKEY="k", MSG91_WHATSAPP_NUMBER="9975701977"),
            mock.patch.object(dus, "pdf_link", self.fake_link),
            mock.patch.object(dus.wa, "send_template", self.fake_send),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.fail_next = False

    async def fake_link(self, update, today, report="payment"):
        return "https://r2/x.pdf", "x.pdf", 1000

    def fake_send(self, template, to, **kw):
        if self.fail_next:
            self.fail_next = False
            raise dus.wa.WhatsAppError("no balance")
        self.sent.append((template, to, kw["body"]))
        return {"request_id": f"r{len(self.sent)}"}

    def run_daily(self, **kw):
        return asyncio.run(dus.run_daily(self.db, TODAY, **kw))

    def unpause(self):
        asyncio.run(dus.save_settings(self.db, {"paused": False}))

    def test_paused_by_default_sends_nothing(self):
        out = self.run_daily()
        self.assertTrue(out["paused"])
        self.assertEqual(self.sent, [])

    def test_sends_once_a_day_and_skips_dealers_without_mobile(self):
        self.unpause()
        out = self.run_daily()
        self.assertEqual(out["sent"], ["Om Traders"])
        self.assertEqual(out["skipped"][0]["dealer"], "Sai Solar")
        self.assertEqual(self.sent[0][:2], ("dealer_daily_update", "9876543210"))
        again = self.run_daily()
        self.assertEqual((again["sent"], again["already"]), ([], ["Om Traders"]))
        self.assertEqual(len(self.sent), 1)

    def test_only_customers_on_the_portal(self):
        self.db.sync.customers.insert_many([
            cust("Missing", portal_found=False) | {"_id": "m", "customer_category": "new"},
            cust("Only missing", dealer="New Dealer", portal_found=False) | {"_id": "o", "customer_category": "new"},
        ])
        unmarked = cust("Unmarked") | {"_id": "u", "customer_category": "new"}
        del unmarked["portal_found"]
        self.db.sync.customers.insert_one(unmarked)
        out = asyncio.run(dus.load_updates(self.db, TODAY))
        names = {r["name"] for d in out["dealers"] for rows in d["sections"].values() for r in rows}
        self.assertLessEqual({"A", "B"}, names)
        self.assertFalse(names & {"Missing", "Only missing", "Unmarked"})
        self.assertNotIn("New Dealer", [d["dealer"] for d in out["dealers"]])

    def test_failed_send_is_tried_again(self):
        self.unpause()
        self.fail_next = True
        first = self.run_daily()
        self.assertEqual(first["failed"][0]["dealer"], "Om Traders")
        second = self.run_daily()
        self.assertEqual(second["sent"], ["Om Traders"])

    def test_admin_run_ignores_pause(self):
        out = self.run_daily(automatic=False)
        self.assertEqual(out["sent"], ["Om Traders"])

    def test_not_set_up_is_an_error(self):
        self.unpause()
        with mock.patch.object(settings, "MSG91_AUTHKEY", ""):
            with self.assertRaises(dus.wa.WhatsAppNotConfigured):
                self.run_daily()


def agr(name, dealer="Om Traders", days=10, stage="agreement", **extra):
    d = ago(days) if days is not None else None
    return {"_id": name, "CONSUMER_NAME": name, "DEALER_NAME": dealer, "SUBSIDY_APP_DATE": d,
            "REGISTERED_DATE": d or TODAY.isoformat(), "portal_stage": stage, "portal_found": True,
            "customer_category": "new", **extra}


class AgreementTest(unittest.TestCase):
    def build(self, customers):
        return build_agreement_updates(customers, DEALERS, TODAY)

    def test_work_started_first_then_not_started_each_oldest_first(self):
        steps = lambda *k: [{"key": x, "status": "done"} for x in k]  # noqa: E731
        out = self.build([
            agr("New", days=1), agr("Old", days=40), agr("Mid", days=20),
            agr("Built", days=5, installation_steps=steps("structure", "inverter")),
            agr("Wired", days=25, installation_steps=steps("wiring")),      # proves the structure
            agr("Office only", days=30, installation_steps=steps("document_upload")),
            agr("Installation", stage="installation"),           # agreement already with us
            agr("No dealer", dealer=None),
        ])
        d = out["dealers"][0]
        self.assertEqual([r["name"] for r in d["sections"]["started"]], ["Wired", "Built"])
        self.assertEqual([r["name"] for r in d["sections"]["not_started"]], ["Old", "Office only", "Mid", "New"])
        self.assertEqual(d["sections"]["started"][1]["work"], "Structure, Inverter")
        self.assertEqual((d["count"], d["started"], d["not_started"], d["late"], d["oldest"]), (6, 2, 4, 1, 40))
        self.assertEqual(out["no_dealer"], 1)
        self.assertEqual(agreement_values(d, TODAY), ["Om Traders", "23-12-2026", "6", "2", "4"])

    def test_pdf(self):
        many = [agr(f"Customer {i}", days=i, NAME_CHANGE=i % 4 == 0) for i in range(70)]
        pdf = agreement_pdf(self.build(many)["dealers"][0], TODAY)
        import fitz
        self.assertGreater(fitz.open("pdf", pdf).page_count, 1)


@unittest.skipIf(mongomock is None, "pip install mongomock")
class AgreementRunTest(RunDailyTest):
    def setUp(self):
        super().setUp()
        self.db.sync.customers.insert_many([
            agr("P", days=12) | {"_id": "p"},
            agr("Q", dealer="Sai Solar") | {"_id": "q"},
        ])

    def test_own_template_pause_and_daily_key(self):
        out = asyncio.run(dus.run_daily(self.db, TODAY, report="agreement"))
        self.assertTrue(out["paused"])
        asyncio.run(dus.save_settings(self.db, {"paused": False}, "agreement"))
        out = asyncio.run(dus.run_daily(self.db, TODAY, report="agreement"))
        self.assertEqual(out["sent"], ["Om Traders"])
        self.assertEqual(self.sent[0][0], "dealer_agreement_pending")
        self.assertEqual(self.sent[0][2], ["Om Traders", "23-12-2026", "1", "0", "1"])
        # the payment report is still paused, and its daily send is separate
        self.assertTrue(asyncio.run(dus.run_daily(self.db, TODAY))["paused"])
        self.unpause()
        self.assertEqual(self.run_daily()["sent"], ["Om Traders"])
        again = asyncio.run(dus.run_daily(self.db, TODAY, report="agreement"))
        self.assertEqual(again["already"], ["Om Traders"])

    def test_agreement_only_customers_on_the_portal(self):
        self.db.sync.customers.insert_one(agr("Missing", portal_found=False) | {"_id": "am"})
        out = asyncio.run(dus.load_updates(self.db, TODAY, "agreement"))
        self.assertEqual({d["dealer"]: d["count"] for d in out["dealers"]}, {"Om Traders": 1, "Sai Solar": 1})

    def test_customer_past_agreement_leaves_the_list(self):
        self.db.sync.customers.update_many({"portal_stage": "agreement"}, {"$set": {"portal_stage": "installation"}})
        out = asyncio.run(dus.run_daily(self.db, TODAY, automatic=False, report="agreement"))
        self.assertEqual((out["sent"], self.sent), ([], []))


if __name__ == "__main__":
    unittest.main()
