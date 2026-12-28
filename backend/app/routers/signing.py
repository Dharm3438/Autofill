import base64
import io
import asyncio
from PIL import Image, ImageChops, ImageOps
from datetime import datetime, timedelta, timezone
from fastapi import APIRouter, HTTPException, Depends, BackgroundTasks
from fastapi.responses import StreamingResponse
from pydantic import BaseModel
from ..core.config import settings
from ..core import rate_limit
from ..core.security import code_matches, hash_code, new_code
from pymongo import ReturnDocument
from ..services.doc_status import claim_generation, effective_doc_status, generating_set, generation_running
from ..core.database import get_db
from ..core.permissions import P, require, parse_object_id
from ..services import activity, storage
from ..services.doc_generation import (
    NP_STAMP_UPLOAD_KEY,
    SIGNATURE_KEY,
    AADHAR_FRONT_KEY,
    AADHAR_BACK_KEY,
)
from bson import ObjectId

router = APIRouter(prefix="/signing", tags=["signing"])


# ── Admin: signing link, sent on WhatsApp ─────────────────────────────────────
#
# The link goes to the customer on WhatsApp from the admin's own phone/laptop
# (like quotations and receipts): create-link makes the link, the browser opens
# wa.me/<CONSUMER_PHONE> with the message typed, the admin taps Send there.
# Nothing tells us whether they did, so the tap on our WhatsApp button (or
# Copy link) is what marks it sent (`PUT /sent/{customer_id}`). With the OTP on
# (SIGNING_OTP_REQUIRED) the code goes to the customer's email, so an email is
# required as well as a mobile; with it off, only the mobile.

def otp_required() -> bool:
    """SIGNING_OTP_REQUIRED, read on each call (tests can patch settings)."""
    return bool(settings.SIGNING_OTP_REQUIRED)

def mask_email(email) -> str | None:
    """'ramesh.patel@gmail.com' -> 'ra•••••••••l@gmail.com' (domain kept, so the
    customer can tell which inbox; most of the name hidden)."""
    email = str(email or "").strip()
    if "@" not in email:
        return None
    name, domain = email.rsplit("@", 1)
    if len(name) <= 2:
        shown = name[:1] + "•" * max(len(name) - 1, 1)
    elif len(name) <= 4:
        shown = name[:1] + "•" * (len(name) - 2) + name[-1]
    else:
        shown = name[:2] + "•" * (len(name) - 3) + name[-1]
    return f"{shown}@{domain}"


def _ten_digit_phone(value) -> str | None:
    digits = "".join(ch for ch in str(value or "") if ch.isdigit())
    return digits if len(digits) == 10 else None


# Tasks started outside a request's BackgroundTasks (those don't run when the
# handler answers with an error). Kept here so they aren't garbage-collected.
_running: set = set()


def _start_background(coro) -> None:
    task = asyncio.get_event_loop().create_task(coro)
    _running.add(task)
    task.add_done_callback(_running.discard)


@router.post("/send-link/{customer_id}")
async def create_signing_link(customer_id: str, user=Depends(require(P.SIGNING_SEND))):
    db = get_db()
    oid = parse_object_id(customer_id)
    customer = await db.customers.find_one({"_id": oid})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    phone = _ten_digit_phone(customer.get("CONSUMER_PHONE"))
    if not phone:
        raise HTTPException(status_code=400, detail="Customer has no 10-digit mobile number to send the link to on WhatsApp")
    if otp_required() and not customer.get("CONSUMER_EMAIL"):
        raise HTTPException(status_code=400, detail="Customer has no email address (the OTP is sent to it)")

    # Only the stamped NP first page is mandatory before the customer is sent the
    # signing link (not for a Commercial customer); the installation photo and DCR are optional and may be added
    # later. Check R2 directly (authoritative) rather than trusting the cached
    # Mongo flags.
    from ..services.doc_generation import agreement_optional, uploaded_docs_present
    prefix = storage.customer_prefix(customer_id)
    present = await asyncio.to_thread(uploaded_docs_present, prefix)
    await db.customers.update_one({"_id": oid}, {"$set": {"uploads": present}})
    customer["uploads"] = present
    if not present.get("np_stamp") and not agreement_optional(customer):
        raise HTTPException(
            status_code=400,
            detail="Upload the Stamped NP First Page before sending the link.",
        )

    # Documents made with an older layout (e.g. before units were printed) are
    # remade first, so the customer reviews what they will get. The remake runs
    # in the background; the admin's window retries until it's done.
    from ..services.doc_generation import DOCS_VERSION, validate_customer_for_generation
    refreshing = HTTPException(status_code=409, detail={
        "message": "The documents are being made. The link will be ready in a moment…",
        "refreshing": True,
    })
    if generation_running(customer):
        raise refreshing
    # Made now when they were never made (or the last run failed), some were left
    # out, a detail changed since, or the layout is older: the customer reviews
    # the whole set as it stands, or the link waits for the missing details.
    from ..services.office_docs import details_changed
    unmade = not customer.get("r2_prefix") or customer.get("doc_status") == "failed"
    incomplete = unmade or bool(customer.get("docs_held"))
    if incomplete or details_changed(customer) or customer.get("docs_version") != DOCS_VERSION:
        missing = validate_customer_for_generation(customer)
        if missing and incomplete:
            from ..services.doc_generation import documents_on_hold, held_message
            raise HTTPException(status_code=400, detail=(
                f"{held_message(documents_on_hold(customer))} The signing link can be sent once every document is made."))
        if not missing:
            # The window asks again every 3 s: a run that just failed is told, not repeated.
            just_now = (datetime.now(timezone.utc) - timedelta(seconds=20)).isoformat()
            if customer.get("doc_status") == "failed" and (customer.get("doc_failed_at") or "") > just_now:
                raise HTTPException(status_code=400, detail="The documents couldn't be made. Please try again in a minute.")
            # Claimed in one step, so only one remake starts.
            if not await claim_generation(db, oid):
                raise refreshing
            from .documents import _generate_task
            _start_background(_generate_task(customer_id, customer))
            raise refreshing

    from ..services.signing import create_signing_token, signing_url
    from ..services.doc_generation import build_signing_manifest
    token, expires_at = await create_signing_token(db, customer_id)

    # Persist the document manifest now (one R2 LIST) so each review-page
    # document view resolves from this list instead of re-LISTing R2 every time.
    review_prefix = customer.get("r2_prefix") or prefix
    manifest = await build_signing_manifest(review_prefix, customer)

    # signing_status is left alone: it turns "sent" only when the admin opens
    # WhatsApp with the link (mark_signing_link_sent).
    await db.customers.update_one(
        {"_id": oid},
        {"$set": {"signing_token": token, "signing_manifest": manifest}}
    )
    return {"success": True, "message": "Signing link ready", "data": {
        "url": signing_url(token),
        "token": token,
        "expires_at": expires_at,
        "customer_name": customer.get("CONSUMER_NAME"),
        "phone": phone,
        "email": customer.get("CONSUMER_EMAIL"),
        "otp_required": otp_required(),
    }}


class LinkSentBody(BaseModel):
    token: str
    via: str = "whatsapp"   # whatsapp | copy


@router.put("/sent/{customer_id}")
async def mark_signing_link_sent(customer_id: str, body: LinkSentBody,
                                 user=Depends(require(P.SIGNING_SEND))):
    """The admin opened WhatsApp with the link (or copied it). We can't know
    whether they pressed Send, so this tap is what's recorded."""
    db = get_db()
    oid = parse_object_id(customer_id)
    customer = await db.customers.find_one({"_id": oid})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")
    submission = await db.signing_submissions.find_one({"token": body.token})
    if not submission or submission.get("customer_id") != customer_id:
        raise HTTPException(status_code=404, detail="Signing link not found")
    if body.via not in ("whatsapp", "copy"):
        raise HTTPException(status_code=422, detail="via must be whatsapp or copy")

    now = datetime.now(timezone.utc).isoformat()
    update = {
        "signing_link_sent_at": now,
        "signing_link_sent_by": user.get("name"),
        "signing_link_sent_via": body.via,
    }
    # A customer who has already signed stays "signed" (and one whose signed
    # documents are being made stays "finalizing").
    if customer.get("signing_status") not in ("signed", "finalizing"):
        update["signing_status"] = "sent"
    await db.customers.update_one({"_id": oid}, {"$set": update})
    await db.signing_submissions.update_one({"token": body.token}, {"$set": {"sent_at": now, "sent_via": body.via}})
    detail = {"via": body.via}
    if not otp_required():
        detail["otp_skipped"] = True
    await activity.record("signing_link_sent", user, customer=customer, detail=detail)
    return {"success": True, "message": "Signing link marked as sent", "data": {
        "signing_status": update.get("signing_status", customer.get("signing_status")),
        "signing_link_sent_at": now,
        "signing_link_sent_via": body.via,
    }}


# ── Public: token verification (page load) ────────────────────────────────────

# Review links stay valid while the customer reads (the page can sit open).
REVIEW_LINK_SECONDS = 6 * 3600


@router.get("/verify/{token}")
async def verify_token(token: str):
    db = get_db()
    submission = await db.signing_submissions.find_one({"token": token})
    if not submission:
        raise HTTPException(status_code=404, detail="Invalid or expired link")
    if submission.get("expires_at") and submission["expires_at"] < datetime.now(timezone.utc).isoformat():
        raise HTTPException(status_code=410, detail="This link has expired")
    if submission.get("submitted"):
        raise HTTPException(status_code=409, detail="Documents have already been signed")

    customer = await db.customers.find_one({"_id": ObjectId(submission["customer_id"])})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")

    # Documents the signing page shows for review (filled with the customer's
    # details). Prefer the manifest persisted at send-link time; fall back to a
    # live R2 listing for links sent before the manifest existed.
    manifest = customer.get("signing_manifest")
    if manifest is None:
        from ..services.doc_generation import signing_document_list
        prefix = customer.get("r2_prefix") or storage.customer_prefix(submission["customer_id"])
        objects = await asyncio.to_thread(storage.list_objects, prefix)
        manifest = signing_document_list(prefix, objects, customer)

    # When presigned review is on, hand the browser a direct R2 URL per plain
    # document so PDF.js fetches it straight from R2 (no backend byte-streaming).
    # The URL must be fetched directly — a backend redirect would cross origins
    # and the browser strips Origin to "null", which R2's CORS won't match. The
    # NP Agreement (merge_stamp) is the admin's stamped first page in front of
    # the generated agreement: with a stamp it gets `parts` (both links) for the
    # page to join in the browser, with no url — so a page from before `parts`
    # existed still streams it, merged, through /document/{token}/{key}.
    # Without a stamp the agreement is a single object and gets a plain url.
    documents = []
    stamp_url = None
    if settings.R2_PRESIGNED_REVIEW and any(d.get("merge_stamp") for d in manifest):
        prefix = customer.get("r2_prefix") or storage.customer_prefix(submission["customer_id"])
        stamp_key = prefix + NP_STAMP_UPLOAD_KEY
        if await asyncio.to_thread(storage.object_exists, stamp_key):
            stamp_url = storage.presigned_url(stamp_key, REVIEW_LINK_SECONDS)
    from ..services.doc_generation import doc_type_of, preview_image_layout
    for d in manifest:
        doc = {"key": d["key"], "name": d["label"], "url": None,
               # Boxes where the page draws the customer's signature / Aadhaar
               # onto the preview (the reviewed PDFs predate the signature).
               "overlay": preview_image_layout(doc_type_of(d["r2_key"].rsplit("/", 1)[-1]))}
        if settings.R2_PRESIGNED_REVIEW:
            url = storage.presigned_url(d["r2_key"], REVIEW_LINK_SECONDS)
            if d.get("merge_stamp") and stamp_url:
                doc["parts"] = {"stamp_url": stamp_url, "url": url}
            else:
                doc["url"] = url
        documents.append(doc)

    return {"success": True, "data": {
        "customer_name": customer.get("CONSUMER_NAME"),
        # The OTP goes to this address; the page shows it masked so the
        # customer knows which inbox to check (the full address isn't sent).
        "email_masked": mask_email(customer.get("CONSUMER_EMAIL")),
        "app_no": customer.get("CONSUMER_APP_NO"),
        # The code was already entered on this link: a page reopened on the same
        # device (which also kept the step locally) resumes after the OTP step
        # instead of asking for a new code (asking would reset this flag).
        # otp_required false (SIGNING_OTP_REQUIRED off): the page skips the code.
        "otp_required": otp_required(),
        "otp_verified": bool(submission.get("otp_verified")) or not otp_required(),
        "documents": documents,
    }}


# ── Public: stream a single document inline (PDF.js review viewer) ────────────

@router.get("/document/{token}/{key}")
async def get_signing_document(token: str, key: str):
    db = get_db()
    submission = await db.signing_submissions.find_one({"token": token})
    if not submission:
        raise HTTPException(status_code=404, detail="Invalid link")
    if submission.get("expires_at") and submission["expires_at"] < datetime.now(timezone.utc).isoformat():
        raise HTTPException(status_code=410, detail="This link has expired")

    customer = await db.customers.find_one({"_id": ObjectId(submission["customer_id"])})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")

    prefix = customer.get("r2_prefix") or storage.customer_prefix(submission["customer_id"])
    manifest = customer.get("signing_manifest")

    # Fallback byte-streaming path. With R2_PRESIGNED_REVIEW on, the signing page
    # fetches plain documents straight from R2 (presigned URLs from verify), so
    # this is hit only for the NP Agreement (assembled on the fly) — and for
    # everything when the flag is off.
    from ..services.doc_generation import fetch_signing_document
    result = await fetch_signing_document(prefix, customer, key, manifest)
    if not result:
        raise HTTPException(status_code=404, detail="Document not found")

    name, data = result
    # Content-Disposition is encoded as latin-1, so the filename must be ASCII —
    # labels like "Annexure-1 — …" contain an em dash that would 500 the request.
    import unicodedata
    ascii_name = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode("ascii")
    ascii_name = " ".join(ascii_name.replace('"', "").split()) or "document"
    return StreamingResponse(
        io.BytesIO(data),
        media_type="application/pdf",
        headers={
            "Content-Disposition": f'inline; filename="{ascii_name}.pdf"',
            "Cache-Control": "private, max-age=600",
        },
    )


# ── Public: send OTP to customer email ───────────────────────────────────────
# Same rules as the account codes (routers/auth.py): only an HMAC of the code
# is stored, 5 wrong guesses throw it away, 60 s between sends, and at most
# OTP_SENDS_PER_LINK emails per link per hour.
OTP_TTL = timedelta(minutes=10)
OTP_RESEND_COOLDOWN = timedelta(seconds=60)
MAX_OTP_ATTEMPTS = 5
OTP_SENDS_PER_LINK = (5, 60 * 60)


def _otp_hash(token: str, otp: str) -> str:
    return hash_code("signing", token, otp)


@router.post("/send-otp/{token}")
async def send_otp(token: str, force: bool = False):
    db = get_db()
    submission = await db.signing_submissions.find_one({"token": token})
    if not submission:
        raise HTTPException(status_code=404, detail="Invalid link")
    # OTP off: nothing to send (a page opened before the switch still works).
    if not otp_required():
        return {"success": True, "message": "No code needed"}

    customer = await db.customers.find_one({"_id": ObjectId(submission["customer_id"])},
                                           {"CONSUMER_NAME": 1, "CONSUMER_EMAIL": 1})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")

    now = datetime.now(timezone.utc)
    has_valid_otp = (
        submission.get("otp_hash")
        and not submission.get("otp_verified")
        and (submission.get("otp_expiry") or "") > now.isoformat()
    )
    # A live code exists: page reloads / re-opened links don't email again.
    if has_valid_otp and not force:
        return {"success": True, "message": "OTP already sent"}
    sent_at = submission.get("otp_sent_at")
    if sent_at and sent_at > (now - OTP_RESEND_COOLDOWN).isoformat():
        raise HTTPException(status_code=429, detail="A code was just sent. Please wait a minute before asking for another.")
    # Keyed by a hash: the token itself is the customer's link and stays out of auth_attempts.
    await rate_limit.enforce(db, f"signing-otp:{_otp_hash(token, 'sends')[:24]}", *OTP_SENDS_PER_LINK,
                             message="Too many codes were sent for this link. Please try again in {wait}.")

    # A new code each time (the old one stops working): only its hash is kept,
    # so the same code can't be sent again.
    otp = new_code()
    await db.signing_submissions.update_one(
        {"token": token},
        {"$set": {"otp_hash": _otp_hash(token, otp), "otp_expiry": (now + OTP_TTL).isoformat(),
                  "otp_attempts": 0, "otp_sent_at": now.isoformat(), "otp_verified": False},
         "$unset": {"otp": ""}},   # plain codes stored by older versions
    )

    from ..services.signing import send_otp_email
    # Blocking requests.post — keep it off the event loop (see send-link).
    await asyncio.to_thread(send_otp_email, customer, otp)

    return {"success": True, "message": "OTP sent to customer email"}


# ── Public: verify OTP ────────────────────────────────────────────────────────

class OTPBody(BaseModel):
    otp: str

@router.post("/verify-otp/{token}")
async def verify_otp(token: str, body: OTPBody):
    db = get_db()
    if not otp_required():
        if not await db.signing_submissions.find_one({"token": token}, {"_id": 1}):
            raise HTTPException(status_code=404, detail="Invalid link")
        return {"success": True, "message": "No code needed"}
    # Every guess is counted first, in one step, so parallel requests can't
    # get more than MAX_OTP_ATTEMPTS tries.
    submission = await db.signing_submissions.find_one_and_update(
        {"token": token}, {"$inc": {"otp_attempts": 1}}, return_document=ReturnDocument.AFTER,
    )
    if not submission:
        raise HTTPException(status_code=404, detail="Invalid link")
    if submission.get("otp_verified"):
        return {"success": True, "message": "Already verified"}
    if not submission.get("otp_hash"):
        raise HTTPException(status_code=400, detail="Please request a new code (tap Resend OTP).")
    attempts = submission.get("otp_attempts") or 0
    if attempts > MAX_OTP_ATTEMPTS:
        raise HTTPException(status_code=400, detail="Too many wrong codes. Please request a new code (tap Resend OTP).")
    if (submission.get("otp_expiry") or "") < datetime.now(timezone.utc).isoformat():
        raise HTTPException(status_code=400, detail="OTP has expired. Please request a new one.")
    if not code_matches(submission["otp_hash"], "signing", token, body.otp):
        left = MAX_OTP_ATTEMPTS - attempts
        if left <= 0:
            await db.signing_submissions.update_one({"token": token}, {"$set": {"otp_hash": None}})
            raise HTTPException(status_code=400, detail="Too many wrong codes. Please request a new code (tap Resend OTP).")
        raise HTTPException(status_code=400, detail=f"Invalid OTP. {left} attempt{'s' if left != 1 else ''} left.")

    await db.signing_submissions.update_one(
        {"token": token},
        {"$set": {"otp_verified": True, "otp_hash": None}}
    )
    return {"success": True, "message": "OTP verified"}


# ── Public: submit signature + Aadhaar card (front + back) ───────────────────

class SubmitBody(BaseModel):
    signature: str | None = None       # base64 data URL
    aadhar_front: str | None = None    # base64 data URL
    aadhar_back: str | None = None     # base64 data URL
    installation_photo: str | None = None  # optional; base64 data URL

@router.post("/submit/{token}")
async def submit_signing(token: str, body: SubmitBody, background_tasks: BackgroundTasks):
    db = get_db()
    submission = await db.signing_submissions.find_one({"token": token})
    if not submission:
        raise HTTPException(status_code=404, detail="Invalid link")
    if otp_required() and not submission.get("otp_verified"):
        raise HTTPException(status_code=403, detail="OTP not verified")
    if submission.get("submitted"):
        raise HTTPException(status_code=409, detail="Already submitted")
    # Claimed in one step, so a double tap (or two tabs) saves and regenerates
    # once. A claim older than SUBMIT_CLAIM_MINUTES (server stopped midway) can
    # be taken again.
    if not await _claim_submit(db, token):
        raise HTTPException(status_code=409, detail="Your signature is already being saved. Please wait a moment.")
    try:
        return await _submit(db, token, submission, body, background_tasks)
    except BaseException:
        await db.signing_submissions.update_one({"token": token, "submitted": {"$ne": True}},
                                                {"$unset": {"submitting_at": ""}})
        raise


SUBMIT_CLAIM_MINUTES = 5


async def _claim_submit(db, token: str) -> bool:
    now = datetime.now(timezone.utc)
    stale = (now - timedelta(minutes=SUBMIT_CLAIM_MINUTES)).isoformat()
    res = await db.signing_submissions.update_one(
        {"token": token, "submitted": {"$ne": True}, "$or": [
            {"submitting_at": {"$exists": False}}, {"submitting_at": None}, {"submitting_at": {"$lt": stale}},
        ]},
        {"$set": {"submitting_at": now.isoformat()}},
    )
    return res.matched_count == 1


async def _submit(db, token: str, submission: dict, body: "SubmitBody", background_tasks: BackgroundTasks):
    customer_id = submission["customer_id"]
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)})
    if not customer:
        raise HTTPException(status_code=404, detail="Customer not found")

    if customer.get("signed_by") == "office" and generation_running(customer):
        raise HTTPException(status_code=409, detail="Your documents are being prepared. Please try again in a minute.")

    # Save signature + Aadhaar card (front & back) to R2 under the customer's
    # prefix. Aadhaar images stay full-colour JPEGs (no black/white filter).
    # Decoding and resizing the images is CPU work: done on the event loop it
    # would hold up every other request while it runs (Render's free plan has
    # a tenth of a CPU). Do it in a worker thread, then upload all three at once.
    # No signing without all three: a document is "signed" only with the
    # customer's signature and both sides of their Aadhaar on it.
    prefix = storage.customer_prefix(customer_id)
    images = await asyncio.to_thread(_prepare_signing_images, body)
    absent = [label for key, label in REQUIRED_IMAGES if key not in {k for _d, k, _m in images}]
    if absent:
        raise HTTPException(status_code=422, detail=(
            f"Your {' and '.join(absent)} didn't come through. Please add {'it' if len(absent) == 1 else 'them'} "
            "again and tap Sign All Documents."))
    await asyncio.gather(*(
        asyncio.to_thread(storage.upload_bytes, data, prefix + key, mime)
        for data, key, mime in images
    ))

    # The optional installation photo becomes the customer's installation photo
    # document (replacing one the office uploaded). Best effort: a bad photo
    # never stops the signing.
    photo_saved = False
    photo_raw = _decode_base64_image(body.installation_photo)
    if photo_raw:
        from .uploads import store_installation_photo
        try:
            await store_installation_photo(customer_id, photo_raw)
            photo_saved = True
        except Exception as e:
            print(f"Installation photo from the signing page not saved for {customer_id}: {e!r}")

    now = datetime.now(timezone.utc)
    download_expires_at = (now + timedelta(days=settings.DOWNLOAD_WINDOW_DAYS)).isoformat()
    await db.signing_submissions.update_one(
        {"token": token},
        {"$set": {
            "submitted": True,
            "submitted_at": now.isoformat(),
            # Signed without the email code (SIGNING_OTP_REQUIRED off).
            "otp_skipped": not submission.get("otp_verified"),
            "download_expires_at": download_expires_at,
        }}
    )
    await db.customers.update_one(
        {"_id": parse_object_id(customer_id)},
        # "signed" only once the documents carry the signature (_regen_after_signing).
        # This signature and Aadhaar now go on every document (signed_docs.link_signed).
        {"$set": {"signing_status": "finalizing", "signed_by": "customer", "link_signed_at": now.isoformat(),
                  **generating_set()},
         "$unset": {"signing_problem": "", "office_signing": ""}}
    )

    # Regenerate docs so they embed the freshly-saved signature & Aadhaar. The
    # images go straight to the generator (no read back from R2), so the signed
    # documents carry them even if that read would fail.
    background_tasks.add_task(_regen_after_signing, customer_id, {
        IMAGE_FOR_KEY[key]: data for data, key, _mime in images
    })
    detail = {}
    if photo_saved:
        detail["installation_photo"] = True
    if not submission.get("otp_verified"):
        detail["otp_skipped"] = True
    await activity.record("customer_signed", None, customer=customer, detail=detail or None)

    return {"success": True, "message": "Documents signed successfully"}


# ── Public: download finalized documents (after signing) ─────────────────────

async def _signed_customer(token: str) -> dict:
    """The customer behind a signed link whose documents may be downloaded now."""
    db = get_db()
    submission = await db.signing_submissions.find_one({"token": token})
    if not submission:
        raise HTTPException(status_code=404, detail="Invalid link")
    if not submission.get("submitted"):
        raise HTTPException(status_code=403, detail="Documents have not been signed yet")

    expires_at = submission.get("download_expires_at")
    if expires_at and expires_at < datetime.now(timezone.utc).isoformat():
        raise HTTPException(status_code=410, detail="The download window for these documents has expired.")

    customer = await db.customers.find_one({"_id": ObjectId(submission["customer_id"])})
    if not customer or not customer.get("r2_prefix"):
        raise HTTPException(status_code=404, detail="No documents found")

    if generation_running(customer):
        raise HTTPException(status_code=425, detail="Your documents are still being finalized. Please try again in a few seconds.")
    from ..services.signed_docs import effective_signing_status
    if effective_doc_status(customer) == "failed" or effective_signing_status(customer) != "signed":
        # The rebuild with the signature failed (or was cut off): don't hand out the old files.
        raise HTTPException(status_code=503, detail="We couldn't finish your signed documents. Please contact us and we'll send them to you.")
    return customer


@router.get("/download/{token}/links")
async def signed_docs_links(token: str):
    """
    The signed bundle as short-lived direct R2 links: the signing page
    downloads them (free from R2), puts the stamped first page in front of the
    NP Agreement where `stamp_url` is given, and zips them itself — the same
    files `/download/{token}` zips here, without passing through this server.
    """
    customer = await _signed_customer(token)
    from ..services.doc_generation import bundle_links
    files = await bundle_links(customer["r2_prefix"], customer.get("CONSUMER_NAME"))
    if not files:
        raise HTTPException(status_code=404, detail="No finalized documents available")
    return {"success": True, "data": {"files": files}}


# Server-built zip: the fallback when the page can't fetch from R2 directly,
# and for pages opened before /links existed.
@router.get("/download/{token}")
async def download_signed_docs(token: str):
    customer = await _signed_customer(token)
    from ..services.doc_generation import build_customer_bundle, zip_bundle
    bundle = await build_customer_bundle(customer["r2_prefix"], customer.get("CONSUMER_NAME"))
    if not bundle:
        raise HTTPException(status_code=404, detail="No finalized documents available")

    # PDFs are already compressed, so zip with ZIP_STORED (no wasted DEFLATE CPU)
    # and build it off the event loop so the sync zip work never blocks others.
    buf = await asyncio.to_thread(zip_bundle, bundle)

    safe_name = customer.get("CONSUMER_NAME", "documents").replace(" ", "_")
    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={"Content-Disposition": f"attachment; filename={safe_name}_documents.zip"},
    )


# R2 file name -> the generator's image key.
IMAGE_FOR_KEY = {SIGNATURE_KEY: "signature", AADHAR_FRONT_KEY: "aadhar_front", AADHAR_BACK_KEY: "aadhar_back"}


async def _regen_after_signing(customer_id: str, image_bytes: dict | None = None):
    """Make the signed documents; "signed" only if every one carries the
    signature and both Aadhaar photos (services/signed_docs.py)."""
    from ..services.signed_docs import make_documents
    db = get_db()
    customer = await db.customers.find_one({"_id": parse_object_id(customer_id)})
    if customer:
        await make_documents(db, customer, image_bytes or {})


# What the submit must carry: (image key, what the customer is told is missing).
REQUIRED_IMAGES = ((SIGNATURE_KEY, "signature"), (AADHAR_FRONT_KEY, "Aadhaar front photo"),
                   (AADHAR_BACK_KEY, "Aadhaar back photo"))


def _prepare_signing_images(body: "SubmitBody") -> list[tuple[bytes, str, str]]:
    """Decode and shrink the submitted images (synchronous CPU work — run it in
    a thread). Returns (bytes, R2 key, content type) for each image sent."""
    out = []
    for data_url, key, mime, compress in (
        (body.signature, SIGNATURE_KEY, "image/png", _compress_signature),
        (body.aadhar_front, AADHAR_FRONT_KEY, "image/jpeg", _compress_photo),
        (body.aadhar_back, AADHAR_BACK_KEY, "image/jpeg", _compress_photo),
    ):
        raw = _decode_base64_image(data_url)
        if not raw:
            continue
        try:
            out.append((compress(raw), key, mime))
        except Exception as e:  # not a picture: left out, so the submit asks again
            print(f"Signing image {key} unreadable: {e!r}")
    return out


def _decode_base64_image(data_url: str) -> bytes | None:
    if not data_url:
        return None
    try:
        encoded = data_url.split(",", 1)[1] if "," in data_url else data_url
        return base64.b64decode(encoded)
    except Exception as e:
        print(f"Failed to decode image: {e}")
        return None


def has_ink(img: Image.Image) -> bool:
    """Any visible dark stroke (an empty pad gives a blank / transparent image)."""
    grey, alpha = img.convert("LA").split()
    seen = alpha.point(lambda a: 255 if a > 32 else 0)
    dark = grey.point(lambda v: 255 if v < 200 else 0)
    return ImageChops.multiply(seen, dark).getbbox() is not None


def _compress_signature(raw: bytes, max_bytes: int = 5 * 1024 * 1024) -> bytes:
    """Resize signature to max 800×400 px and re-encode as PNG."""
    img = Image.open(io.BytesIO(raw)).convert("RGBA")
    if not has_ink(img):
        raise ValueError("blank signature")
    img.thumbnail((800, 400), Image.LANCZOS)
    out = io.BytesIO()
    img.save(out, format="PNG", optimize=True)
    return out.getvalue()


# Aadhaar photos are printed 2.8 inches wide in the Aadhaar declaration, so
# 1000 px on the long side is still ~350 dpi there, at about a third of the
# bytes of the old 1200 px / quality 85 (smaller uploads, PDFs and zips).
AADHAAR_PHOTO_MAX_PX = 1000
AADHAAR_PHOTO_QUALITY = 75


def _compress_photo(raw: bytes, max_bytes: int = 5 * 1024 * 1024) -> bytes:
    """Resize photo to at most AADHAAR_PHOTO_MAX_PX on its long side and
    re-encode as JPEG, reducing quality until under max_bytes."""
    img = ImageOps.exif_transpose(Image.open(io.BytesIO(raw))).convert("RGB")
    img.thumbnail((AADHAAR_PHOTO_MAX_PX, AADHAAR_PHOTO_MAX_PX), Image.LANCZOS)
    quality = AADHAAR_PHOTO_QUALITY
    while quality >= 50:
        out = io.BytesIO()
        img.save(out, format="JPEG", quality=quality, optimize=True)
        if out.tell() <= max_bytes:
            return out.getvalue()
        quality -= 10
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=50, optimize=True)
    return out.getvalue()
