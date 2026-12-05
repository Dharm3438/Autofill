"""Tax invoices (admin only, `invoices:manage`): one per customer.

The invoice is drawn in the browser (utils/invoicePdf.js, components/InvoiceModal.jsx),
like receipts and bank letters, so no PDF passes through this server. This
router hands the browser the customer's details plus the saved invoice (or a
pre-filled draft) and stores what the admin saves. See models/invoice.py.

  GET /invoices/{id}             customer details, saved invoice or draft
  PUT /invoices/{id}             save (the first save gives the number)
  PUT /invoices/{id}/mark        {what: sent|printed}: WhatsApp / print marks
"""
from datetime import date, datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from pymongo import ReturnDocument

from ..core.database import get_db
from ..core.localtime import local_today
from ..core.permissions import P, parse_object_id, require
from ..models.invoice import (
    GST_RATES, INVOICE_PREFIX, InvoiceIn, InvoiceMark, check_invoice_date, default_lines, invoice_totals,
)
from ..services import activity
from ..services.formatting import fmt_inr
from ..services.receipts import fy_label

router = APIRouter(prefix="/invoices", tags=["invoices"])

# What the invoice prints about the customer.
CUSTOMER_FIELDS = (
    "CONSUMER_NAME", "CONSUMER_ADDRESS", "PIN_CODE", "CONSUMER_PHONE", "CONSUMER_NO",
    "CONSUMER_APP_NO", "CONSUMER_APP_DATE", "SOLAR_CAPACITY", "INSTALLATION_CITY",
    "INSTALLATION_DISTRICT", "SYSTEM_COST", "AGREEMENT_SYSTEM_COST",
    "PANEL_COMPANY", "PANEL_WATT", "NO_OF_PANEL", "PANEL_GUARANTEE",
    "INVERTER_MAKE", "INVERTER_CAPACITY", "INVERTER_SR_NO", "INVERTER_GUARANTEE",
)
_READ = {**{f: 1 for f in CUSTOMER_FIELDS}, "invoice": 1, "received_payments": 1}


async def next_invoice_no(db, day: date) -> str:
    fy = fy_label(day)
    doc = await db.counters.find_one_and_update(
        {"_id": f"invoice:{fy}"},
        {"$inc": {"seq": 1}},
        upsert=True,
        return_document=ReturnDocument.AFTER,
    )
    return f"{INVOICE_PREFIX}/{fy}/{doc['seq']:04d}"


def _answer(c: dict) -> dict:
    inv = c.get("invoice")
    suggested = c.get("AGREEMENT_SYSTEM_COST") or c.get("SYSTEM_COST") or 0
    return {
        "id": str(c["_id"]),
        "customer": {f: c.get(f) for f in CUSTOMER_FIELDS},
        "received": sum(int(p.get("amount") or 0) for p in c.get("received_payments") or []),
        "invoice": inv,
        "totals": invoice_totals(inv["lines"]) if inv else None,
        # Pre-filled start for a customer without an invoice.
        "draft": None if inv else {
            "date": local_today().isoformat(),
            "total": suggested,
            "total_source": ("agreement" if c.get("AGREEMENT_SYSTEM_COST") else
                             "system" if c.get("SYSTEM_COST") else None),
            "customer_gstin": None,
            "lines": default_lines(c, suggested),
        },
        "gst_rates": list(GST_RATES),
    }


async def _customer(db, customer_id: str) -> dict:
    c = await db.customers.find_one({"_id": parse_object_id(customer_id)}, _READ)
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    return c


@router.get("/{customer_id}")
async def get_invoice(customer_id: str, _=Depends(require(P.INVOICES_MANAGE))):
    c = await _customer(get_db(), customer_id)
    return {"success": True, "data": _answer(c)}


def _line_text(line: dict) -> str:
    return f"₹{fmt_inr(line.get('amount') or 0)} @ {line.get('gst_rate')}%"


def _changes(before: dict | None, after: dict) -> dict:
    """Old → new for the activity log: date, total, GSTIN and each line's amount / rate."""
    before = before or {}
    out = {}

    def put(label, old, new):
        if old != new:
            out[label] = {"from": old, "to": new}

    put("Invoice date", before.get("date"), after["date"])
    put("Invoice total", f"₹{fmt_inr(before['total'])}" if before.get("total") else None,
        f"₹{fmt_inr(after['total'])}")
    put("Customer GSTIN", before.get("customer_gstin"), after.get("customer_gstin"))
    old_lines = {(l.get("description") or ""): l for l in before.get("lines") or []}
    new_lines = {(l.get("description") or ""): l for l in after["lines"]}
    for desc, line in new_lines.items():
        old = old_lines.get(desc)
        put(desc, _line_text(old) if old else None, _line_text(line))
    for desc, line in old_lines.items():
        if desc not in new_lines:
            put(desc, _line_text(line), None)
    return out


@router.put("/{customer_id}")
async def save_invoice(customer_id: str, body: InvoiceIn, user=Depends(require(P.INVOICES_MANAGE))):
    db = get_db()
    c = await _customer(db, customer_id)
    stored = c.get("invoice")
    if (stored or {}).get("updated_at") != body.base_updated_at:
        raise HTTPException(status_code=409, detail="Someone else saved this invoice meanwhile. "
                                                    "Close and open it again to see their version.")
    try:
        check_invoice_date(body.date, (stored or {}).get("date"))
    except ValueError as err:
        raise HTTPException(status_code=422, detail=str(err))

    now = datetime.now(timezone.utc).isoformat()
    who = activity.user_label(user)
    data = body.model_dump(exclude={"base_updated_at"})
    if stored:
        invoice = {**stored, **data, "updated_at": now, "updated_by_name": who}
        guard = {"invoice.updated_at": stored.get("updated_at")}
    else:
        invoice = {
            **data,
            "invoice_no": await next_invoice_no(db, date.fromisoformat(body.date)),
            "created_at": now, "created_by_name": who,
            "updated_at": now, "updated_by_name": who,
            "sent_at": None, "printed_at": None,
        }
        guard = {"invoice": {"$exists": False}}
    res = await db.customers.update_one({"_id": c["_id"], **guard}, {"$set": {"invoice": invoice}})
    if not getattr(res, "matched_count", 1):
        raise HTTPException(status_code=409, detail="Someone else saved this invoice meanwhile. "
                                                    "Close and open it again to see their version.")
    await activity.record(
        "invoice_saved", user, customer=c,
        detail={"invoice_no": invoice["invoice_no"], "total": invoice["total"], "created": not stored,
                "changes": _changes(stored, invoice)},
    )
    c["invoice"] = invoice
    return {"success": True, "message": f"Invoice {invoice['invoice_no']} saved", "data": _answer(c)}


@router.put("/{customer_id}/mark")
async def mark_invoice(customer_id: str, body: InvoiceMark, user=Depends(require(P.INVOICES_MANAGE))):
    db = get_db()
    c = await _customer(db, customer_id)
    if not c.get("invoice"):
        raise HTTPException(status_code=404, detail="Save the invoice first")
    field = f"{body.what}_at"
    now = datetime.now(timezone.utc).isoformat()
    await db.customers.update_one({"_id": c["_id"], "invoice": {"$exists": True}},
                                  {"$set": {f"invoice.{field}": now}})
    await activity.record(f"invoice_{body.what}", user, customer=c,
                          detail={"invoice_no": c["invoice"].get("invoice_no")})
    c["invoice"][field] = now
    return {"success": True, "data": _answer(c)}
