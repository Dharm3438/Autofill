"""Panels and inverters required by customers (the Today page's Inventory &
Orders tab, GET /api/inventory/orders).

No stock is kept. Per equipment combination, `need` = units for customers
whose structure is done and whose matching installation step (CATEGORY_STEP)
is NOT done yet; payments play no part. Marking the step done takes those
units off, so the numbers always follow the installation checklist. (The old
`inventory` stock collection is left in the database, unused.)
"""

# The equipment categories we track, and the installation step whose completion
# means the customer no longer needs that item.
CATEGORY_STEP = {
    "panel": "panels",
    "inverter": "inverter",
}
CATEGORIES = tuple(CATEGORY_STEP.keys())

CATEGORY_LABEL = {
    "panel": "Solar Panels",
    "inverter": "Inverters",
}


def _clean(v) -> str:
    return str(v).strip() if v is not None else ""


def line_label(category: str, company: str, spec: str) -> str:
    """Human-readable name for an inventory line (e.g. 'UTL · 550 W')."""
    if category == "panel":
        parts = [company or "Unspecified"]
        if spec:
            parts.append(f"{spec} W")
        return " · ".join(parts)
    if category == "inverter":
        parts = [company or "Unspecified"]
        if spec:
            parts.append(spec)
        return " · ".join(parts)
    return company or "Unspecified"
