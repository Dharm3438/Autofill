"""Where a dropdown option is used, and the changes that follow a rename,
a delete or a warranty change (routers/catalog.py).

Customers store an option's *text* (DEALER_NAME: "Polycab"), not a reference
to the catalog item. So:

  • Rename changes the item and every customer carrying the old text in one
    go (a district also moves its cities' `parent`). Only the text lists that
    are copied onto customers can be renamed (`RENAME_FIELDS`). Capacities and
    watts are numbers — a "rename" would change the equipment's size — and
    workers are stored on steps as "Done by", so those are never renamed.
  • Delete is allowed only while nothing uses the item (`usage` all zero).
  • A make's warranty is copied onto its customers as INVERTER_GUARANTEE /
    PANEL_GUARANTEE, so changing it updates them too (`GUARANTEE_FIELDS`).

Old data may differ from the list's spelling in case only, so text matches
ignore case (`text_match`)."""
import re

from ..models.catalog import CATALOG_TYPES

# Text lists copied onto customers: list → customer field. Only these rename.
RENAME_FIELDS = {
    "dealer": "DEALER_NAME",
    "district": "INSTALLATION_DISTRICT",
    "city": "INSTALLATION_CITY",
    "bank": "BANK_LOAN",
    "inverter_make": "INVERTER_MAKE",
    "panel_company": "PANEL_COMPANY",
}
# Number lists: list → customer field (stored as a number).
NUMBER_FIELDS = {"inverter_capacity": "INVERTER_CAPACITY", "panel_watt": "PANEL_WATT"}
# A make's warranty → the customer field derived from it.
GUARANTEE_FIELDS = {"inverter_make": "INVERTER_GUARANTEE", "panel_company": "PANEL_GUARANTEE"}

SAMPLE_SIZE = 5

NO_RENAME = {
    "inverter_capacity": "Capacities can’t be renamed — add the right one and hide this one",
    "panel_watt": "Watts can’t be renamed — add the right one and hide this one",
    "worker": "Workers can’t be renamed — their name is saved on the steps they did. Add the new name and hide this one",
}


def text_match(value: str) -> dict:
    """A case-insensitive exact match on a stored text."""
    return {"$regex": f"^{re.escape(value)}$", "$options": "i"}


def _number(value: str):
    m = re.match(r"\s*(\d+(?:\.\d+)?)", value or "")
    return float(m.group(1)) if m else None


def customer_filter(item: dict) -> dict | None:
    """The customers using this item (None: the list isn't stored on customers)."""
    type_, value = item["type"], item["value"]
    if type_ in RENAME_FIELDS:
        return {RENAME_FIELDS[type_]: text_match(value)}
    if type_ in NUMBER_FIELDS:
        n = _number(value)
        if n is None:
            return None
        field = NUMBER_FIELDS[type_]
        return {"$or": [{field: n}, {field: int(n)}]} if n == int(n) else {field: n}
    if type_ == "worker":
        from ..routers.today import JOB_WORKER_STEP
        name = text_match(value)
        return {"$or": [
            {"installation_steps": {"$elemMatch": {"performed_by": name}}},
            *({f"today_assign.{job}.name": name} for job in JOB_WORKER_STEP),
        ]}
    return None


async def usage(db, item: dict) -> dict:
    """How much depends on this item: customers (and how many already have
    documents made), a few of their names, a district's cities, and whether it
    may be renamed / deleted (with the reason when not)."""
    flt = customer_filter(item)
    customers = with_documents = 0
    sample: list[str] = []
    if flt is not None:
        customers = await db.customers.count_documents(flt)
        if customers:
            with_documents = await db.customers.count_documents({**flt, "doc_status": "complete"})
            async for c in db.customers.find(flt, {"CONSUMER_NAME": 1}).limit(SAMPLE_SIZE):
                if c.get("CONSUMER_NAME"):
                    sample.append(c["CONSUMER_NAME"])
    cities = 0
    if item["type"] == "district":
        cities = await db.catalog_items.count_documents({"type": "city", "parent": text_match(item["value"])})
    payments = 0
    if item["type"] == "worker":
        payments = await db.worker_payments.count_documents({"worker_id": str(item["_id"])})
    in_list = await db.catalog_items.count_documents({"type": item["type"]})

    delete_reason = None
    label = CATALOG_TYPES.get(item["type"], {}).get("label", "list").lower()
    if customers:
        who = "worked on or been assigned to" if item["type"] == "worker" else "used by"
        delete_reason = (f"{'Has' if item['type'] == 'worker' else 'Is'} {who} "
                         f"{customers} customer{'s' if customers != 1 else ''}")
    elif payments:
        delete_reason = f"Has {payments} worker payment{'s' if payments != 1 else ''} saved"
    elif cities:
        delete_reason = f"{cities} cit{'ies are' if cities != 1 else 'y is'} filed under it"
    elif in_list <= 1:
        delete_reason = f"It’s the last option in {label}"
    return {
        "customers": customers,
        "with_documents": with_documents,
        "sample": sample,
        "cities": cities,
        "can_rename": item["type"] in RENAME_FIELDS,
        "rename_reason": NO_RENAME.get(item["type"]),
        "can_delete": delete_reason is None,
        "delete_reason": delete_reason,
    }


async def rename_customers(db, item: dict, new_value: str, now: str) -> list:
    """Move every customer (and, for a district, every city) from the item's
    current text to `new_value`. Returns the ids of the customers changed."""
    type_ = item["type"]
    field = RENAME_FIELDS[type_]
    flt = {field: text_match(item["value"])}
    ids = [c["_id"] async for c in db.customers.find(flt, {"_id": 1})]
    if ids:
        await db.customers.update_many({"_id": {"$in": ids}, **flt}, {"$set": {field: new_value}})
    if type_ == "district":
        await db.catalog_items.update_many(
            {"type": "city", "parent": text_match(item["value"])},
            {"$set": {"parent": new_value, "updated_at": now}},
        )
    if type_ == "dealer":
        # Dealer accounts linked to this dealer see customers by its text.
        await db.users.update_many(
            {"dealer_id": str(item["_id"])},
            {"$set": {"dealer_name": new_value, "updated_at": now}},
        )
    return ids


async def update_guarantees(db, item: dict, years) -> int:
    """Copy a make's new warranty onto every customer with that make."""
    field = GUARANTEE_FIELDS.get(item["type"])
    if not field:
        return 0
    flt = {RENAME_FIELDS[item["type"]]: text_match(item["value"])}
    res = await db.customers.update_many({**flt, field: {"$ne": years}}, {"$set": {field: years}})
    return getattr(res, "modified_count", 0) or 0


def warranty_years(warranty: str | None):
    m = re.match(r"\s*(\d+)", warranty or "")
    return int(m.group(1)) if m else None

