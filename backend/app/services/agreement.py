"""The NP Agreement on its own, without the other documents.

Customers send their signature to the office on WhatsApp (services/
dealer_agreement.py asks for it), so the office can make the signed agreement
from the Customers page: no signing link, no Aadhaar photos, and nothing the
other documents need. Only the agreement's own fields count; a blank one is
filled in by the user, never guessed (the window suggests an agreement cost; it
counts only once saved).

The signature given here never touches `signing_status`: "Signed" still means
every document carries the signature and both Aadhaar photos
(services/signed_docs.py). The Documents window (services/office_docs.py) uses
the same signature for the whole set.
"""
import tempfile
from pathlib import Path

from ..models.customer import field_label
from . import doc_generation as dg
from .compress import first_page_only, fit_pdf_under
from .formatting import document_value_with_unit
from .signed_docs import link_signed

FIRST_PAGE, REST = "NP_Agreement_First_Page", "NP_Agreement"

# What the agreement prints, in the window's order. TOTAL_PANEL_CAPACITY is
# worked out from the watt and the number of panels, so those are asked for.
AGREEMENT_FIELDS = (
    "CONSUMER_NAME", "CONSUMER_NO", "CONSUMER_APP_DATE", "DISCOM_REGISTERED_OFFICE",
    "AGREEMENT_SYSTEM_COST", "SOLAR_CAPACITY", "INVERTER_MAKE", "INVERTER_CAPACITY",
    "PANEL_COMPANY", "PANEL_WATT", "NO_OF_PANEL",
)


class AgreementNotMade(RuntimeError):
    """The signature could not be put on the agreement."""


def missing_fields(customer: dict) -> list[dict]:
    return [{"key": k, "label": field_label(k)} for k in AGREEMENT_FIELDS if not dg._has_value(customer, k)]


def first_page_fields() -> list[str]:
    """What page 1 (the stamp paper) prints. The rest, such as the agreement
    cost, is on the later pages, so page 1 never waits for it."""
    need = dg.required_fields_by_document()[FIRST_PAGE]
    return [k for k in AGREEMENT_FIELDS if k in need]


def first_page_values(customer: dict) -> dict:
    return {k: customer.get(k) for k in first_page_fields()}


def changed_since_print(customer: dict) -> list[dict]:
    """Page 1 details that differ from the stamp paper: the uploaded page
    (`np_stamp_page`), else the last one printed (`agreement_page`). That page
    has to be printed again. Empty when nothing is known about the paper."""
    stamped = (customer.get("uploads") or {}).get("np_stamp")
    page = customer.get("np_stamp_page" if stamped else "agreement_page") or {}
    printed = page.get("values")
    if not printed:
        return []
    return [{"key": k, "label": field_label(k)} for k in first_page_fields()
            if k in printed and printed[k] != customer.get(k)]


def field_values(customer: dict) -> list[dict]:
    """The details as the agreement prints them (blank = None)."""
    return [{"key": k, "label": field_label(k),
             "value": document_value_with_unit(k, customer[k]) if dg._has_value(customer, k) else None}
            for k in AGREEMENT_FIELDS]


def signature_key(customer: dict) -> str | None:
    """R2 name of the signature to use: the one from the signing link once the
    customer has signed there, else the one the office added."""
    if link_signed(customer):
        return dg.SIGNATURE_KEY
    return dg.AGREEMENT_SIGNATURE_KEY if customer.get("agreement_signature") else None


def build_first_page(customer: dict) -> bytes:
    """Page 1 alone, to print on the stamp paper. PyMuPDF work: through run_pdf."""
    return dg.fill_pdf_document(FIRST_PAGE, customer, {})[0]


def build_agreement(customer: dict, signature: bytes, stamped: bytes) -> bytes:
    """The complete agreement as one PDF: `stamped` (the stamp-paper page that
    came back), then the rest with the signature. Through run_pdf."""
    if not dg._has_value(customer, "TOTAL_PANEL_CAPACITY"):
        customer = {**customer, "TOTAL_PANEL_CAPACITY": customer["PANEL_WATT"] * customer["NO_OF_PANEL"]}
    with tempfile.TemporaryDirectory(prefix="agreement_") as tmp:
        path = Path(tmp) / "signature.png"
        path.write_bytes(signature)
        rest, warnings = dg.fill_pdf_document(REST, customer, {"signature": path})
        if any("image not embedded" in w for w in warnings):
            raise AgreementNotMade("; ".join(warnings))
    first = fit_pdf_under(first_page_only(stamped)[0], dg.NP_STAMP_MAX_BYTES)
    rest = fit_pdf_under(rest, dg.NP_AGREEMENT_MAX_BYTES)
    return dg.merge_pdf_front(first, rest)
