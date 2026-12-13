"""
scripts/sync_portal_dates.py: SUBSIDY_APP_DATE follows the portal list's
"Submitted On", matched by consumer number. Run from backend/:

    venv\\Scripts\\python -m unittest discover -s tests -p "test_sync_portal_dates.py" -v
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts"))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

import sync_portal_dates  # noqa: E402


class PlanTest(unittest.TestCase):
    def test_only_differing_dates_by_consumer_number(self):
        rows = [{"consumer_no": "111111111111", "submitted_on": "05-12-26"},
                {"consumer_no": "222222222222", "submitted_on": "21-09-26"},
                {"consumer_no": "333333333333", "submitted_on": "01-12-26"},
                {"consumer_no": "444444444444", "submitted_on": "02-12-26"},  # listed twice
                {"consumer_no": "444444444444", "submitted_on": "03-12-26"},
                {"consumer_no": "555555555555", "submitted_on": "not a date"}]
        app = [{"_id": 1, "CONSUMER_NO": "111111111111-U2", "SUBSIDY_APP_DATE": "2026-11-05"},
               {"_id": 2, "CONSUMER_NO": "222222222222", "SUBSIDY_APP_DATE": "2026-09-21"},
               {"_id": 3, "CONSUMER_NO": "333333333333", "SUBSIDY_APP_DATE": None},
               {"_id": 4, "CONSUMER_NO": "444444444444", "SUBSIDY_APP_DATE": None},
               {"_id": 5, "CONSUMER_NO": "555555555555", "SUBSIDY_APP_DATE": None},
               {"_id": 6, "CONSUMER_NO": "666666666666", "SUBSIDY_APP_DATE": "2026-10-01"}]
        got = {ch["customer"]["_id"]: (ch["old"], ch["new"]) for ch in sync_portal_dates.plan(rows, app)}
        self.assertEqual(got, {1: ("2026-11-05", "2026-12-05"), 3: (None, "2026-12-01")})


@unittest.skipIf(mongomock is None, "pip install mongomock")
class ApplyTest(unittest.TestCase):
    def test_sets_date_registered_category_and_logs(self):
        db = mongomock.MongoClient().db
        db.customers.insert_many([
            {"_id": 1, "CONSUMER_NAME": "A", "SUBSIDY_APP_DATE": "2026-03-10", "CONSUMER_APP_DATE": "2026-03-01",
             "REGISTERED_DATE": "2026-03-10", "customer_category": "old"},
            {"_id": 2, "CONSUMER_NAME": "B", "SUBSIDY_APP_DATE": "2026-11-01", "REGISTERED_DATE": "2026-11-01"},
        ])
        customers = list(db.customers.find({}, sync_portal_dates.FIELDS))
        changes = [{"customer": customers[0], "old": "2026-03-10", "new": "2026-12-02"},
                   {"customer": customers[1], "old": "2026-10-01", "new": "2026-12-03"}]  # stale read
        self.assertEqual(sync_portal_dates.apply(db, changes), 1)

        a = db.customers.find_one({"_id": 1})
        self.assertEqual((a["SUBSIDY_APP_DATE"], a["REGISTERED_DATE"], a["customer_category"]),
                         ("2026-12-02", "2026-12-02", "new"))
        self.assertEqual(a["CONSUMER_APP_DATE"], "2026-03-01")
        self.assertEqual(db.customers.find_one({"_id": 2})["SUBSIDY_APP_DATE"], "2026-11-01")

        log = list(db.activity_log.find())
        self.assertEqual(len(log), 1)
        self.assertEqual(log[0]["action"], "customer_updated")
        self.assertEqual(log[0]["detail"]["changes"]["SUBSIDY_APP_DATE"], {"from": "2026-03-10", "to": "2026-12-02"})


if __name__ == "__main__":
    unittest.main()
