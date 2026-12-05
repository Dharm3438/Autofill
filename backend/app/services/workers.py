"""The site "Done by" list: every active worker in the Workers dropdown list
(catalog type "worker"), A–Z, office names left out (models/installation
site_workers_from). The admin adds or hides workers on the Dropdown Lists
screen; no code change is needed.

The list is read on every step save and every Manage / Today load, but changes
only from the Dropdown Lists screen, so it is kept in memory for WORKERS_TTL
seconds and dropped at once when a catalog item is added or changed
(`forget_workers`, called by routers/catalog.py)."""
import time

from ..models.installation import site_workers_from

WORKERS_TTL = 60  # seconds

# {"db": the database object it was read from, "at": monotonic time, "names": [...]}.
# Holding the db object means a different database (tests) never sees it.
_cache: dict = {}


def forget_workers() -> None:
    _cache.clear()


async def site_worker_names(db) -> list:
    if _cache.get("db") is db and time.monotonic() - _cache["at"] < WORKERS_TTL:
        return list(_cache["names"])
    names = site_workers_from([doc.get("value") async for doc in db.catalog_items.find(
        {"type": "worker", "active": {"$ne": False}}, {"value": 1})])
    _cache.update(db=db, at=time.monotonic(), names=names)
    return list(names)
