"""
Installations overview pagination tests. Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -v

The overview filters, sorts and pages inside MongoDB (an aggregation
pipeline), so these tests run it against mongomock — an in-memory MongoDB
emulator — and check it agrees with the Python progress logic
(merge_steps / compute_overall_status). Skipped if mongomock isn't installed.
"""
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

from app.core import database  # noqa: E402
from app.models.installation import INSTALLATION_STEPS  # noqa: E402
from app.routers import installations  # noqa: E402

from test_permissions import run  # noqa: E402

KEYS = [s["key"] for s in INSTALLATION_STEPS]


class _AsyncCursor:
    def __init__(self, docs):
        self._docs = list(docs)

    async def to_list(self, length=None):
        return self._docs if length is None else self._docs[:length]

    def __aiter__(self):
        self._it = iter(self._docs)
        return self

    async def __anext__(self):
        try:
            return next(self._it)
        except StopIteration:
            raise StopAsyncIteration


class _AsyncCollection:
    """Just enough of motor's collection API for the overview / detail endpoints."""

    def __init__(self, coll):
        self._coll = coll

    def find(self, flt=None, projection=None):
        return _AsyncCursor(self._coll.find(flt or {}, projection))

    def aggregate(self, pipeline):
        self.aggregations = getattr(self, "aggregations", 0) + 1
        return _AsyncCursor(self._coll.aggregate(pipeline))

    async def find_one(self, *args, **kwargs):
        return self._coll.find_one(*args, **kwargs)


class _AsyncDB:
    def __init__(self, db):
        self.customers = _AsyncCollection(db.customers)
        self.catalog_items = _AsyncCollection(db.catalog_items)


def paid(percent, cost=1000):
    """Customer fields for a job `percent` paid (two dated instalments)."""
    received = cost * percent // 100
    return {"SYSTEM_COST": cost, "received_payments": [
        {"amount": received // 2, "date": "2026-01-01"},
        {"amount": received - received // 2, "date": "2026-02-01"},
    ]}


def _steps(done_keys):
    return [{"key": k, "status": "done" if k in done_keys else "pending"} for k in KEYS]


@unittest.skipIf(mongomock is None, "mongomock not installed")
class OverviewTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = _AsyncDB(self.raw)

    def add(self, name, done=(), dealer="D1", **extra):
        self.raw.customers.insert_one(
            {"CONSUMER_NAME": name, "DEALER_NAME": dealer, "installation_steps": _steps(done), **extra}
        )

    def overview(self, roles=("admin",), **kw):
        params = dict(search="", status="", pending_step="", done_step="", payment="", dealer="", category="", date_from="", date_to="", missing="", flag="", sort="progress", page=1, limit=20, fetch_all=False,
                      summary=True, meta=True, rows=True)
        params.update(kw)
        return run(installations.installations_overview(**params, user={"roles": list(roles)}))

    def names(self, res):
        return [r["CONSUMER_NAME"] for r in res["data"]]

    def test_progress_ties_latest_date_first(self):
        # Same progress: portal date, else application date, latest first;
        # no date at all goes last; name only breaks exact ties.
        self.add("old_portal", SUBSIDY_APP_DATE="2025-03-01")
        self.add("new_portal", SUBSIDY_APP_DATE="2026-10-15", CONSUMER_APP_DATE="2024-01-01")
        self.add("app_only", CONSUMER_APP_DATE="2026-06-01")
        self.add("no_date")
        self.add("b_same", SUBSIDY_APP_DATE="2025-03-01")
        self.add("ahead", done=KEYS[:1], CONSUMER_APP_DATE="2020-01-01")
        self.assertEqual(self.names(self.overview()),
                         ["ahead", "new_portal", "app_only", "b_same", "old_portal", "no_date"])

    def test_money_received_ties_latest_date_first(self):
        self.add("old", SUBSIDY_APP_DATE="2025-01-01", **paid(50))
        self.add("new", CONSUMER_APP_DATE="2026-09-01", **paid(50))
        self.add("none", **paid(50))
        self.add("unpaid_new", SUBSIDY_APP_DATE="2026-11-01", **paid(0))
        self.assertEqual(self.names(self.overview(sort="money_received")),
                         ["new", "old", "none", "unpaid_new"])

    def test_sorted_by_progress_then_name_case_insensitive(self):
        self.add("charlie", done=KEYS[:2])
        self.add("Bravo", done=KEYS[:2])
        self.add("alpha", done=KEYS[:1])
        self.add("Zed", done=KEYS)
        res = self.overview()
        self.assertEqual(self.names(res), ["Zed", "Bravo", "charlie", "alpha"])
        self.assertEqual(res["total"], 4)

    def test_pages_do_not_overlap_and_cover_everything(self):
        for i in range(45):
            self.add(f"C{i:02d}", done=KEYS[: i % 5])
        seen = []
        for page in (1, 2, 3):
            res = self.overview(page=page, limit=20)
            self.assertEqual(res["total"], 45)
            seen += [r["id"] for r in res["data"]]
        self.assertEqual(len(seen), 45)
        self.assertEqual(len(set(seen)), 45)
        self.assertEqual(self.overview(page=3, limit=20)["data"].__len__(), 5)
        self.assertEqual(self.overview(page=4, limit=20)["data"], [])

    def test_fetch_all_ignores_paging(self):
        for i in range(25):
            self.add(f"C{i:02d}")
        res = self.overview(fetch_all=True, page=2, limit=5)
        self.assertEqual(len(res["data"]), 25)

    def test_status_matches_python_logic(self):
        self.add("none")
        self.add("legacy", installation_steps=None)  # created before the feature
        self.add("garbled", installation_steps="oops")
        self.add("some", done=KEYS[:3])
        self.add("rts", done=KEYS[:3] + ["rts_upload"])
        self.add("all", done=KEYS)
        # Unknown and duplicate done keys must not inflate the count.
        self.raw.customers.insert_one({
            "CONSUMER_NAME": "junk",
            "installation_steps": [
                {"key": KEYS[0], "status": "done"},
                {"key": KEYS[0], "status": "done"},
                {"key": "removed_step", "status": "done"},
            ],
        })
        res = self.overview(fetch_all=True)
        by_name = {r["CONSUMER_NAME"]: r for r in res["data"]}
        self.assertEqual(by_name["none"]["overall_status"], "not_started")
        self.assertEqual(by_name["legacy"]["overall_status"], "not_started")
        self.assertEqual(by_name["garbled"]["overall_status"], "not_started")
        self.assertEqual(by_name["some"]["overall_status"], "in_progress")
        self.assertEqual(by_name["rts"]["overall_status"], "rts_subsidy")
        self.assertEqual(by_name["all"]["overall_status"], "completed")
        self.assertEqual(by_name["junk"]["done_count"], 1)
        # The DB-side status filter agrees with the Python-computed status.
        for st in installations.OVERVIEW_STATUSES:
            got = sorted(self.names(self.overview(status=st, fetch_all=True)))
            want = sorted(n for n, r in by_name.items() if r["overall_status"] == st)
            self.assertEqual(got, want, st)

    def test_pending_step_filter(self):
        self.add("has_first", done=KEYS[:1])
        self.add("missing_first", done=KEYS[1:2])
        self.add("legacy", installation_steps=None)
        res = self.overview(pending_step=KEYS[0])
        self.assertEqual(sorted(self.names(res)), ["legacy", "missing_first"])
        self.assertEqual(res["total"], 2)
        self.assertEqual(self.overview(pending_step="not_a_step")["data"], [])

    def test_summary_counts_all_customers_before_row_filters(self):
        self.add("a", done=KEYS)
        self.add("b", done=KEYS[:1])
        self.add("c")
        self.add("other dealer", dealer="D2")
        res = self.overview(dealer="D1", status="completed", page=1, limit=1)
        s = res["summary"]
        self.assertEqual(s["total_customers"], 3)
        self.assertEqual((s["completed"], s["in_progress"], s["not_started"]), (1, 1, 1))
        self.assertEqual(s["per_step_pending"][KEYS[0]], 1)
        self.assertEqual(s["per_step_pending"][KEYS[-1]], 2)
        self.assertEqual(self.names(res), ["a"])
        self.assertEqual(res["total"], 1)

    def test_summary_follows_every_filter_but_status(self):
        self.add("a", done=KEYS)
        self.add("b", done=KEYS[:1])
        self.add("c", done=KEYS[1:2])
        self.add("d")
        res = self.overview(done_step=KEYS[0], status="in_progress")
        s = res["summary"]
        self.assertEqual(s["total_customers"], 2)        # a + b have the first step done
        self.assertEqual((s["completed"], s["in_progress"], s["not_started"]), (1, 1, 0))
        self.assertEqual(self.names(res), ["b"])
        self.assertEqual(res["total"], 1)
        s = self.overview(pending_step=KEYS[0])["summary"]
        self.assertEqual((s["total_customers"], s["in_progress"], s["not_started"]), (2, 1, 1))
        self.assertEqual(self.overview(missing="any")["summary"]["total_customers"], 4)
        self.assertEqual(self.overview(done_step="bogus")["summary"]["total_customers"], 0)

    def test_portal_date_earliest_puts_blank_dates_last(self):
        self.add("none")
        self.add("late", SUBSIDY_APP_DATE="2026-05-01")
        self.add("early", SUBSIDY_APP_DATE="2025-05-01")
        self.assertEqual(self.names(self.overview(sort="portal_date_asc")), ["early", "late", "none"])
        self.assertEqual(self.names(self.overview(sort="portal_date_desc")), ["late", "early", "none"])

    def test_rows_keep_payment_fields(self):
        self.add("payer", SYSTEM_COST=100000, received_payments=[{"amount": 20000, "date": "2026-01-01"}])
        row = self.overview()["data"][0]
        self.assertEqual((row["total_payment"], row["received_payment"], row["remaining_payment"]),
                         (100000, 20000, 80000))
        self.assertEqual(len(row["steps"]), len(KEYS))
        self.assertEqual(row["payment_status"], "due")
        self.assertEqual(row["paid_percent"], 20)

    def test_rows_carry_subsidy_for_payments_users(self):
        # Portal amount wins; Commercial gets ₹0; else by kW (3 kW+ → ₹78,000).
        self.add("a_portal", SOLAR_CAPACITY=3, portal={"subsidy_amount": 60000, "status": "x"})
        self.add("b_comm", SOLAR_CAPACITY=5, INSTALLATION_TYPE="Commercial")
        self.add("c_kw", SOLAR_CAPACITY=2)
        self.add("d_big", SOLAR_CAPACITY=5)
        rows = {r["CONSUMER_NAME"]: r for r in self.overview()["data"]}
        got = {n: (r["subsidy"], r["subsidy_source"]) for n, r in rows.items()}
        self.assertEqual(got, {"a_portal": (60000, "portal"), "b_comm": (0, "commercial"),
                               "c_kw": (60000, "kw"), "d_big": (78000, "kw")})
        self.assertNotIn("portal", rows["a_portal"])  # the portal data itself never goes out
        for r in self.overview(roles=["installation"])["data"]:
            self.assertNotIn("subsidy", r)

    def test_payments_hidden_from_installers(self):
        from fastapi import HTTPException
        self.add("payer", SYSTEM_COST=100000, received_payments=[{"amount": 20000, "date": "2026-01-01"}])
        row = self.overview(roles=["installation"])["data"][0]
        for key in ("total_payment", "received_payment", "received_payments", "payment_status", "paid_percent"):
            self.assertNotIn(key, row)
        for kw in ({"payment": "due"}, {"sort": "money_received"}, {"sort": "money_ahead"}):
            with self.assertRaises(HTTPException) as ctx:
                self.overview(roles=["installation"], **kw)
            self.assertEqual(ctx.exception.status_code, 403)
        # The Manage window's Payment card is theirs too (payments:record).
        detail = run(installations.get_installation(str(self.raw.customers.find_one()["_id"]),
                                                    user={"roles": ["installation"]}))["data"]
        self.assertEqual(detail["received_payment"], 20000)
        self.assertEqual(detail["total_payment"], 100000)

    def test_done_step_filter(self):
        self.add("has_first", done=KEYS[:1])
        self.add("none")
        self.add("no_steps", installation_steps=None)
        self.assertEqual(self.names(self.overview(done_step=KEYS[0])), ["has_first"])
        self.assertEqual(self.overview(done_step="not_a_step")["data"], [])

    def test_done_and_pending_step_combine(self):
        self.add("both", done=KEYS[:2])
        self.add("first_only", done=KEYS[:1])
        res = self.overview(done_step=KEYS[0], pending_step=KEYS[1])
        self.assertEqual(self.names(res), ["first_only"])

    def test_payment_filter_is_calculated_from_amounts(self):
        self.add("paid", **paid(100))
        self.add("overpaid", **paid(120))
        self.add("due", **paid(40))
        self.add("nothing_yet", **paid(0))
        self.add("no_cost", SYSTEM_COST=None)
        self.assertEqual(self.names(self.overview(payment="due")), ["due", "nothing_yet"])
        self.assertEqual(self.names(self.overview(payment="paid")), ["overpaid", "paid"])
        self.assertEqual(self.names(self.overview(payment="no_cost")), ["no_cost"])
        self.assertEqual(self.overview(payment="bogus")["data"], [])
        # The cards follow the payment filter (only the status filter is left out).
        self.assertEqual(self.overview(payment="due")["summary"]["total_customers"], 2)

    def test_database_and_python_payment_maths_agree(self):
        cases = [paid(0), paid(33), paid(100), paid(150), {"SYSTEM_COST": None},
                 {"SYSTEM_COST": 999, "received_payments": []}]
        for i, extra in enumerate(cases):
            self.add(f"c{i}", **extra)
        for row in self.overview(fetch_all=True)["data"]:
            raw = self.raw.customers.find_one({"CONSUMER_NAME": row["CONSUMER_NAME"]})
            # The row's values come from payment_info; the pipeline computed its
            # own for filtering/sorting. Both must match.
            doc = list(self.raw.customers.aggregate(
                installations._overview_base_pipeline({"_id": raw["_id"]})))[0]
            self.assertAlmostEqual(doc["paid_percent"], row["paid_percent"], places=6)
            self.assertEqual(doc["payment_status"], row["payment_status"])

    def test_subsidy_received_but_balance_due(self):
        subsidy = "subsidy_received"
        self.add("owes", done=[subsidy], **paid(50))
        self.add("settled", done=[subsidy], **paid(100))
        self.add("waiting", **paid(50))
        res = self.overview(done_step=subsidy, payment="due")
        self.assertEqual(self.names(res), ["owes"])

    def test_money_received_sort(self):
        # Rupees received, most first — the system cost and the steps done
        # play no part, so ticking a step never moves a customer.
        self.add("big_cost_half", SYSTEM_COST=300000, received_payments=[{"amount": 150000, "date": "2026-01-01"}])
        self.add("small_cost_full", done=KEYS[:5], SYSTEM_COST=100000,
                 received_payments=[{"amount": 100000, "date": "2026-01-01"}])
        self.add("no_cost_paid", SYSTEM_COST=None, received_payments=[{"amount": 20000, "date": "2026-01-01"}])
        self.add("nothing")
        self.assertEqual(self.names(self.overview(sort="money_received")),
                         ["big_cost_half", "small_cost_full", "no_cost_paid", "nothing"])
        # Ticking more steps leaves the order alone.
        self.raw.customers.update_one({"CONSUMER_NAME": "big_cost_half"},
                                      {"$set": {"installation_steps": _steps(KEYS[:-1])}})
        self.assertEqual(self.names(self.overview(sort="money_received"))[0], "big_cost_half")

    def test_retired_money_ahead_sort_answers_money_received(self):
        self.add("less", **paid(20))
        self.add("more", **paid(80))
        self.assertNotIn("money_ahead", installations.SORTS)
        self.assertEqual(self.names(self.overview(sort="money_ahead")), ["more", "less"])

    def test_money_received_sort_pages_and_filters(self):
        for i in range(5):
            self.add(f"c{i}", **paid(i * 20))
        first = self.names(self.overview(sort="money_received", limit=2))
        second = self.names(self.overview(sort="money_received", limit=2, page=2))
        self.assertEqual(first + second, ["c4", "c3", "c2", "c1"])
        res = self.overview(sort="money_received", status="not_started", fetch_all=True)
        self.assertEqual(self.names(res), ["c4", "c3", "c2", "c1", "c0"])

    def test_rts_or_net_meter_moves_off_in_progress(self):
        before_rts = KEYS[:KEYS.index("rts_upload")]
        self.add("site_done", done=before_rts)
        self.add("rts", done=before_rts + ["rts_upload"])
        self.add("net_meter_only", done=["structure", "net_meter"])
        self.add("waiting_subsidy", done=[k for k in KEYS if k != "subsidy_received"])
        self.add("all", done=KEYS)
        res = self.overview(fetch_all=True)
        got = {r["CONSUMER_NAME"]: r["overall_status"] for r in res["data"]}
        self.assertEqual(got, {"site_done": "in_progress", "rts": "rts_subsidy",
                               "net_meter_only": "rts_subsidy", "waiting_subsidy": "rts_subsidy",
                               "all": "completed"})
        s = res["summary"]
        self.assertEqual((s["not_started"], s["in_progress"], s["rts_subsidy"], s["completed"]), (0, 1, 3, 1))
        self.assertEqual(sorted(self.names(self.overview(status="rts_subsidy"))),
                         ["net_meter_only", "rts", "waiting_subsidy"])
        self.assertEqual(self.names(self.overview(status="in_progress")), ["site_done"])

    def full(self):
        """Every expected field filled in."""
        from app.models.customer import EXPECTED_CUSTOMER_FIELDS
        return {k: 1 for k in EXPECTED_CUSTOMER_FIELDS if k not in ("CONSUMER_NAME", "DEALER_NAME")}

    def test_rows_carry_no_missing_fields(self):
        # The "N missing" badge is gone, so rows no longer list blank fields.
        self.add("gaps", PIN_CODE=None)
        self.assertNotIn("missing_fields", self.overview()["data"][0])

    def test_missing_filter_any_and_by_field(self):
        self.add("complete", **self.full())
        self.add("no_pin", **{**self.full(), "PIN_CODE": None})
        self.add("bare")  # only name + dealer
        self.assertEqual(sorted(self.names(self.overview(missing="any"))), ["bare", "no_pin"])
        self.assertEqual(sorted(self.names(self.overview(missing="PIN_CODE"))), ["bare", "no_pin"])
        self.assertEqual(self.names(self.overview(missing="CONSUMER_ADDRESS")), ["bare"])
        res = self.overview(missing="any")
        self.assertIn({"key": "PIN_CODE", "label": "Pin Code"}, res["expected_fields"])

    def test_rows_carry_installation_type(self):
        self.add("home", INSTALLATION_TYPE="Residential", SUBSIDY_APP_NO="NP-MHSED26-0001")
        self.add("shop", INSTALLATION_TYPE="Commercial")
        self.add("unknown")
        rows = {r["CONSUMER_NAME"]: r for r in self.overview()["data"]}
        self.assertEqual(rows["home"]["INSTALLATION_TYPE"], "Residential")
        self.assertEqual(rows["shop"]["INSTALLATION_TYPE"], "Commercial")
        self.assertIsNone(rows["unknown"]["INSTALLATION_TYPE"])
        self.assertEqual(rows["home"]["SUBSIDY_APP_NO"], "NP-MHSED26-0001")
        self.assertIsNone(rows["unknown"]["SUBSIDY_APP_NO"])

    def test_bank_loan_and_name_change_badges_and_filter(self):
        self.add("loan", BANK_LOAN="State Bank of India")
        self.add("renamed", NAME_CHANGE=True)
        self.add("both", BANK_LOAN="Bajaj Finance", NAME_CHANGE=True)
        self.add("plain", BANK_LOAN=None, NAME_CHANGE=False)
        self.add("blank_bank", BANK_LOAN="")
        rows = {r["CONSUMER_NAME"]: r for r in self.overview()["data"]}
        self.assertEqual(rows["loan"]["BANK_LOAN"], "State Bank of India")
        self.assertFalse(rows["loan"]["NAME_CHANGE"])
        self.assertTrue(rows["renamed"]["NAME_CHANGE"])
        self.assertIsNone(rows["blank_bank"]["BANK_LOAN"])
        res = self.overview(flag="bank_loan")
        self.assertEqual(sorted(self.names(res)), ["both", "loan"])
        self.assertEqual(res["summary"]["total_customers"], 2)
        self.assertEqual(sorted(self.names(self.overview(flag="name_change"))), ["both", "renamed"])
        from fastapi import HTTPException
        with self.assertRaises(HTTPException):
            self.overview(flag="nope")

    def test_bank_filter_and_customers_per_bank(self):
        self.add("sbi1", BANK_LOAN="State Bank of India")
        self.add("sbi2", BANK_LOAN="STATE BANK OF INDIA", done=KEYS[:1])
        self.add("bajaj", BANK_LOAN="Bajaj Finance", DEALER_NAME="Om")
        self.add("plain", BANK_LOAN=None)
        self.add("blank", BANK_LOAN="")
        self.add("unset")
        self.assertNotIn("banks", self.overview())
        res = self.overview(banks=True, bank="state bank of india")
        self.assertEqual(sorted(self.names(res)), ["sbi1", "sbi2"])
        self.assertEqual((res["total"], res["summary"]["total_customers"]), (2, 2))
        # Picking a bank doesn't narrow the other banks' counts.
        self.assertEqual(res["banks"]["none"], 3)
        self.assertEqual([(b["name"].lower(), b["count"]) for b in res["banks"]["list"]],
                         [("state bank of india", 2), ("bajaj finance", 1)])
        self.assertEqual(sorted(self.names(self.overview(bank="any"))), ["bajaj", "sbi1", "sbi2"])
        self.assertEqual(sorted(self.names(self.overview(bank="none"))), ["blank", "plain", "unset"])
        self.assertEqual(self.names(self.overview(bank="Nope Bank")), [])
        # The other filters, status too, do: a count is the rows picking it shows.
        res = self.overview(banks=True, status="in_progress", bank="State Bank of India")
        self.assertEqual([b["count"] for b in res["banks"]["list"]], [1])
        self.assertEqual((res["banks"]["none"], res["total"]), (0, 1))
        self.assertEqual(res["summary"]["total_customers"], 2)
        res = self.overview(banks=True, dealer="Om")
        self.assertEqual(res["banks"], {"none": 0, "list": [{"name": "Bajaj Finance", "count": 1}]})
        self.assertEqual(self.overview(banks=True, pending_step="nope")["banks"], {"none": 0, "list": []})

    def test_portal_stage_badge_and_filter(self):
        # The stored stage; none (never synced) or an unknown one reads as not on portal.
        self.add("inspect", portal_stage="inspection")
        self.add("agree", portal_stage="agreement")
        self.add("request", portal_stage="subsidy_request")
        self.add("never")
        self.add("odd", portal_stage="nonsense", INSPECTION_DONE=True)
        rows = {r["CONSUMER_NAME"]: r["portal_stage"] for r in self.overview()["data"]}
        self.assertEqual(rows, {"inspect": "inspection", "agree": "agreement", "request": "subsidy_request",
                                "never": "not_on_portal", "odd": "not_on_portal"})
        self.assertNotIn("INSPECTION_DONE", self.overview()["data"][0])
        got = self.overview(portal_stage="inspection")
        self.assertEqual(self.names(got), ["inspect"])
        self.assertEqual(got["summary"]["total_customers"], 1)
        self.assertEqual(sorted(self.names(self.overview(portal_stage="not_on_portal"))), ["never", "odd"])
        self.assertEqual(sorted(self.names(self.overview(portal_stage="ours"))), ["agree", "request"])
        self.add("submit", portal_stage="installation")
        self.assertEqual(sorted(self.names(self.overview(portal_stage="agreement_installation"))), ["agree", "submit"])
        # Combines with a search.
        self.assertEqual(self.names(self.overview(portal_stage="ours", search="agree")), ["agree"])
        from fastapi import HTTPException
        with self.assertRaises(HTTPException):
            self.overview(portal_stage="nope")

    def test_retired_missing_sort_falls_back_to_registered(self):
        # A tab still open on the old page may send the removed sort.
        self.add("older", SUBSIDY_APP_DATE="2026-04-02", REGISTERED_DATE="2026-04-02")
        self.add("newer", SUBSIDY_APP_DATE="2026-05-02", REGISTERED_DATE="2026-05-02")
        self.assertNotIn("missing_desc", installations.SORTS)
        self.assertEqual(self.names(self.overview(sort="missing_desc")), ["newer", "older"])

    def test_unknown_missing_field_rejected(self):
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as ctx:
            self.overview(missing="AGREEMENT_SYSTEM_COST")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_one_database_pass_per_page(self):
        for i in range(5):
            self.add(f"c{i}", done=KEYS[:i])
        database.db.customers.aggregations = 0
        res = self.overview(limit=2, page=2)
        self.assertEqual(database.db.customers.aggregations, 1)
        self.assertEqual(res["total"], 5)
        self.assertEqual(len(res["data"]), 2)
        self.assertEqual(res["summary"]["total_customers"], 5)

    def test_summary_meta_and_rows_can_be_left_out(self):
        for i in range(3):
            self.add(f"c{i}", done=KEYS[:i])
        full = self.overview()
        lean = self.overview(summary=False, meta=False)
        self.assertNotIn("summary", lean)
        self.assertNotIn("steps", lean)
        self.assertNotIn("expected_fields", lean)
        self.assertEqual(lean["data"], full["data"])
        self.assertEqual(lean["total"], full["total"])
        counts = self.overview(rows=False)   # the Dashboard: counts only
        self.assertEqual(counts["data"], [])
        self.assertEqual(counts["summary"], full["summary"])
        self.assertEqual(counts["steps"], full["steps"])

    def test_row_steps_carry_only_per_customer_fields(self):
        self.add("a", done=["structure"])
        step = self.overview()["data"][0]["steps"][0]
        self.assertEqual(set(step), {"key", "status", "completed_date", "performed_by"})
        self.assertEqual((step["key"], step["status"]), ("structure", "done"))

    def test_fetch_all_with_summary_and_filters(self):
        for i in range(4):
            self.add(f"c{i}", done=KEYS[:i])
        res = self.overview(fetch_all=True, status="in_progress")
        self.assertEqual(res["total"], 3)
        self.assertEqual(len(res["data"]), 3)
        self.assertEqual(res["summary"]["total_customers"], 4)

    def test_pending_step_carries_assigned_worker(self):
        # A pending step whose Today job has a worker shows amber: the row's
        # step carries `assigned_to`. Done steps and unassigned ones don't.
        self.add("a", done=["structure"], today_assign={
            "structure": {"name": "Ravi"}, "wiring": {"name": "Sunil"}, "panels": {"name": ""}})
        steps = {s["key"]: s for s in self.overview()["data"][0]["steps"]}
        self.assertNotIn("assigned_to", steps["structure"])          # done
        self.assertEqual(steps["wiring"].get("assigned_to"), "Sunil")
        self.assertEqual(steps["inverter"].get("assigned_to"), "Sunil")  # same job as wiring
        self.assertNotIn("assigned_to", steps["panels"])              # blank name
        self.assertNotIn("assigned_to", steps["net_meter"])           # not assigned

    def test_unknown_sort_rejected(self):
        from fastapi import HTTPException
        with self.assertRaises(HTTPException) as ctx:
            self.overview(sort="bogus")
        self.assertEqual(ctx.exception.status_code, 400)


if __name__ == "__main__":
    unittest.main()
