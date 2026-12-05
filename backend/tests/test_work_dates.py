"""Step / payment dates must be real days (not in the future, not before 2020),
and the Workers list is kept in memory but dropped when the catalog changes.

Run: python -m unittest tests.test_work_dates (endpoint tests need mongomock).
"""
import sys
import unittest
from datetime import timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from fastapi import HTTPException  # noqa: E402

from app.core import database  # noqa: E402
from app.core.localtime import local_today  # noqa: E402
from app.models.installation import (  # noqa: E402
    InstallationGroupUpdate, InstallationStepUpdate, PaymentUpdate, check_work_day,
)
from app.routers import installations  # noqa: E402
from app.services import workers  # noqa: E402
from app.services.receipts import bad_payment_date  # noqa: E402
from test_permissions import make_user, run  # noqa: E402
from test_receipts import _Coll  # noqa: E402

TODAY = local_today().isoformat()
TOMORROW = (local_today() + timedelta(days=1)).isoformat()


class CheckWorkDayTest(unittest.TestCase):
    def test_today_and_past_days_are_fine(self):
        check_work_day(TODAY)
        check_work_day("2020-01-01")
        check_work_day(None)
        check_work_day("")

    def test_future_and_too_old_are_refused(self):
        with self.assertRaisesRegex(ValueError, "future"):
            check_work_day(TOMORROW)
        with self.assertRaisesRegex(ValueError, "before 01-01-2020"):
            check_work_day("2019-12-31")

    def test_an_unchanged_saved_date_is_kept(self):
        check_work_day("2019-05-05", current="2019-05-05")


class BadPaymentDateTest(unittest.TestCase):
    def test_new_payment_in_the_future(self):
        self.assertIn("Payment 2", bad_payment_date([], [{"date": TODAY}, {"date": TOMORROW}]))

    def test_saved_old_dates_stay(self):
        stored = [{"date": "2018-03-01", "receipt_no": "RA/17-18/0001"}, {"date": "2019-01-01"}]
        same = [{"date": "2018-03-01", "receipt_no": "RA/17-18/0001"}, {"date": "2019-01-01"}]
        self.assertIsNone(bad_payment_date(stored, same))

    def test_changing_a_saved_date_to_a_bad_one(self):
        stored = [{"date": "2026-01-01", "receipt_no": "RA/25-26/0001"}]
        self.assertIn("before", bad_payment_date(stored, [{"date": "1926-01-01", "receipt_no": "RA/25-26/0001"}]))


@unittest.skipIf(mongomock is None, "pip install mongomock")
class EndpointTest(unittest.TestCase):
    def setUp(self):
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "counters": _Coll(self.raw.counters),
            "catalog_items": _Coll(self.raw.catalog_items),
        })()
        self.admin = make_user("admin")
        self.oid = self.raw.customers.insert_one({"CONSUMER_NAME": "Amit", "SYSTEM_COST": 100000}).inserted_id
        self.id = str(self.oid)

    def step(self, **body):
        return run(installations.update_installation_step(
            self.id, "structure", InstallationStepUpdate(status="done", **body), user=self.admin))

    def test_step_date_in_the_future_is_422(self):
        with self.assertRaises(HTTPException) as cm:
            self.step(completed_date=TOMORROW)
        self.assertEqual(cm.exception.status_code, 422)
        self.step(completed_date=TODAY)

    def test_step_with_an_old_saved_date_can_be_resaved(self):
        self.raw.customers.update_one({"_id": self.oid}, {"$set": {"installation_steps": [
            {"key": "structure", "status": "done", "completed_date": "2019-02-02", "performed_by": None}]}})
        self.step(completed_date="2019-02-02")

    def test_group_date_in_the_future_is_422(self):
        body = InstallationGroupUpdate(done_keys=["wiring"], completed_date=TOMORROW)
        with self.assertRaises(HTTPException) as cm:
            run(installations.update_installation_group(self.id, "wiring", body, user=self.admin))
        self.assertEqual(cm.exception.status_code, 422)

    def test_payment_date_in_the_future_is_422(self):
        body = PaymentUpdate(received_payments=[{"amount": 5000, "date": TOMORROW, "mode": "cash"}],
                             base_payments=[])
        with self.assertRaises(HTTPException) as cm:
            run(installations.update_installation_payment(self.id, body, user=self.admin))
        self.assertEqual(cm.exception.status_code, 422)


@unittest.skipIf(mongomock is None, "pip install mongomock")
class WorkersCacheTest(unittest.TestCase):
    def setUp(self):
        workers.forget_workers()
        self.raw = mongomock.MongoClient().db
        self.reads = 0
        test = self

        class Counting(_Coll):
            def find(self, *a, **k):
                test.reads += 1
                return super().find(*a, **k)

        self.db = type("DB", (), {"catalog_items": Counting(self.raw.catalog_items)})()
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Anil", "active": True})

    def tearDown(self):
        workers.forget_workers()

    def test_read_once_then_from_memory(self):
        self.assertIn("Anil", run(workers.site_worker_names(self.db)))
        run(workers.site_worker_names(self.db))
        self.assertEqual(self.reads, 1)

    def test_forget_reads_again(self):
        run(workers.site_worker_names(self.db))
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Babu", "active": True})
        workers.forget_workers()
        self.assertIn("Babu", run(workers.site_worker_names(self.db)))
        self.assertEqual(self.reads, 2)

    def test_another_database_never_sees_it(self):
        run(workers.site_worker_names(self.db))
        other = mongomock.MongoClient().db
        other_db = type("DB", (), {"catalog_items": _Coll(other.catalog_items)})()
        self.assertNotIn("Anil", run(workers.site_worker_names(other_db)))


if __name__ == "__main__":
    unittest.main()
