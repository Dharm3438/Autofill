"""scripts/fill_portal_app_no.py: portal application numbers onto customers by consumer number."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import mongomock  # noqa: E402

from fill_portal_app_no import apply, plan  # noqa: E402


def row(n, app_no, cno, name="RAM PATIL", phone="9000000001"):
    return {"excel_row": n, "app_no": app_no, "consumer_no": cno, "name": name, "phone": phone, "status": "x"}


def cust(i, cno, app_no=None, name="Ram Patil", phone="9000000001"):
    return {"_id": i, "CONSUMER_NO": cno, "SUBSIDY_APP_NO": app_no, "CONSUMER_NAME": name, "CONSUMER_PHONE": phone}


class PlanTest(unittest.TestCase):
    def test_fill_replace_same(self):
        rows = [row(2, "NP-MHSED26-1", "111"), row(3, "NP-MHSED26-2", "222"), row(4, "NP-MHSED26-3", "333")]
        customers = [cust(1, "111"), cust(2, "222-U2", "NP-HSED26-2"), cust(3, "333", "NP-MHSED26-3")]
        p = plan(rows, customers)
        self.assertEqual([c["customer"]["_id"] for c in p["filled"]], [1])
        self.assertEqual([(c["old"], c["new"]) for c in p["replaced"]], [("NP-HSED26-2", "NP-MHSED26-2")])
        self.assertEqual(len(p["same"]), 1)
        self.assertEqual(p["still_blank"], [])

    def test_clash_is_skipped(self):
        # the portal number is already on a customer the portal list doesn't move
        rows = [row(2, "NP-MHSED26-1", "111")]
        customers = [cust(1, "111"), cust(2, "999", "NP-MHSED26-1")]
        p = plan(rows, customers)
        self.assertEqual(p["changes"], [])
        self.assertEqual(len(p["clash"]), 1)

    def test_swap_is_allowed(self):
        rows = [row(2, "NP-B", "111"), row(3, "NP-A", "222")]
        customers = [cust(1, "111", "NP-A"), cust(2, "222", "NP-B")]
        p = plan(rows, customers)
        self.assertEqual(len(p["replaced"]), 2)
        db = mongomock.MongoClient().db
        db.customers.insert_many([dict(c) for c in customers])
        res = apply(db, p["changes"], {"_id": "u", "name": "Admin"}, "list.xlsx")
        self.assertEqual(len(res["done"]), 2)
        self.assertEqual(db.customers.find_one({"_id": 1})["SUBSIDY_APP_NO"], "NP-B")
        self.assertEqual(db.customers.find_one({"_id": 2})["SUBSIDY_APP_NO"], "NP-A")
        log = db.activity_log.find_one({"customer_id": "1"})
        self.assertEqual(log["detail"]["changes"]["SUBSIDY_APP_NO"], {"from": "NP-A", "to": "NP-B"})

    def test_ambiguous(self):
        rows = [row(2, "NP-1", "111"), row(3, "NP-2", "111"), row(4, "NP-3", "222")]
        customers = [cust(1, "111"), cust(2, "222"), cust(3, "222")]
        p = plan(rows, customers)
        self.assertEqual(p["changes"], [])
        self.assertEqual(len(p["ambiguous_file"]), 1)
        self.assertEqual(len(p["many_customers"]), 1)

    def test_edit_meanwhile_is_not_overwritten(self):
        customers = [cust(1, "111", "NP-OLD")]
        p = plan([row(2, "NP-NEW", "111")], customers)
        db = mongomock.MongoClient().db
        db.customers.insert_one(cust(1, "111", "NP-SOMEONE"))
        res = apply(db, p["changes"], {"_id": "u"}, "f")
        self.assertEqual(res["done"], [])
        self.assertEqual(db.customers.find_one({"_id": 1})["SUBSIDY_APP_NO"], "NP-SOMEONE")


if __name__ == "__main__":
    unittest.main()
