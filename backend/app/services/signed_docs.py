"""When a customer counts as "signed", and making their documents.

`signing_status` used to turn "signed" the moment the signing page was
submitted, before the signed documents were made, and stayed "signed" when
that failed or the images weren't there, so the Customers page could say
Signed over documents with no signature. Now:

  none -> sent -> finalizing -> signed
                             -> incomplete (+ signing_problem: why, what to do)

* The submit refuses a request without the signature and both Aadhaar photos
  (routers/signing.py) and sets "finalizing".
* "signed" is set only here, after a generation that put the signature and
  both Aadhaar photos on every document (`generate_for_customer(signed=True)`
  raises SignedDocsNotMade otherwise, before R2 is touched).
* Going "signed" ticks the Documents Ready step (`work_steps.auto_tick`).
* "finalizing" whose generation stopped (server restart) reads as "incomplete"
  (`effective_signing_status`).

Every generation goes through `make_documents` (Generate, the send-link
refresh, the signing submit, scripts/check_signed_docs.py), so a later
Generate for a signed customer also has to carry the signature: one that
can't (storage error) fails and keeps the signed files; one whose images are
really not in R2 makes the documents and marks the customer "incomplete".
"""
from datetime import datetime, timezone

from bson import ObjectId
from ..models.customer import field_label

from .doc_status import generation_running

# Statuses whose documents must carry the customer's signature and Aadhaar.
SIGNED_STATES = ("finalizing", "signed", "incomplete")

IMAGE_NAMES = {"signature": "signature", "aadhar_front": "Aadhaar front photo",
               "aadhar_back": "Aadhaar back photo"}

INTERRUPTED = "Making the signed documents was cut off. Generate the documents again."


def effective_signing_status(customer: dict) -> str:
    """signing_status as the pages should see it: a "finalizing" whose
    generation stopped (server restart) never finished, so "incomplete"."""
    status = customer.get("signing_status") or "none"
    if status == "finalizing" and not generation_running(customer):
        return "incomplete"
    return status


def signing_problem(customer: dict) -> str | None:
    """Why a customer isn't "signed" although they submitted (None otherwise)."""
    if effective_signing_status(customer) != "incomplete":
        return None
    if customer.get("signing_status") == "finalizing":
        return INTERRUPTED
    return customer.get("signing_problem") or "The signed documents weren't made. Generate the documents again."


def needs_signed_generation(customer: dict) -> bool:
    return (customer.get("signing_status") or "none") in SIGNED_STATES


def _names(keys) -> str:
    names = [IMAGE_NAMES.get(k, k) for k in keys]
    return names[0] if len(names) == 1 else ", ".join(names[:-1]) + " and " + names[-1]


async def make_documents(db, customer: dict, image_bytes: dict | None = None) -> str:
    """Generate the customer's documents and record what really came out:
    doc_status, and for a customer who signed, "signed" or "incomplete".
    `image_bytes` = the images the signing submit just received. Never raises.
    Returns the customer's signing_status afterwards."""
    from .doc_generation import (DOCS_VERSION, SignedDocsNotMade, generate_for_customer,
                                 manifest_refresh, validate_customer_for_generation,
                                 held_summary, documents_on_hold, signing_blockers)
    from .work_steps import auto_tick
    from . import activity

    oid = customer["_id"] if isinstance(customer["_id"], ObjectId) else ObjectId(customer["_id"])
    cid = str(oid)
    before = customer.get("signing_status") or "none"
    signed = image_bytes is not None or needs_signed_generation(customer)

    def problem(text: str, doc_status: str) -> dict:
        update = {"doc_status": doc_status}
        # A customer whose signed documents exist keeps "signed": the failed run
        # touched nothing in R2. Anyone else has no signed documents.
        if signed and before != "signed":
            update.update(signing_status="incomplete", signing_problem=text)
        return update

    if signed:
        # Everything but the inverter serial: without it the WCR + Aadhaar wait
        # and are made, signed, by a later Generate once it is filled in.
        missing = validate_customer_for_generation(customer, allow_later=True)
        blockers = signing_blockers(documents_on_hold(customer))
        if missing or blockers:
            labels = ", ".join(sorted(
                {f["label"] for f in (missing or {}).get("missing_fields", [])}
                | {field_label(k) for keys in blockers.values() for k in keys}))
            update = problem(f"Missing details: {labels}. Fill them in, then Generate the documents again.",
                             "complete" if customer.get("r2_prefix") else "none")
            await db.customers.update_one({"_id": oid}, {"$set": update})
            print(f"Signed documents for {cid} not made: missing {labels}")
            return update.get("signing_status", before)

    report: dict = {}
    try:
        prefix = await generate_for_customer(customer, image_bytes, signed=signed, report=report)
    except SignedDocsNotMade as e:
        print(f"Signed documents for {cid} not made: {e}")
        update = problem(f"The signed documents couldn't be made ({e}). Generate the documents again.", "failed")
        await db.customers.update_one({"_id": oid}, {"$set": update})
        return update.get("signing_status", before)
    except Exception as e:
        print(f"Doc generation failed for {cid}: {e!r}")
        update = problem("The signed documents couldn't be made. Generate the documents again.", "failed")
        await db.customers.update_one({"_id": oid}, {"$set": update})
        return update.get("signing_status", before)

    update = {"doc_status": "complete", "r2_prefix": prefix, "docs_version": DOCS_VERSION,
              **await manifest_refresh(prefix, customer)}
    unset = {}
    # Documents left out until after-installation details are filled in; the
    # signing link refuses while any are listed.
    if report.get("held"):
        update["docs_held"] = held_summary(report["held"])
    else:
        unset["docs_held"] = ""
    status = before
    if signed:
        absent = report.get("missing_images") or []
        if absent:
            status = "incomplete"
            update.update(signing_status=status, signing_problem=(
                f"No {_names(absent)} on file, so the documents aren't signed. Send the signing link again."))
        else:
            status = "signed"
            update.update(signing_status=status, signed_docs_at=datetime.now(timezone.utc).isoformat())
            unset["signing_problem"] = ""
    await db.customers.update_one({"_id": oid}, {"$set": update, **({"$unset": unset} if unset else {})})
    print(f"Docs complete for {cid}" + (f" ({status})" if signed else ""))

    # Documents Ready only once the whole signed set exists: a signing that left
    # the WCR waiting for the inverter serial ticks it when a later Generate makes it.
    complete_now = status == "signed" and not report.get("held")
    if complete_now and (before != "signed" or customer.get("docs_held")):
        await auto_tick(db, cid, "document_upload", source="signing", user={"name": "Automatic (customer signed)"})
    if signed and status != before and status == "incomplete":
        await activity.record("signing_incomplete", None, customer=customer,
                              detail={"problem": update.get("signing_problem")})
    return status
