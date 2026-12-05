"""R2 storage housekeeping: nothing left behind, nothing lost on a hiccup."""
import asyncio
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from botocore.exceptions import ClientError

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.routers import customers  # noqa: E402
from app.services import doc_generation, storage  # noqa: E402
from scripts import r2_orphans  # noqa: E402


def _client_error(code: str) -> ClientError:
    return ClientError({"Error": {"Code": code, "Message": code}}, "HeadObject")


class ObjectExistsTest(unittest.TestCase):
    def _with_head(self, side_effect):
        client = mock.Mock()
        client.head_object.side_effect = side_effect
        return mock.patch.object(storage, "_client", lambda: client)

    def test_present(self):
        with self._with_head(None):
            self.assertTrue(storage.object_exists("customers/a/uploads/dcr.pdf"))

    def test_missing_is_false(self):
        for code in ("404", "NoSuchKey", "NotFound"):
            with self._with_head(_client_error(code)):
                self.assertFalse(storage.object_exists("customers/a/x.pdf"))

    def test_other_errors_raise(self):
        # A hiccup must not read as "not uploaded" (it was written to the flags).
        for code in ("403", "AccessDenied", "500", "SlowDown"):
            with self._with_head(_client_error(code)), self.assertRaises(ClientError):
                storage.object_exists("customers/a/x.pdf")


class DeletePrefixGuardTest(unittest.TestCase):
    def test_refuses_anything_but_one_customer_folder(self):
        for bad in ("", "customers/", "customers", "customers/abc", "other/abc/", "customers//"):
            with self.assertRaises(ValueError, msg=bad):
                storage.delete_prefix(bad)

    def test_deletes_one_folder(self):
        client = mock.Mock()
        client.get_paginator.return_value.paginate.return_value = [
            {"Contents": [{"Key": "customers/abc/a.pdf"}, {"Key": "customers/abc/uploads/dcr.pdf"}]}]
        with mock.patch.object(storage, "_client", lambda: client):
            storage.delete_prefix("customers/abc/")
        client.get_paginator.return_value.paginate.assert_called_once_with(
            Bucket=mock.ANY, Prefix="customers/abc/")
        deleted = client.delete_objects.call_args.kwargs["Delete"]["Objects"]
        self.assertEqual([d["Key"] for d in deleted], ["customers/abc/a.pdf", "customers/abc/uploads/dcr.pdf"])


class CustomerFoldersTest(unittest.TestCase):
    def test_sums_per_customer(self):
        objs = [{"key": "customers/a/x.pdf", "size": 10}, {"key": "customers/a/uploads/d.pdf", "size": 5},
                {"key": "customers/b/y.pdf", "size": 7}, {"key": "customers/stray.txt", "size": 1}]
        with mock.patch.object(storage, "list_objects", lambda prefix: objs):
            self.assertEqual(storage.list_customer_folders(), {"a": 15, "b": 7})


class RegenerationKeepsOldUntilUploadedTest(unittest.TestCase):
    P = "customers/abc/"

    def test_generated_keys_skip_uploads_and_images(self):
        objs = [{"key": self.P + "Ram_Annexure_1.pdf"}, {"key": self.P + "uploads/dcr.pdf"},
                {"key": self.P + "signature.png"}, {"key": self.P + "Ram_NP_Agreement.PDF"}]
        self.assertEqual(doc_generation.generated_pdf_keys(self.P, objs),
                         [self.P + "Ram_Annexure_1.pdf", self.P + "Ram_NP_Agreement.PDF"])

    def test_only_unreplaced_files_go(self):
        old = [self.P + "Ram_Annexure_1.pdf", self.P + "Ram_Meter_letter.pdf"]
        new = {self.P + "Ram_Annexure_1.pdf", self.P + "Ram_Annexure_3.pdf"}
        self.assertEqual(doc_generation.stale_pdf_keys(old, new), [self.P + "Ram_Meter_letter.pdf"])

    def test_rename_replaces_every_file(self):
        old = [self.P + "Ram_Annexure_1.pdf"]
        self.assertEqual(doc_generation.stale_pdf_keys(old, {self.P + "Ramesh_Annexure_1.pdf"}), old)

    def test_failed_run_deletes_nothing(self):
        self.assertEqual(doc_generation.stale_pdf_keys([self.P + "Ram_Annexure_1.pdf"], set()), [])

    def test_no_photo_fetch(self):
        self.assertNotIn("photo", doc_generation.CUSTOMER_IMAGE_FILES)
        self.assertIn(doc_generation.PHOTO_KEY, doc_generation.HIDDEN_DOC_NAMES)  # old ones stay hidden


class UploadsPresentTest(unittest.TestCase):
    def test_one_listing(self):
        p = "customers/abc/"
        calls = []

        def fake_list(prefix):
            calls.append(prefix)
            return [{"key": p + "uploads/np_first_page_stamped.pdf"}]
        with mock.patch.object(storage, "list_objects", fake_list):
            self.assertEqual(doc_generation.uploaded_docs_present(p),
                             {"installation": False, "np_stamp": True, "dcr": False})
        self.assertEqual(calls, [p + "uploads/"])

    def test_r2_failure_raises(self):
        def broken(prefix):
            raise _client_error("500")
        with mock.patch.object(storage, "list_objects", broken), self.assertRaises(ClientError):
            doc_generation.uploaded_docs_present("customers/abc/")


class ManifestRefreshTest(unittest.TestCase):
    def test_only_when_a_link_exists(self):
        self.assertEqual(asyncio.run(doc_generation.manifest_refresh("customers/a/", {})), {})

    def test_rebuilt_from_r2(self):
        with mock.patch.object(doc_generation, "build_signing_manifest",
                               mock.AsyncMock(return_value=[{"key": "0"}])):
            out = asyncio.run(doc_generation.manifest_refresh("customers/a/", {"signing_manifest": []}))
        self.assertEqual(out, {"signing_manifest": [{"key": "0"}]})


class CustomerDeleteRemovesFilesTest(unittest.TestCase):
    def test_folder_deleted(self):
        deleted = []
        with mock.patch.object(storage, "delete_prefix", deleted.append):
            asyncio.run(customers._delete_customer_files("abc", {"r2_prefix": "customers/abc/"}))
        self.assertEqual(deleted, ["customers/abc/"])

    def test_r2_failure_does_not_fail_the_delete(self):
        def broken(prefix):
            raise _client_error("500")
        with mock.patch.object(storage, "delete_prefix", broken):
            asyncio.run(customers._delete_customer_files("abc", {}))  # no exception


class OrphanScriptTest(unittest.TestCase):
    def test_find_orphans(self):
        self.assertEqual(r2_orphans.find_orphans({"a": 1, "b": 2}, {"a"}), {"b": 2})

    def test_backed_up_ids(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / "customers-20261125").mkdir()
            (root / "customers-20261125" / "customers.json").write_text('[{"_id": {"$oid": "aaa111"}}]')
            (root / "notes.txt").write_text("bbb222")  # not a backup file
            self.assertEqual(r2_orphans.backed_up_ids({"aaa111", "bbb222"}, root),
                             {"aaa111": ["customers-20261125"]})

    def test_delete_needs_typed_confirmation(self):
        with mock.patch.object(storage, "list_customer_folders", lambda: {"gone": 100}), \
             mock.patch("pymongo.MongoClient") as mc, \
             mock.patch.object(r2_orphans, "backed_up_ids", lambda ids: {}), \
             mock.patch.object(storage, "delete_prefix") as dp, \
             mock.patch("builtins.input", lambda _: "no"), \
             mock.patch("builtins.print"):
            mc.return_value.__getitem__.return_value.customers.find.return_value = []
            self.assertEqual(r2_orphans.main(["delete"]), 1)
            dp.assert_not_called()

    def test_backed_up_folders_kept(self):
        with mock.patch.object(storage, "list_customer_folders", lambda: {"old": 100, "gone": 50}), \
             mock.patch("pymongo.MongoClient") as mc, \
             mock.patch.object(r2_orphans, "backed_up_ids", lambda ids: {"old": ["customers-x"]}), \
             mock.patch.object(storage, "delete_prefix") as dp, \
             mock.patch("builtins.input", lambda _: "DELETE"), \
             mock.patch("builtins.print"):
            mc.return_value.__getitem__.return_value.customers.find.return_value = []
            self.assertEqual(r2_orphans.main(["delete"]), 0)
            dp.assert_called_once_with("customers/gone/")


if __name__ == "__main__":
    unittest.main()
