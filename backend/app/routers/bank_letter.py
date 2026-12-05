"""
Bank letter (work completion letter for a loan bank — Bajaj Finance first).

The letter itself is drawn in the browser (utils/bankLetterPdf.js), like
quotations and receipts, so no PDF passes through this server. This router
hands the browser the letter's values and keeps the panel serial numbers:

  • read from the uploaded DCR (uploads router → services/dcr_extract.py), or
  • from the portal MIS import (`portal.panel_serials`) when no DCR was read, or
  • typed / corrected by hand here (PUT …/serials).

Stored on the customer as `dcr` = {serials, certificate_no, app_no, quantity, kw,
panel_wp, cell_technology, module_maker, invoice_no, extracted_at, edited_at,
edited_by}. Server-owned: the customer form never writes it.
"""
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from ..core.database import get_db
from ..core.permissions import P, require, parse_object_id
from ..services import activity
from ..services.dcr_extract import clean_serials, dcr_warnings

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


def letter_serials(customer: dict) -> tuple[list[str], str | None]:
    """(serials, where they came from: 'dcr' | 'manual' | 'portal' | None)."""
    dcr = customer.get("dcr") or {}
    if dcr.get("serials"):
        return list(dcr["serials"]), ("manual" if dcr.get("edited_at") else "dcr")
    portal = (customer.get("portal") or {}).get("panel_serials") or []
    serials = clean_serials(portal)
    if serials:
        return serials, "portal"
    return [], None


def letter_data(customer: dict) -> dict:
    dcr = customer.get("dcr") or {}
    serials, source = letter_serials(customer)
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
        "warnings": dcr_warnings({**dcr, "serials": serials}, customer) if source else [],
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
    before, _source = letter_serials(customer)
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
