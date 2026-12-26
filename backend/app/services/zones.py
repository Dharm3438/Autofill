"""A customer's DISCOM zone, from the portal's "Sub Division Name".

The portal page / import keep the subdivision on every customer they match
(`portal.sub_division`, "Chalisgaon R-II"). `fill_zones` puts its zone ("R2")
into a blank ZONE; a zone someone typed is never changed ("U2" is finer than
the portal's "Chalisgaon U"). Run at startup and after a portal approval."""

# Portal subdivision -> (place, zone). The others (Bhadgaon, Nagardeola, …)
# have no zone in their name.
SUBDIVISION_ZONES = {
    "Chalisgaon U": ("Chalisgaon", "U"),
    "Chalisgaon R-I": ("Chalisgaon", "R1"),
    "Chalisgaon R-II": ("Chalisgaon", "R2"),
    "Chalisgaon R-III": ("Chalisgaon", "R3"),
    "Pachora 1": ("Pachora", "1"),
    "Pachora 2": ("Pachora", "2"),
}


def subdivision_text(customer: dict) -> str:
    """"Chalisgaon-U": the portal's subdivision (a customer's city can differ
    from it), else city-zone, else the city alone."""
    sub = " ".join(str((customer.get("portal") or {}).get("sub_division") or "").split())
    if sub:
        return "-".join(SUBDIVISION_ZONES[sub]) if sub in SUBDIVISION_ZONES else sub
    return "-".join(v for v in (customer.get("INSTALLATION_CITY"), customer.get("ZONE")) if v)


async def fill_zones(database, ids: list | None = None) -> int:
    """Set the zone of customers without one (only `ids`, when given).
    Returns how many changed."""
    changed = 0
    for sub, (_place, zone) in SUBDIVISION_ZONES.items():
        query = {"portal.sub_division": sub, "ZONE": None}   # None = blank or missing
        if ids is not None:
            query["_id"] = {"$in": ids}
        changed += (await database.customers.update_many(query, {"$set": {"ZONE": zone}})).modified_count
    return changed
