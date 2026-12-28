"""
Limits on PDF work, for a small server (Render free: ~0.1 CPU, 512 MB).

  • `run_pdf(fn, *args)` runs PyMuPDF work in a worker thread, one piece at a
    time across the whole app. PyMuPDF isn't safe to use from several threads
    at once, and generation, upload compression, DCR reading and the Customer
    Details sheet all run it in threads. Each piece is short (milliseconds to
    a couple of seconds), so taking turns costs nothing on one slow CPU.
    After each piece MuPDF's cache is emptied: it keeps decoded images and
    fonts of files already closed, up to 256 MB, which with the app itself
    (~130 MB) came close to the server's 512 MB; past that Render kills it.
  • `generation_slot()` lets at most `DOCGEN_MAX_PARALLEL` document
    generations run at once; the others wait their turn (never refused).
    Downloads and uploads of one generation overlap with another's PDF work.
"""
import asyncio
import threading

import fitz  # PyMuPDF

from ..core.config import settings
from .pdf_fill import FITZ_LOCK

# RLock: harmless if a locked function ever calls another locked one.
_PDF_LOCK = threading.RLock()


def _locked(fn, *args, **kwargs):
    with _PDF_LOCK:
        try:
            return fn(*args, **kwargs)
        finally:
            with FITZ_LOCK:   # released by `fn` by now; others may hold only this one
                fitz.TOOLS.store_shrink(100)


async def run_pdf(fn, *args, **kwargs):
    """`fn(*args)` in a worker thread, holding the app-wide PyMuPDF lock."""
    return await asyncio.to_thread(_locked, fn, *args, **kwargs)


_slots: asyncio.Semaphore | None = None
_slots_loop = None


def generation_slot() -> asyncio.Semaphore:
    """The semaphore for this event loop (tests run several loops in turn)."""
    global _slots, _slots_loop
    loop = asyncio.get_running_loop()
    if _slots is None or _slots_loop is not loop:
        _slots = asyncio.Semaphore(max(1, int(settings.DOCGEN_MAX_PARALLEL)))
        _slots_loop = loop
    return _slots
