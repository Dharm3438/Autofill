"""
Which panel serial numbers print on the bank documents and the tax invoice.
One order for all of them:

  1. typed / corrected by hand in the bank document window ("manual")
  2. the uploaded DCR, when it has every panel ("dcr")
  3. the site link, when every panel is read ("site")
  4. the DCR even if some are missing, then the portal import ("portal"),
     then whatever the site link has so far

So with full lists from both, the DCR wins: it is the government certificate a
bank checks against. `serial_warnings` says when the two differ.
Pure: nothing here touches the database.
"""
from __future__ import annotations

import re

from .dcr_extract import clean_serials, dcr_warnings


def _norm(value) -> str:
    return re.sub(r"[^A-Z0-9]", "", str(value or "").upper())


def site_serials(customer: dict) -> tuple[list[str], int]:
    """(serials read so far, panels sent) from the site link. A label photo the
    office hasn't read yet counts as sent, not read."""
    slots = ((customer.get("site") or {}).get("panels") or {}).get("serials") or []
    values = [s for s in customer.get("site_panel_serials") or [] if isinstance(s, str) and s.strip()]
    return values, max(len(slots), len(values))


def _panels(customer: dict) -> int:
    return int(customer.get("NO_OF_PANEL") or 0)


def _dcr_full(customer: dict) -> bool:
    dcr = customer.get("dcr") or {}
    found = len(dcr.get("serials") or [])
    need = _panels(customer) or dcr.get("quantity") or found
    return bool(found) and found == need


def pick_panel_serials(customer: dict) -> tuple[list[str], str | None]:
    """(serials, where they came from: manual | dcr | site | portal | None)."""
    dcr = customer.get("dcr") or {}
    listed = list(dcr.get("serials") or [])
    if listed and dcr.get("edited_at"):
        return listed, "manual"
    if _dcr_full(customer):
        return listed, "dcr"
    site, sent = site_serials(customer)
    if site and len(site) == sent == (_panels(customer) or sent):
        return site, "site"
    if listed:
        return listed, "dcr"
    portal = clean_serials((customer.get("portal") or {}).get("panel_serials") or [])
    if portal:
        return portal, "portal"
    return (site, "site") if site else ([], None)


_LISTED = {
    "dcr": "the DCR lists",
    "manual": "the typed list has",
    "site": "the site link has",
    "portal": "the portal import has",
}


def serial_warnings(customer: dict) -> list[str]:
    """What to check before printing the panel serials."""
    serials, source = pick_panel_serials(customer)
    if not source:
        return []
    dcr = customer.get("dcr") or {}
    out = dcr_warnings({**dcr, "serials": serials}, customer, listed=_LISTED[source])
    site, sent = site_serials(customer)
    if source == "site":
        if dcr.get("serials"):
            out.append(f"The DCR's list is not complete ({len(dcr['serials'])} serial numbers), "
                       "so the site link's is used.")
        if sent > len(site):
            out.append(f"{sent - len(site)} of {sent} panel labels sent from site are still to be read "
                       "from the photo (Site work page).")
    elif site:
        ours, theirs = {_norm(s) for s in serials}, {_norm(s) for s in site}
        only_site = [s for s in site if _norm(s) not in ours]
        # A half-read site list is expected to lack some.
        only_ours = [s for s in serials if _norm(s) not in theirs] if len(site) == sent else []
        if only_site or only_ours:
            name = {"dcr": "DCR", "manual": "typed list", "portal": "portal import"}[source]
            text = f"The {name} and the site link have different serial numbers; the {name} is used."
            if only_ours:
                text += f" Only in the {name}: {', '.join(only_ours)}."
            if only_site:
                text += f" Only from site: {', '.join(only_site)}."
            out.append(text)
    return out


def inverter_note(customer: dict) -> str | None:
    """What to do about the inverter serial: the saved INVERTER_SR_NO always
    prints; this says why it is blank, or that the site sent another one."""
    saved = str(customer.get("INVERTER_SR_NO") or "").strip()
    inv = (customer.get("site") or {}).get("inverter") or {}
    serial = inv.get("serial") or {}
    value = serial.get("value")
    if saved:
        if value and _norm(value) not in {_norm(s) for s in re.split(r"[,;\s]+", saved)}:
            return f"The site link sent inverter serial {value}, but {saved} is saved and prints here."
        return None
    if value:
        return f"The site link sent inverter serial {value}, but it is not saved on the customer."
    if serial:
        return "The inverter's label photo came from site: read the serial from it on the Site work page."
    if inv:
        return "The site link sent the inverter photo without a serial. Type it in the customer details."
    return "The inverter serial has not come from site yet. Type it in the customer details."
