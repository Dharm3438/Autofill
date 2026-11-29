"""
scripts/db_backup.py: a snapshot restores to exactly the same data. Run from backend/:

    pip install mongomock
    venv\\Scripts\\python -m unittest tests.test_db_backup -v
"""
import os
import shutil
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
sys.path.insert(0, str(BACKEND / "scripts"))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

try:
    import mongomock
except ImportError:  # pragma: no cover
    mongomock = None

from bson import ObjectId  # noqa: E402

import db_backup  # noqa: E402


@unittest.skipIf(mongomock is None, "pip install mongomock")
class DbBackupTest(unittest.TestCase):
    def setUp(self):
        self.client = mongomock.MongoClient()
        self.db = self.client[db_backup.LIVE_DB]
        self.tmp = Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.cust_id = ObjectId()
        self.db.customers.insert_one({
            "_id": self.cust_id, "CONSUMER_NAME": "A", "CONSUMER_NO": "0919", "SYSTEM_COST": 150000,
            "SOLAR_CAPACITY": 3.0, "NAME_CHANGE": False, "PIN_CODE": None,
            "created_at": datetime(2026, 1, 2, 3, 4, 5),
            "received_payments": [{"amount": 1000, "date": "2026-01-03"}],
        })
        self.db.customers.create_index("CONSUMER_NO", unique=True)
        self.db.catalog_items.insert_one({"type": "district", "value": "Jalgaon", "key": "jalgaon"})
        self.db.users.insert_one({"email": "a@b.c", "password_hash": "old"})
        self.db.auth_codes.insert_one({"purpose": "x"})

    def _backup(self, name="snap"):
        return db_backup.backup(self.db, self.tmp / name, quiet=True)

    def test_backup_skips_short_lived_auth_data(self):
        manifest = db_backup.load_manifest(self._backup())
        self.assertIn("users", manifest["collections"])
        self.assertNotIn("auth_codes", manifest["collections"])
        self.assertEqual(manifest["collections"]["customers"]["count"], 1)

    def test_types_survive_a_round_trip(self):
        doc = db_backup.load_collection(self._backup(), "customers")[0]
        self.assertEqual(doc["_id"], self.cust_id)
        self.assertIsInstance(doc["SYSTEM_COST"], int)
        self.assertIsInstance(doc["SOLAR_CAPACITY"], float)
        self.assertIsInstance(doc["created_at"], datetime)
        self.assertEqual(doc["CONSUMER_NO"], "0919")  # leading zero kept
        self.assertIsNone(doc["PIN_CODE"])

    def test_restore_undoes_a_bad_import(self):
        snap = self._backup()
        # A "bad import": adds customers, changes one, adds a catalog item, and a user changes password.
        self.db.customers.insert_many([{"CONSUMER_NO": str(i)} for i in range(5)])
        self.db.customers.update_one({"_id": self.cust_id}, {"$set": {"SYSTEM_COST": 1}})
        self.db.catalog_items.insert_one({"type": "city", "value": "New", "key": "new"})
        self.db.users.update_one({}, {"$set": {"password_hash": "new"}})

        db_backup.restore(self.client, snap, confirm=False, safety_dir=self.tmp / "safety")

        db_backup.verify(snap, self.db, db_backup.CUSTOMER_DATA[:1] + ("catalog_items",))
        self.assertEqual(self.db.customers.count_documents({}), 1)
        self.assertEqual(self.db.customers.find_one()["SYSTEM_COST"], 150000)
        self.assertEqual(self.db.catalog_items.count_documents({}), 1)
        # Users untouched by default.
        self.assertEqual(self.db.users.find_one()["password_hash"], "new")
        # The state before the restore was saved, including the bad import.
        self.assertEqual(db_backup.load_manifest(self.tmp / "safety")["collections"]["customers"]["count"], 6)

    def test_restore_into_a_test_db_recreates_indexes_and_leaves_live_alone(self):
        snap = self._backup()
        db_backup.restore(self.client, snap, target_db="solar_docs_restore_test")
        test_db = self.client["solar_docs_restore_test"]
        db_backup.verify(snap, test_db, ["customers", "catalog_items"])
        self.assertIn("CONSUMER_NO_1", test_db.customers.index_information())
        self.assertEqual(self.db.customers.count_documents({}), 1)

    def test_live_restore_asks_first(self):
        snap = self._backup()
        self.db.customers.insert_one({"CONSUMER_NO": "x"})
        with mock.patch("builtins.input", return_value="no"), self.assertRaises(SystemExit):
            db_backup.restore(self.client, snap, safety_dir=self.tmp / "safety")
        self.assertEqual(self.db.customers.count_documents({}), 2)

    def test_verify_spots_differences_and_tampering(self):
        snap = self._backup()
        self.db.customers.update_one({}, {"$set": {"SYSTEM_COST": 150000.0}})  # int -> float counts
        with self.assertRaises(SystemExit):
            db_backup.verify(snap, self.db, ["customers"])
        f = snap / "customers.json"
        f.write_text(f.read_text(encoding="utf-8").replace('"A"', '"B"'), encoding="utf-8")
        with self.assertRaises(SystemExit):
            db_backup.verify(snap)

    def test_users_need_explicit_flag(self):
        snap = self._backup()
        with self.assertRaises(SystemExit):
            db_backup.restore(self.client, snap, target_db="x_test", collections=["users"])
        db_backup.restore(self.client, snap, target_db="x_test", include_users=True)
        self.assertEqual(self.client["x_test"].users.count_documents({}), 1)

    def test_drop_test_db_refuses_live(self):
        with self.assertRaises(SystemExit):
            db_backup.drop_test_db(self.client, "solar_docs")


if __name__ == "__main__":
    unittest.main()
