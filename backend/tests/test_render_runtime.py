"""
Running light on Render's free plan. Run from backend/:

    venv\\Scripts\\python -m unittest discover -s tests -p "test_render_runtime.py" -v

  • startup data jobs run once per fingerprint, not on every wake-up
  • the PDF engine never falls back to DOCX (no LibreOffice in the image)
  • at most DOCGEN_MAX_PARALLEL generations run at once; PyMuPDF work takes turns
"""
import asyncio
import os
import sys
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
os.environ.setdefault("MONGODB_URI", "mongodb://test")
os.environ.setdefault("JWT_SECRET", "test")

from app.core import database  # noqa: E402
from app.services import doc_generation as dg  # noqa: E402
from app.services import pdf_work  # noqa: E402

BACKEND = Path(__file__).resolve().parent.parent
JOBS = ["_migrate_user_roles", "_migrate_user_emails", "rename_catalog_values", "seed_catalog",
        "sync_registered_dates", "sync_new_from_date", "merge_inverter_assignments", "ensure_indexes"]


class _Meta:
    def __init__(self):
        self.docs = {}

    async def find_one(self, flt):
        return self.docs.get(flt["_id"])

    async def update_one(self, flt, update, upsert=False):
        self.docs.setdefault(flt["_id"], {"_id": flt["_id"]}).update(update["$set"])

    def delete_one(self, flt):  # pymongo-style (scripts)
        self.docs.pop(flt["_id"], None)


class _DB:
    def __init__(self):
        self.app_meta = _Meta()


class StartupJobsTest(unittest.TestCase):
    def setUp(self):
        self.calls = []
        patches = []
        for name in JOBS:
            async def job(*_a, _n=name, **_k):
                self.calls.append(_n)
            patches.append(mock.patch.object(database, name, job))
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.db = _DB()

    def run_jobs(self, **kw):
        return asyncio.run(database.run_startup_jobs(self.db, **kw))

    def test_first_boot_runs_every_job_then_skips(self):
        self.assertTrue(self.run_jobs())
        self.assertEqual(self.calls, JOBS)
        self.calls.clear()
        self.assertFalse(self.run_jobs())
        self.assertEqual(self.calls, [])

    def test_changed_fingerprint_runs_again(self):
        self.run_jobs()
        self.calls.clear()
        with mock.patch.object(database, "STARTUP_JOBS_VERSION", database.STARTUP_JOBS_VERSION + 1):
            self.assertTrue(self.run_jobs())
        self.assertEqual(self.calls, JOBS)

    def test_new_rename_changes_the_fingerprint(self):
        before = database.startup_jobs_fingerprint()
        renames = {**database.RENAMED_VALUES, "bank": {"Old Bank": "New Bank"}}
        with mock.patch.object(database, "RENAMED_VALUES", renames):
            self.assertNotEqual(database.startup_jobs_fingerprint(), before)

    def test_index_list_is_in_the_fingerprint(self):
        before = database.startup_jobs_fingerprint()
        with mock.patch.object(database, "INDEXES", database.INDEXES + [("customers", "X", {})]):
            self.assertNotEqual(database.startup_jobs_fingerprint(), before)

    def test_missing_index_is_retried_next_start(self):
        async def failing(*_a, **_k):
            self.calls.append("ensure_indexes")
            return ["customers.CONSUMER_NO"]
        with mock.patch.object(database, "ensure_indexes", failing):
            self.assertTrue(self.run_jobs())
        self.assertNotIn(database.STARTUP_JOBS_ID, self.db.app_meta.docs)
        self.calls.clear()
        self.assertTrue(self.run_jobs())   # tried again, then marked
        self.assertFalse(self.run_jobs())

    def test_wake_up_is_one_read(self):
        """With the marker in place, connect_db reads app_meta and nothing else."""
        self.run_jobs()
        self.calls.clear()
        reads = []
        orig = self.db.app_meta.find_one

        async def counting(flt):
            reads.append(flt)
            return await orig(flt) if asyncio.iscoroutinefunction(orig) else orig(flt)
        self.db.app_meta.find_one = counting
        self.assertFalse(self.run_jobs())
        self.assertEqual((len(reads), self.calls), (1, []))

    def test_scripts_reset_the_marker(self):
        self.run_jobs()
        database.forget_startup_jobs(self.db)
        self.calls.clear()
        self.assertTrue(self.run_jobs())

    def test_restore_and_import_reset_it(self):
        for script in ("db_backup.py", "customer_data.py"):
            src = (BACKEND / "scripts" / script).read_text(encoding="utf-8")
            self.assertIn("forget_startup_jobs(db)", src, script)


class PdfOnlyEngineTest(unittest.TestCase):
    def test_pdf_is_the_default_engine(self):
        from app.core.config import Settings
        self.assertEqual(Settings.model_fields["DOCGEN_ENGINE"].default, "pdf")

    def test_every_template_is_ready(self):
        self.assertEqual(dg.templates_not_ready(), [])

    def test_stale_template_fails_before_touching_r2(self):
        customer = {"_id": "abc", "CONSUMER_NAME": "Test"}
        with mock.patch.object(dg.settings, "DOCGEN_ENGINE", "pdf"), \
             mock.patch.object(dg, "pdf_template_ready", lambda t: t != "WCR"), \
             mock.patch.object(dg.storage, "list_objects") as listed, \
             mock.patch.object(dg, "convert_docx_batch") as convert:
            with self.assertRaises(dg.TemplateNotReady) as ctx:
                asyncio.run(dg.generate_for_customer(customer))
        self.assertIn("WCR", str(ctx.exception))
        listed.assert_not_called()   # old documents in R2 left alone
        convert.assert_not_called()  # LibreOffice never tried

    def test_dockerfile_has_no_libreoffice(self):
        lines = (BACKEND / "Dockerfile").read_text(encoding="utf-8").splitlines()
        code = [ln for ln in lines if not ln.lstrip().startswith("#")]
        self.assertFalse(any("libreoffice" in ln.lower() for ln in code))


class GenerationLimitTest(unittest.TestCase):
    def test_at_most_max_parallel_run_at_once(self):
        running = peak = 0

        async def fake_generate(customer, image_bytes=None, **_kw):
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0.02)
            running -= 1
            return "prefix/"

        async def main():
            return await asyncio.gather(*(dg.generate_for_customer({"_id": i}) for i in range(6)))

        with mock.patch.object(dg.settings, "DOCGEN_MAX_PARALLEL", 2), \
             mock.patch.object(dg, "_generate_for_customer", fake_generate):
            results = asyncio.run(main())
        self.assertEqual(results, ["prefix/"] * 6)  # all done: waiting, never refused
        self.assertEqual(peak, 2)

    def test_pdf_work_takes_turns(self):
        active = peak = 0
        guard = threading.Lock()

        def work():
            nonlocal active, peak
            with guard:
                active += 1
                peak = max(peak, active)
            time.sleep(0.02)
            with guard:
                active -= 1
            return True

        async def main():
            return await asyncio.gather(*(pdf_work.run_pdf(work) for _ in range(4)))

        self.assertEqual(asyncio.run(main()), [True] * 4)
        self.assertEqual(peak, 1)

    def test_pdf_cache_is_emptied_after_each_piece(self):
        def broken():
            raise ValueError("bad file")

        with mock.patch.object(pdf_work.fitz.TOOLS, "store_shrink") as shrink:
            self.assertEqual(asyncio.run(pdf_work.run_pdf(lambda: 1)), 1)
            shrink.assert_called_once_with(100)
            with self.assertRaises(ValueError):
                asyncio.run(pdf_work.run_pdf(broken))
            self.assertEqual(shrink.call_count, 2)

    def test_pymupdf_callers_use_the_lock(self):
        for rel, call in [("app/routers/uploads.py", "run_pdf(extract_dcr"),
                          ("app/routers/uploads.py", "run_pdf(compress.fit_pdf_under"),
                          ("app/routers/uploads.py", "run_pdf(_image_to_pdf"),
                          ("app/routers/customers.py", "run_pdf(build_customer_details_pdf"),
                          ("app/services/doc_generation.py", "run_pdf(_fill_pdfs"),
                          ("app/services/doc_generation.py", "run_pdf(_fit")]:
            self.assertIn(call, (BACKEND / rel).read_text(encoding="utf-8"), rel)


if __name__ == "__main__":
    unittest.main()
