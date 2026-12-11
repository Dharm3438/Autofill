"""Who may be picked for each task ("Done by", Today's Assign), read from the
Workers dropdown list (catalog type "worker"): a worker without office tasks
is a site worker, one with tasks is offered only for those office steps
(models/installation.roster_from). The admin adds, hides and sets workers on
the Dropdown Lists screen; no code change is needed.

The roster is read on every step save and every Manage / Today load, but
changes only from the Dropdown Lists screen, so it is kept in memory for
WORKERS_TTL seconds and dropped at once when a catalog item is added or
changed (`forget_workers`, called by routers/catalog.py)."""
import time

from ..models.installation import Roster, roster_from

WORKERS_TTL = 60  # seconds

# {"db": the database object it was read from, "at": monotonic time, "roster": Roster}.
# Holding the db object means a different database (tests) never sees it.
_cache: dict = {}


def forget_workers() -> None:
    _cache.clear()


async def worker_roster(db) -> Roster:
    if _cache.get("db") is db and time.monotonic() - _cache["at"] < WORKERS_TTL:
        return _cache["roster"]
    roster = roster_from([doc async for doc in db.catalog_items.find(
        {"type": "worker", "active": {"$ne": False}}, {"value": 1, "tasks": 1})])
    _cache.update(db=db, at=time.monotonic(), roster=roster)
    return roster
