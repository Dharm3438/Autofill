"""
The customer's site location, kept on the customer as `site_location`
{lat, lng, accuracy, at, part, source}: the one place to read it from.

Written by the site link (routers/site.py) whenever a part with a location is
sent: the installation photo (panels), the inverter photos, or the phone's
location while the wiring photos were taken. A better source replaces a weaker
one; a rough reading never replaces a good one.
"""
RANK = {"panels": 3, "inverter": 2, "wiring": 1}
ROUGH_M = 200


def _rough(loc: dict) -> bool:
    return (loc.get("accuracy") or 0) > ROUGH_M


def part_location(part: str, doc: dict | None) -> dict | None:
    """The location a sent part carries, as `site_location`, or None."""
    doc = doc or {}
    if part == "inverter":
        photos = doc.get("photos") or {}
        geos = [(photos.get(s) or {}).get("geo") for s in ("inverter", "label") if isinstance(photos.get(s), dict)]
        geo = next((g for g in geos if g and g.get("lat") is not None), None)
    else:
        geo = doc.get("geo") if part in RANK else None
    if not geo or geo.get("lat") is None or geo.get("lng") is None:
        return None
    return {"lat": geo["lat"], "lng": geo["lng"], "accuracy": geo.get("accuracy"),
            "at": geo.get("taken_at") or doc.get("sent_at"), "part": part, "source": geo.get("source") or "camera"}


def better(old: dict | None, new: dict | None) -> dict | None:
    """Which of the two to keep."""
    if not old or not new:
        return new or old
    # "site" = copied onto an older inverter photo by the script, without its
    # accuracy: never better than a location a phone measured.
    if (old.get("source") == "site") != (new.get("source") == "site"):
        return new if old.get("source") == "site" else old
    if _rough(old) != _rough(new):
        return old if _rough(new) else new
    return new if RANK.get(new["part"], 0) >= RANK.get(old.get("part"), 0) else old


def location_from(site: dict | None) -> dict | None:
    """The best location among everything sent from the site."""
    best = None
    for part in sorted(RANK, key=RANK.get):
        best = better(best, part_location(part, (site or {}).get(part)))
    return best


async def save_location(db, customer_id, part: str, doc: dict):
    """Keep a sent part's location on the customer when it is the better one."""
    new = part_location(part, doc)
    for _ in range(3 if new else 0):
        c = await db.customers.find_one({"_id": customer_id}, {"site_location": 1}) or {}
        old = c.get("site_location")
        if better(old, new) is old or old == new:
            return
        # Only over what was read: two parts may be sent at the same moment.
        res = await db.customers.update_one({"_id": customer_id, "site_location": old}, {"$set": {"site_location": new}})
        if res.matched_count:
            return


async def fill_locations(db) -> int:
    """Customers whose photos carry a location but have none stored yet."""
    changed = 0
    query = {"site_location": None, "$or": [{f"site.{p}": {"$exists": True}} for p in RANK]}
    read = {"site.panels.geo": 1, "site.panels.sent_at": 1, "site.inverter.photos": 1, "site.inverter.sent_at": 1,
            "site.wiring.geo": 1, "site.wiring.sent_at": 1}
    async for c in db.customers.find(query, read):
        loc = location_from(c.get("site"))
        if loc:
            res = await db.customers.update_one({"_id": c["_id"], "site_location": None}, {"$set": {"site_location": loc}})
            changed += res.modified_count
    return changed
