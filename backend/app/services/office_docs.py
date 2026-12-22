"""The customer's documents signed by the office (Customers page -> Documents).

The customer sends their signature and Aadhaar photos on WhatsApp and the office
builds the whole set, without the signing link. One signature per customer:

* `agreement_signature` (services/agreement.py) and `office_aadhaar` {front,
  back: {at, by}} are what the office added, kept under uploads/.
* Building copies them to the names the generator reads and runs the same signed
  generation as the signing link, so "signed" means the same thing. `signed_by`
  says who added the signature: "office" or "customer".
* A signature given through the signing link (`link_signed`) always wins, on
  every document; the office can't change it.
* `office_signing` {at, by, images} = who confirmed that the customer agreed to
  the signature on all documents, and which images were used.
"""
from ..models.customer import field_label
from . import agreement as ag
from . import doc_generation as dg
from .signed_docs import SIGNED_STATES, effective_signing_status, link_signed

SIDES = {"front": (dg.OFFICE_AADHAR_FRONT_KEY, dg.AADHAR_FRONT_KEY),
         "back": (dg.OFFICE_AADHAR_BACK_KEY, dg.AADHAR_BACK_KEY)}
SIDE_LABELS = {"front": "Aadhaar front photo", "back": "Aadhaar back photo"}


def aadhaar_key(customer: dict, side: str) -> str | None:
    """R2 name of the Aadhaar photo to use, None when there is none."""
    office_key, link_key = SIDES[side]
    if link_signed(customer):
        return link_key
    return office_key if (customer.get("office_aadhaar") or {}).get(side) else None


def office_images(customer: dict) -> dict:
    """When each image the office added was added: changed = build again."""
    aadhaar = customer.get("office_aadhaar") or {}
    return {"signature": (customer.get("agreement_signature") or {}).get("at"),
            **{side: (aadhaar.get(side) or {}).get("at") for side in SIDES}}


def agreed(customer: dict) -> bool:
    """The customer's agreement was confirmed for the signature now on file."""
    images = (customer.get("office_signing") or {}).get("images") or {}
    return bool(images.get("signature")) and images["signature"] == office_images(customer)["signature"]


def details_changed(customer: dict) -> list[str]:
    """Details that changed since the documents were made (labels). Empty for
    documents made before this was recorded."""
    if customer.get("doc_status") != "complete":
        return []
    made = customer.get("docs_values") or {}
    return [field_label(k) for k in sorted(made, key=field_label) if made[k] != customer.get(k)]


def docs_changed(customer: dict) -> list[str]:
    """Everything that calls for building the documents again: details, and the
    signature or Aadhaar photos the office replaced."""
    if customer.get("doc_status") != "complete":
        return []
    out = details_changed(customer)
    if customer.get("signed_by") == "office" and customer.get("signing_status") in SIGNED_STATES:
        used = (customer.get("office_signing") or {}).get("images") or {}
        now = office_images(customer)
        labels = {"signature": "Signature", **SIDE_LABELS}
        out += [labels[k] for k in now if now[k] != used.get(k)]
    return out


def missing_for_build(customer: dict) -> list[str]:
    """What a signed set still needs (labels). A signed set is the whole set."""
    report = dg.validate_customer_for_generation(customer)
    out = [f["label"] for f in report["missing_fields"]] if report else []
    if not (customer.get("uploads") or {}).get("np_stamp"):
        out.append("Stamped page 1 of the agreement")
    if not ag.signature_key(customer):
        out.append("Signature")
    return out + [SIDE_LABELS[s] for s in SIDES if not aadhaar_key(customer, s)]


def wants_signed_agreement(customer: dict) -> bool:
    """The signed agreement is ready but the generated documents are unsigned:
    downloads take the signed one instead."""
    return (effective_signing_status(customer) != "signed" and bool(ag.signature_key(customer))
            and bool((customer.get("uploads") or {}).get("np_stamp")) and not ag.missing_fields(customer))
