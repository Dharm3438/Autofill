"""
Installations → Manage: admins see and change the Today page's worker
assignments from the Manage window (GET /api/installations/{id} → `assign`).
Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest discover -s tests -p "test_manage_assign.py" -v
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
from app.routers import installations, today  # noqa: E402
from app.services.workers import forget_workers  # noqa: E402
from test_new_customer_focus import _Coll, steps  # noqa: E402
from test_permissions import make_user, run  # noqa: E402


@unittest.skipIf(mongomock is None, "pip install mongomock")
class ManageAssignTest(unittest.TestCase):
    def setUp(self):
        forget_workers()
        self.raw = mongomock.MongoClient().db
        database.db = type("DB", (), {
            "customers": _Coll(self.raw.customers),
            "catalog_items": _Coll(self.raw.catalog_items),
            "activity_log": _Coll(self.raw.activity_log),
        })()
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Pranav", "active": True, "phone": "9876543210"})
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Ravi", "active": True})
        self.raw.catalog_items.insert_one({"type": "worker", "value": "Ayush", "active": True, "tasks": ["documents"]})
        self.cid = str(self.raw.customers.insert_one({
            "CONSUMER_NAME": "Amit Patil", "CONSUMER_PHONE": "9123456789", "CONSUMER_ADDRESS": "Main Road",
            "INSTALLATION_CITY": "Pachora", "PIN_CODE": "424201", "DEALER_NAME": "Shree Solar",
            "installation_steps": steps([]), "INVERTER_MAKE": "Growatt", "INVERTER_CAPACITY": 3.0,
            "received_payments": [{"amount": 5000, "date": "2026-12-01", "mode": "cash"}], "SYSTEM_COST": 100000,
        }).inserted_id)
        self.admin = make_user("admin")

    def manage(self, user):
        return run(installations.get_installation(self.cid, user=user))["data"]

    def assign(self, job, worker):
        run(today.assign_worker(today.AssignBody(customer_id=self.cid, job=job, worker=worker), user=self.admin))

    def test_admin_gets_assignments_others_do_not(self):
        data = self.manage(self.admin)
        a = data["assign"]
        self.assertEqual(a["step_job"]["structure"], "structure")
        self.assertEqual(a["step_job"]["cement_grouting"], "grouting")
        self.assertEqual(a["step_job"]["document_upload"], "office")
        self.assertEqual(a["step_job"]["dcr_ready"], "dcr_rts")
        self.assertEqual(a["step_job"]["rts_upload"], "dcr_rts")
        self.assertEqual(a["step_job"]["net_meter"], "net_meter")
        self.assertNotIn("subsidy_received", a["step_job"])
        self.assertEqual(a["workers"]["structure"], ["Pranav", "Ravi"])
        self.assertEqual(a["workers"]["office"], ["Ayush"])
        self.assertNotIn("dcr_rts", a["workers"])   # nobody is set to do DCR & RTS
        self.assertEqual(a["person"]["assigned"], {})
        self.assertEqual(a["person"]["name"], "Amit Patil")
        self.assertEqual(a["person"]["dealer"], "Shree Solar")
        self.assertNotIn("received", a["person"])   # no money in the worker's record
        self.assertEqual(a["phones"]["Pranav"], "9876543210")
        # The payment fields still come whole (no projection clash with the Today fields).
        self.assertEqual(data["received_payments"][0]["amount"], 5000)
        for roles in (("installation",), ("documents",), ("data_entry", "installation")):
            self.assertNotIn("assign", self.manage(make_user(*roles)), roles)

    def test_wiring_group_parts_map_to_wiring(self):
        a = self.manage(self.admin)["assign"]
        for key in today.WIRING_KEYS:
            self.assertEqual(a["step_job"][key], "wiring")
        # Wiring & inverter is one job: the inverter step's box is the same assignment.
        self.assertEqual(a["step_job"]["inverter"], "wiring")
        self.assertNotIn("inverter", a["workers"])


    def test_assigning_shows_in_manage_and_on_today(self):
        self.assign("structure", "Ravi")
        self.assertEqual(self.manage(self.admin)["assign"]["person"]["assigned"], {"structure": "Ravi"})
        board = run(today.today_board(user=self.admin))["data"]
        self.assertEqual(board["customers"][self.cid]["assigned"], {"structure": "Ravi"})
        self.assign("structure", None)
        self.assertEqual(self.manage(self.admin)["assign"]["person"]["assigned"], {})


@unittest.skipIf(mongomock is None, "pip install mongomock")
class MergeInverterAssignmentsTest(unittest.TestCase):
    def test_old_inverter_assignments_join_wiring(self):
        raw = mongomock.MongoClient().db
        db = type("DB", (), {"customers": _Coll(raw.customers)})()
        only_inv = raw.customers.insert_one({"today_assign": {"inverter": {"name": "Ramesh", "at": "x"}}}).inserted_id
        both = raw.customers.insert_one({"today_assign": {"inverter": {"name": "Ramesh"},
                                                          "wiring": {"name": "Sunil"}}}).inserted_id
        none = raw.customers.insert_one({"today_assign": {"panels": {"name": "Sunil"}}}).inserted_id
        self.assertEqual(run(database.merge_inverter_assignments(db)), 2)
        self.assertEqual(raw.customers.find_one({"_id": only_inv})["today_assign"],
                         {"wiring": {"name": "Ramesh", "at": "x"}})
        self.assertEqual(raw.customers.find_one({"_id": both})["today_assign"], {"wiring": {"name": "Sunil"}})
        self.assertEqual(raw.customers.find_one({"_id": none})["today_assign"], {"panels": {"name": "Sunil"}})
        self.assertEqual(run(database.merge_inverter_assignments(db)), 0)   # runs once, then nothing to do


if __name__ == "__main__":
    unittest.main()
