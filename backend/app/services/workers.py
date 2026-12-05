"""The site "Done by" list: every active worker in the Workers dropdown list
(catalog type "worker"), A–Z, office names left out (models/installation
site_workers_from). The admin adds or hides workers on the Dropdown Lists
screen; no code change is needed."""
from ..models.installation import site_workers_from


async def site_worker_names(db) -> list:
    names = [doc.get("value") async for doc in db.catalog_items.find(
        {"type": "worker", "active": {"$ne": False}}, {"value": 1})]
    return site_workers_from(names)
