"""
Bank letter (work completion letter for a loan bank — Bajaj Finance first).

The letter itself is drawn in the browser (utils/bankLetterPdf.js), like
quotations and receipts, so no PDF passes through this server. This router
hands the browser the letter's values and the panel serial numbers: typed /
corrected by hand here (PUT …/serials), else from the DCR, the site link or the
portal import, in the order of services/panel_serials.py (the tax invoice uses
the same one).

The DCR's (or the typed ones) are stored on the customer as `dcr` = {serials, certificate_no, app_no, quantity, kw,
panel_wp, cell_technology, module_maker, invoice_no, extracted_at, edited_at,
edited_by}. Server-owned: the customer form never writes it.
"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from ..core.database import get_db
from ..core.permissions import P, require, parse_object_id
from ..services import activity
from ..services.dcr_extract import clean_serials
from ..services.panel_serials import inverter_note, pick_panel_serials, serial_warnings, site_serials

router = APIRouter(prefix="/bank-letter", tags=["bank-letter"])

MAX_SERIALS = 200

LETTER_FIELDS = (
    "CONSUMER_NAME", "CONSUMER_ADDRESS", "PIN_CODE", "CONSUMER_NO", "CONSUMER_PHONE",
    "INSTALLATION_CITY", "INSTALLATION_DISTRICT", "SOLAR_CAPACITY",
    "PANEL_COMPANY", "PANEL_WATT", "NO_OF_PANEL", "TOTAL_PANEL_CAPACITY",
    "INVERTER_MAKE", "INVERTER_CAPACITY", "INVERTER_SR_NO",
    "INSTALLATION_DATE", "BANK_LOAN", "SUBSIDY_APP_NO", "CONSUMER_APP_NO",
    # Guarantee certificate (other banks)
    "PANEL_GUARANTEE", "INVERTER_GUARANTEE", "DISCOM_REGISTERED_OFFICE",
)


def is_bajaj(bank) -> bool:
    return "bajaj" in str(bank or "").lower()


def _site_note(customer: dict) -> dict | None:
    """What the site link sent for the panels: who, which day, how many read."""
    panels = (customer.get("site") or {}).get("panels") or {}
    read, sent = site_serials(customer)
    if not sent:
        return None
    return {"worker": panels.get("worker"), "day": panels.get("work_day"), "read": len(read), "sent": sent}


def letter_data(customer: dict) -> dict:
    dcr = customer.get("dcr") or {}
    serials, source = pick_panel_serials(customer)
    data = {f: customer.get(f) for f in LETTER_FIELDS}
    data.update({
        "id": str(customer["_id"]),
        "is_bajaj": is_bajaj(customer.get("BANK_LOAN")),
        "serials": serials,
        "serials_source": source,
        "dcr": {k: dcr.get(k) for k in ("certificate_no", "app_no", "quantity", "kw", "panel_wp",
                                       "cell_technology", "module_maker", "invoice_no",
                                       "product_warranty_years", "performance_warranty_years",
                                       "extracted_at", "edited_at", "edited_by")} if dcr else None,
        "dcr_uploaded": bool((customer.get("uploads") or {}).get("dcr")),
        "warnings": serial_warnings(customer),
        "site_panels": _site_note(customer),
        "inverter_note": inverter_note(customer),
    })
    return data


async def _customer(customer_id: str) -> dict:
    customer = await get_db().customers.find_one({"_id": parse_object_id(customer_id)})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    return customer


@router.get("/{customer_id}")
async def get_letter(customer_id: str, _=Depends(require(P.UPLOADS_MANAGE))):
    customer = await _customer(customer_id)
    return {"success": True, "data": letter_data(customer)}


class SerialsIn(BaseModel):
    serials: list[str] | str


@router.put("/{customer_id}/serials")
async def save_serials(customer_id: str, body: SerialsIn, user=Depends(require(P.UPLOADS_MANAGE))):
    """Type or correct the panel serial numbers by hand (kept until a new DCR
    is uploaded, which reads them again)."""
    customer = await _customer(customer_id)
    serials = clean_serials(body.serials)
    if len(serials) > MAX_SERIALS:
        raise HTTPException(status_code=422, detail=f"At most {MAX_SERIALS} serial numbers.")
    before, _source = pick_panel_serials(customer)
    now = datetime.now(timezone.utc)
    await get_db().customers.update_one(
        {"_id": customer["_id"]},
        {"$set": {"dcr.serials": serials, "dcr.edited_at": now,
                  "dcr.edited_by": user.get("name") or user.get("email")}},
    )
    await activity.record(
        "panel_serials_saved", user, customer=customer,
        detail={"changes": activity.field_changes(
            {"PANEL_SERIALS": ", ".join(before) or None},
            {"PANEL_SERIALS": ", ".join(serials) or None})},
    )
    customer = await _customer(customer_id)
    return {"success": True, "message": "Panel serial numbers saved", "data": letter_data(customer)}
