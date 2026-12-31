"""
The admin's Activity page (GET /api/activity, routers/activity.py): one day of
the activity log (services/activity.py) turned into readable entries — who did
what, to which customer, with every change as old → new — plus the day's tiles
and a card per person.

`build_feed` is pure (records in, page data out) so it is tested on its own.
Nothing new is logged for this page: it only reads what every write endpoint
already records for the daily digest.
"""
from collections import Counter
from datetime import datetime, timezone

from ..core.localtime import BUSINESS_TZ
from ..core.permissions import ROLE_LABELS
from ..models.customer import field_label
from ..models.installation import GROUP_LABELS, STEP_LABELS
from .activity import ACTIONS
from .site_capture import PART_LABELS
from .formatting import fmt_date, fmt_inr, fmt_number

# Page filters. Every action is in exactly one; "login" is hidden unless asked.
CATEGORIES = {
    "reg": "New registrations",
    "cust": "Customer edits",
    "step": "Installation steps",
    "pay": "Payments",
    "doc": "Documents & signing",
    "quo": "Quotations",
    "acc": "Users & settings",
    "login": "Sign-ins",
}

ACTION_CATEGORY = {
    "customer_created": "reg",
    "customer_updated": "cust",
    "customer_deleted": "cust",
    "hold_changed": "cust",
    "steps_changed": "step",
    "serials_saved": "step",
    "worker_assigned": "step",
    "site_link_sent": "step",
    "site_link_cancelled": "step",
    "site_part_sent": "step",
    "site_serials_edited": "step",
    "site_photo_used": "step",
    "site_owner_cleared": "step",
    "site_look_done": "step",
    "site_photo_rotated": "step",
    "site_reset": "step",
    "inverter_link_sent": "step",
    "inverter_links_sent": "step",
    "inverter_photo_received": "step",
    "inverter_photo_added": "step",
    "inverter_photo_checked": "step",
    "inverter_photo_uploaded": "step",
    "subsidy_check_uploaded": "step",
    "subsidy_check_marked": "step",
    "subsidy_not_yet": "step",
    "portal_status_applied": "step",
    "payment_saved": "pay",
    "payments_imported": "pay",
    "payments_import_undone": "pay",
    "receipt_sent": "pay",
    "receipt_printed": "pay",
    "worker_payment_added": "pay",
    "worker_payment_updated": "pay",
    "worker_payment_deleted": "pay",
    "worker_rates_changed": "pay",
    "worker_opening_changed": "pay",
    "gattu_changed": "step",
    "invoice_saved": "pay",
    "invoice_sent": "pay",
    "dealer_update_sent": "pay",
    "dealer_updates_sent": "pay",
    "dealer_update_settings": "acc",
    "invoice_printed": "pay",
    "documents_generated": "doc",
    "agreement_made": "doc",
    "release_order_photo": "doc",
    "release_order_sent": "doc",
    "agreement_signature_saved": "doc",
    "agreement_signature_removed": "doc",
    "aadhaar_photo_saved": "doc",
    "office_signature_agreed": "doc",
    "office_documents_built": "doc",
    "file_uploaded": "doc",
    "file_deleted": "doc",
    "signing_link_sent": "doc",
    "customer_signed": "doc",
    "signing_incomplete": "doc",
    "quotation_created": "quo",
    "quotation_updated": "quo",
    "quotation_deleted": "quo",
    "login": "login",
}  # everything else (accounts, users, dropdown lists, old plan actions) → "acc"

# Sentence after the person's name ("Priya <verb> <customer>").
VERBS = {
    "customer_created": "added a new customer",
    "customer_updated": "edited customer",
    "customer_deleted": "deleted customer",
    "hold_changed": "changed hold for",
    "steps_changed": "updated installation steps for",
    "serials_saved": "saved inverter serials for",
    "worker_assigned": "assigned a worker for",
    "site_link_sent": "sent the site link for",
    "site_link_cancelled": "cancelled the site link for",
    "site_part_sent": "sent site work for",
    "site_serials_edited": "corrected site serials for",
    "site_photo_used": "used the site installation photo for",
    "site_owner_cleared": "let a site part be sent again for",
    "site_look_done": "looked at the site photo and serials of",
    "site_photo_rotated": "turned a site photo for",
    "site_reset": "reset the site work of",
    "inverter_link_sent": "sent the inverter photo link to",
    "inverter_links_sent": "sent inverter photo links on WhatsApp",
    "inverter_photo_received": "sent the inverter photos for",
    "inverter_photo_added": "added inverter photos for",
    "inverter_photo_checked": "checked the inverter photos of",
    "inverter_photo_uploaded": "marked the inverter photos uploaded for",
    "subsidy_check_uploaded": "uploaded the portal MIS file",
    "subsidy_check_marked": "ticked Subsidy Received from the Portal page",
    "subsidy_not_yet": "checked the portal: subsidy not yet for",
    "portal_status_applied": "approved the portal status changes from",
    "payment_saved": "saved payments for",
    "payments_imported": "imported Tally payments for",
    "payments_import_undone": "undid the Tally payment import for",
    "receipt_sent": "sent a payment receipt to",
    "receipt_printed": "printed a payment receipt for",
    "worker_payment_added": "entered a payment to worker",
    "worker_payment_updated": "edited a payment to worker",
    "worker_payment_deleted": "deleted a payment to worker",
    "worker_rates_changed": "changed the worker rates",
    "worker_opening_changed": "changed the opening balance of worker",
    "gattu_changed": "changed the gattu count of",
    "invoice_saved": "saved the tax invoice for",
    "dealer_update_sent": "sent a dealer their WhatsApp update",
    "dealer_updates_sent": "sent the dealers their daily WhatsApp update",
    "dealer_update_settings": "changed the dealer WhatsApp update settings",
    "invoice_sent": "sent the tax invoice to",
    "invoice_printed": "printed the tax invoice for",
    "documents_generated": "generated documents for",
    "agreement_made": "made the agreement for",
    "release_order_photo": "added a generation meter photo for the release order of",
    "release_order_sent": "sent the release order of",
    "agreement_signature_saved": "added the agreement signature for",
    "agreement_signature_removed": "removed the agreement signature for",
    "aadhaar_photo_saved": "added an Aadhaar photo for",
    "office_signature_agreed": "confirmed the customer agreed to the signature on all documents:",
    "office_documents_built": "built the signed documents for",
    "file_uploaded": "uploaded a file for",
    "file_deleted": "removed an uploaded file for",
    "signing_link_sent": "sent a signing link to",
    "customer_signed": "signed their documents",
    "signing_incomplete": "couldn't finish the signed documents of",
    "quotation_created": "made a quotation for",
    "quotation_updated": "edited a quotation for",
    "quotation_deleted": "deleted a quotation for",
    "user_access_changed": "changed access for",
    "catalog_added": "added a dropdown option",
    "catalog_changed": "changed a dropdown option",
    "catalog_renamed": "renamed a dropdown option",
    "catalog_deleted": "deleted a dropdown option",
}

# Recomputed by the server on every save: shown nowhere as an edit.
DERIVED_FIELDS = frozenset({
    "TOTAL_PANEL_CAPACITY", "INVERTER_GUARANTEE", "PANEL_GUARANTEE", "INSTALLATION_DATE",
    "REGISTERED_DATE", "customer_category",
})
MONEY_FIELDS = frozenset({"SYSTEM_COST", "AGREEMENT_SYSTEM_COST", "total", "total_pay", "subsidy", "amount",
                          "structure_per_kw", "colour_per_3kw", "gattu_each", "wiring_site", "panel_base", "panel_extra"})
KW_FIELDS = frozenset({"SOLAR_CAPACITY", "SANCTIONED_CAPACITY", "INVERTER_CAPACITY", "kw", "system_kw"})
UPLOAD_KINDS = {"installation": "Installation photo", "np_stamp": "Stamped NP page", "dcr": "DCR",
                "aadhar": "Aadhaar photo"}
PAYMENT_MODES = {"cash": "Cash", "online": "Online", "cheque": "Cheque"}
JOB_LABELS = {"structure": "Solar Structure", "grouting": "Cement Grouting", "colour": "Painting / Coating",
              "wiring": "Wiring & Inverter", "inverter": "Inverter", "panels": "Solar Panels",
              "painting": "Painting / Coating", "office": "Documents Ready", "dcr_rts": "DCR Ready & RTS Upload",
              "net_meter": "Net Meter Installation"}
OTHER_LABELS = {"roles": "Roles", "is_active": "Active", "dealer_name": "Dealer", "email": "Email", "username": "Username",
                "name": "Name", "kw": "System kW", "total": "Total pay", "warranty": "Warranty",
                "active": "Shown in lists", "parent": "District", "phone": "Mobile", "tasks": "Does",
                "customer_name": "Customer name", "customer_phone": "Customer mobile",
                "worker_name": "Worker", "amount": "Amount", "date": "Date", "mode": "Mode", "note": "Note",
                "structure_per_kw": "Structure per kW", "colour_per_3kw": "Colour per 3 kW", "gattu_each": "Gattu, each",
                "wiring_site": "Wiring per site", "panel_base": "Panels, up to 6", "panel_extra": "Each extra panel",
                "start": "Count work from",
                "system_kw": "System kW", "total_pay": "Total pay", "subsidy": "Subsidy"}

DASH = "—"


def local_time(at) -> str | None:
    """'4:10 PM' in India's time (Mongo hands back naive UTC datetimes)."""
    if not isinstance(at, datetime):
        return None
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return at.astimezone(BUSINESS_TZ).strftime("%I:%M %p").lstrip("0")


def _iso(at) -> str | None:
    if not isinstance(at, datetime):
        return None
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return at.isoformat()


def show_value(field: str, v) -> str:
    """One logged value as the page prints it."""
    if (v is None or v == "" or v == []) and field != "tasks":
        return DASH
    if field == "tasks":  # a worker's office tasks (catalog WORKER_TASKS)
        from ..models.catalog import WORKER_TASKS
        if not v:
            return "Site work"
        return ", ".join(WORKER_TASKS.get(t, {}).get("label", str(t)) for t in v)
    if field == "CONSUMER_AADHAR":  # never the whole number on a monitoring page
        digits = "".join(ch for ch in str(v) if ch.isdigit())
        return "xxxx xxxx " + digits[-4:] if len(digits) >= 4 else "xxxx"
    if isinstance(v, bool):
        return "Yes" if v else "No"
    if isinstance(v, list):
        return ", ".join(ROLE_LABELS.get(x, str(x)) if field == "roles" else str(x) for x in v) or DASH
    if isinstance(v, dict):
        return ", ".join(f"{k}: {x}" for k, x in v.items())
    try:
        if field in MONEY_FIELDS:
            return "₹" + fmt_inr(v)
        if field in KW_FIELDS:
            return fmt_number(v) + " kW"
        if field == "PANEL_WATT":
            return fmt_number(v) + " W"
        if field == "mode":
            return PAYMENT_MODES.get(v, str(v))
        if field.endswith("_DATE") or field in ("date", "start"):
            return fmt_date(v)
    except (TypeError, ValueError):
        pass
    return str(v)


def _label(field: str) -> str:
    return OTHER_LABELS.get(field) or field_label(field)


def _field_rows(changes: dict | None, skip=frozenset()) -> list[dict]:
    rows = []
    for k, ch in (changes or {}).items():
        if k in skip or not isinstance(ch, dict):
            continue
        rows.append({"label": _label(k), "from": show_value(k, ch.get("from")), "to": show_value(k, ch.get("to"))})
    return rows


def _step_state(s: dict | None) -> str:
    s = s or {}
    if s.get("status") != "done":
        return "Pending"
    parts = ["Done"]
    if s.get("completed_date"):
        parts.append(show_value("date", s["completed_date"]))
    if s.get("performed_by"):
        parts.append(s["performed_by"])
    return " · ".join(parts)


def _payment_text(p: dict) -> str:
    parts = ["₹" + fmt_inr(p.get("amount") or 0)]
    if p.get("mode"):
        parts.append(PAYMENT_MODES.get(p["mode"], p["mode"]))
    if p.get("cheque_no"):
        parts.append(f"cheque {p['cheque_no']}")
    if p.get("date"):
        parts.append(show_value("date", p["date"]))
    return " · ".join(parts)


def describe(a: dict, created: dict | None = None) -> dict:
    """One activity record → {verb, subject, changes[], note}."""
    action = a.get("action")
    d = a.get("detail") or {}
    subject = a.get("customer_name") or ""
    changes: list[dict] = []
    note = ""

    if action == "customer_created":
        c = created or {}
        bits = []
        if c.get("SOLAR_CAPACITY") is not None:
            bits.append(show_value("SOLAR_CAPACITY", c["SOLAR_CAPACITY"]))
        if c.get("DEALER_NAME"):
            bits.append("Dealer: " + c["DEALER_NAME"])
        if c.get("INSTALLATION_DISTRICT"):
            bits.append(c["INSTALLATION_DISTRICT"])
        note = " · ".join(bits)
    elif action == "customer_updated":
        changes = _field_rows(d.get("changes"), skip=DERIVED_FIELDS)
        if not changes and d.get("fields"):  # early records kept only the names
            note = "Changed: " + ", ".join(_label(f) for f in d["fields"] if f not in DERIVED_FIELDS)
    elif action == "customer_deleted":
        note = "The full record is kept in the history."
    elif action == "hold_changed":
        on = bool(d.get("on_hold"))
        changes = [{"label": "On hold", "from": "No" if on else "Yes", "to": "Yes" if on else "No"}]
        if on and d.get("reason"):
            note = "Reason: " + d["reason"]
    elif action == "steps_changed":
        for key, ch in (d.get("steps") or {}).items():
            changes.append({"label": STEP_LABELS.get(key, key), "from": _step_state(ch.get("from")),
                            "to": _step_state(ch.get("to"))})
        if not changes:
            done = [STEP_LABELS.get(k, k) for k in d.get("done") or []]
            undone = [STEP_LABELS.get(k, k) for k in d.get("undone") or []]
            note = "; ".join(x for x in ("Done: " + ", ".join(done) if done else "",
                                         "Un-ticked: " + ", ".join(undone) if undone else "") if x)
    elif action == "serials_saved":
        changes = _field_rows(d.get("changes"))
    elif action == "worker_assigned":
        job = JOB_LABELS.get(d.get("job"), GROUP_LABELS.get(d.get("job"), d.get("job") or "job"))
        w = (d.get("field_changes") or {}).get("worker") or {}
        changes = [{"label": f"Worker · {job}", "from": w.get("from") or DASH, "to": w.get("to") or DASH}]
    elif action == "site_link_sent":
        if d.get("worker"):
            jobs = ", ".join(JOB_LABELS.get(j) or PART_LABELS.get(j, j) for j in d.get("jobs") or [])
            note = f"Link for {d['worker']}" + (f": {jobs}" if jobs else "") + (" (new link)" if d.get("renew") or d.get("new") else "")
    elif action == "site_link_cancelled":
        note = "Link of " + ", ".join(d.get("workers") or []) if d.get("workers") else ""
    elif action == "site_part_sent":
        part = PART_LABELS.get(d.get("part"), d.get("part") or "")
        bits = [part]
        if d.get("serials"):
            bits.append(f"{d['serials']} panel serials" + (f" ({d['from_photo']} as photo)" if d.get("from_photo") else ""))
        if d.get("serial"):
            bits.append(f"serial {d['serial']}")
        if (d.get("send") or 1) > 1:
            bits.append(f"sent {d['send']} times")
        note = " · ".join(b for b in bits if b)
    elif action in ("inverter_links_sent", "inverter_photo_uploaded"):
        names = [n for n in d.get("names") or [] if n]
        note = ("Undone: " if d.get("on") is False else "") + f"{d.get('count') or len(names)}: " + ", ".join(names[:20])
        note += f" and {len(names) - 20} more" if len(names) > 20 else ""
    elif action in ("inverter_photo_received", "inverter_photo_added"):
        note = "Location added" if d.get("location_only") else "" if d.get("location") else "No location"
    elif action == "inverter_photo_checked":
        note = "Accepted" if d.get("ok") else "New photo needed: " + {
            "serial": "serial number not readable", "blurry": "blurry", "wrong": "not the inverter",
            "far": "too far away", "location": "no location", "again": "collect again"}.get(d.get("reason"), "")
    elif action == "site_reset":
        names = {"panels": "Panels", "wiring": "Wiring", "inverter": "Inverter"}
        for p in d.get("parts") or []:
            sent = (d.get("sent") or {}).get(p) or {}
            bits = [f"sent by {sent['worker']}" if sent.get("worker") else "", f"{sent.get('photos') or 0} photos"]
            if p == "panels":
                bits.append(f"{sent.get('serials') or 0} serials")
            if p == "inverter" and sent.get("serial"):
                bits.append(f"serial {sent['serial']}")
            changes.append({"label": f"{names.get(p, p)} (site)", "from": ", ".join(b for b in bits if b), "to": DASH})
        if d.get("inverter_cleared"):
            changes.append({"label": "Inverter serial", "from": d["inverter_cleared"], "to": DASH})
        bits = []
        if d.get("unticked"):
            bits.append("Un-ticked: " + ", ".join(STEP_LABELS.get(k, k) for k in d["unticked"]))
        if d.get("photo_doc_removed"):
            bits.append("installation photo removed")
        if d.get("links_cancelled"):
            bits.append(f"{len(d['links_cancelled'])} link(s) cancelled")
        note = "; ".join(bits)
    elif action == "site_serials_edited":
        what = "Inverter serial" if d.get("part") == "inverter" else "Panel"
        for ch in d.get("changes") or []:
            label = what if d.get("part") == "inverter" else f"Panel {ch.get('slot')}"
            changes.append({"label": label, "from": ch.get("from") or DASH, "to": ch.get("to") or DASH})
    elif action == "subsidy_check_uploaded":
        n = d.get("counts") or {}
        st = d.get("status") or {}
        moved = f"{st.get('moved', 0)} moved on the portal, " if st else ""
        note = (f"{d.get('file') or 'MIS file'}: {moved}{n.get('new', 0)} subsidies not ticked here, "
                f"{n.get('already', 0)} already ticked, {n.get('coming', 0)} coming")
    elif action == "portal_status_applied":
        for r in d.get("missing") or []:
            changes.append({"label": r.get("name") or "Customer", "from": r.get("from") or DASH,
                            "to": "Missing on portal"})
        note = (f"{d.get('file') or 'Portal file'}: {d.get('moved', 0)} stage changes, "
                f"{len(d.get('missing') or [])} missing on portal, {d.get('details', 0)} details refreshed")
    elif action == "subsidy_check_marked":
        for t in d.get("ticked") or []:
            changes.append({"label": t.get("name") or "Customer", "from": "Pending",
                            "to": (f"Received {fmt_date(t['date'])}" if t.get("date")
                                   else "Received, portal date awaited")
                                  + (f" · ₹{fmt_inr(t['amount'])}" if t.get("amount") else "")})
        note = d.get("file") or ""
    elif action in ("payments_imported", "payments_import_undone"):
        for p in d.get("added") or []:
            changes.append({"label": "Payment added (Tally)", "from": DASH, "to": _payment_text(p)})
        for p in d.get("removed") or []:
            changes.append({"label": "Payment removed (Tally)", "from": _payment_text(p), "to": DASH})
        for r in d.get("redated") or []:
            changes.append({"label": f"Payment date · ₹{fmt_inr(r.get('amount') or 0)}",
                            "from": fmt_date(r.get("from")) or DASH, "to": fmt_date(r.get("to")) or DASH})
        note = f"Batch {d['batch']}" if d.get("batch") else ""
    elif action == "payment_saved":
        for p in d.get("added") or []:
            changes.append({"label": "Payment added", "from": DASH, "to": _payment_text(p)})
        for p in d.get("removed") or []:
            changes.append({"label": "Payment removed", "from": _payment_text(p), "to": DASH})
        if not changes:
            if d.get("added_count"):
                note = f"{d['added_count']} payment(s) added · ₹{fmt_inr(d.get('added_amount') or 0)}"
            elif d.get("removed_count"):
                note = f"{d['removed_count']} payment(s) removed · ₹{fmt_inr(d.get('removed_amount') or 0)}"
            else:
                note = "Payment details edited"
    elif action in ("worker_payment_added", "worker_payment_updated", "worker_payment_deleted"):
        subject = d.get("worker") or "a worker"
        note = " · ".join(x for x in (_payment_text(d), d.get("note")) if x)
        changes = _field_rows(d.get("changes"))
    elif action == "worker_rates_changed":
        changes = _field_rows(d.get("changes"))
        note = f"For work done from {show_value('date', d.get('from_day'))}" if set(d.get("changes") or {}) - {"start"} else ""
    elif action == "worker_opening_changed":
        subject = d.get("worker") or "a worker"
        changes = [{"label": "Opening balance", "from": show_value("amount", d.get("from")),
                    "to": show_value("amount", d.get("to"))}]
    elif action == "gattu_changed":
        changes = [{"label": "Gattu", "from": show_value("gattu", d.get("from")), "to": show_value("gattu", d.get("to"))}]
    elif action in ("receipt_sent", "receipt_printed"):
        note = f"Receipt {d['receipt_no']}" if d.get("receipt_no") else ""
        if action == "receipt_sent":
            note = (note + " · " if note else "") + "on WhatsApp"
    elif action in ("invoice_saved", "invoice_sent", "invoice_printed"):
        note = f"Invoice {d['invoice_no']}" if d.get("invoice_no") else ""
        if action == "invoice_saved":
            if d.get("total") is not None:
                note = (note + " · " if note else "") + "₹" + fmt_inr(d["total"])
            changes = _field_rows(d.get("changes"))
        elif action == "invoice_sent":
            note = (note + " · " if note else "") + "on WhatsApp"
    elif action in ("file_uploaded", "file_deleted"):
        note = UPLOAD_KINDS.get(d.get("kind"), d.get("kind") or "File")
    elif action == "aadhaar_photo_saved":
        note = (d.get("side") or "").capitalize()
    elif action == "release_order_sent":
        note = {"photo": "Meter photo", "both": "Photo with the message"}.get(d.get("what"), "Message on WhatsApp")
        if d.get("to"):
            note += f" · to {d['to']}"
    elif action == "agreement_made":
        note = "Page 1, for the stamp paper" if d.get("part") == "first_page" else "Complete, signed"
    elif action == "signing_link_sent":
        note = "Sent on WhatsApp" if d.get("via") == "whatsapp" else ("Link copied" if d.get("via") == "copy" else "")
        if d.get("otp_skipped"):
            note = (note + " · " if note else "") + "no OTP"
    elif action in ("quotation_created", "quotation_updated", "quotation_deleted"):
        subject = d.get("name") or "a prospect"
        bits = [show_value("kw", d["kw"])] if d.get("kw") is not None else []
        if d.get("total") is not None:
            bits.append(show_value("total", d["total"]))
        note = " · ".join(bits)
        if action == "quotation_updated":
            changes = _field_rows(d.get("changes"), skip=frozenset({"header", "created_by_name"}))
    elif action == "user_access_changed":
        subject = d.get("target") or "a user"
        changes = _field_rows(d.get("changes"))
    elif action in ("catalog_added", "catalog_changed", "catalog_deleted"):
        kind = (d.get("type") or "").replace("_", " ")
        note = f"{kind.capitalize()}: {d.get('value')}" if d.get("value") else kind.capitalize()
        changes = _field_rows(d.get("changes"))
        if d.get("customers"):
            note += f" · guarantee updated on {d['customers']} customer{'s' if d['customers'] != 1 else ''}"
    elif action == "catalog_renamed":
        kind = (d.get("type") or "").replace("_", " ")
        n = d.get("customers") or 0
        note = kind.capitalize() + (f" · {n} customer{'s' if n != 1 else ''} updated" if n else "")
        changes = [{"label": "Name", "from": d.get("from") or DASH, "to": d.get("to") or DASH}]
    elif action in ("name_changed", "username_changed", "email_changed"):
        f = {"name_changed": "name", "username_changed": "username"}.get(action, "email")
        changes = [{"label": _label(f), "from": show_value(f, d.get("from")), "to": show_value(f, d.get("to"))}]

    verb = VERBS.get(action) or (ACTIONS.get(action) or action or "").lower()
    if action == "customer_signed":
        subject = ""
        if d.get("otp_skipped"):
            note = (note + " · " if note else "") + "Signed without OTP"
    if action == "signing_incomplete":
        note = d.get("problem") or note
    return {"verb": verb, "subject": subject, "changes": changes, "note": note}


def build_feed(acts: list[dict], users: list[dict], created: dict | None = None) -> dict:
    """The page's data for one day.

    acts     the day's activity_log records (any order)
    users    users (for the person cards: every active user with a role, and
             anyone in the log)
    created  customer_id → that customer's {SOLAR_CAPACITY, DEALER_NAME,
             INSTALLATION_DISTRICT} for the day's customer_created records
    """
    created = created or {}
    acts = sorted(acts, key=lambda a: a.get("at") or datetime.min, reverse=True)
    entries = []
    for a in acts:
        action = a.get("action")
        cat = ACTION_CATEGORY.get(action, "acc")
        who = a.get("user_name") or {"customer_signed": "The customer",
                                     "signing_incomplete": "The app"}.get(action, "Someone")
        entries.append({
            "id": str(a.get("_id") or ""),
            "at": _iso(a.get("at")),
            "time": local_time(a.get("at")),
            "action": action,
            "category": cat,
            "user_id": a.get("user_id"),
            "who": who,
            "customer_id": a.get("customer_id"),
            **describe(a, created.get(a.get("customer_id") or "")),
        })

    work = [e for e in entries if e["category"] != "login"]
    counts = Counter(e["category"] for e in entries)
    steps_done = steps_undone = 0
    pay_added = pay_count = pay_removed = 0
    for a in acts:
        d = a.get("detail") or {}
        if a.get("action") == "steps_changed":
            steps_done += len(d.get("done") or [])
            steps_undone += len(d.get("undone") or [])
        elif a.get("action") == "payment_saved":
            pay_added += int(d.get("added_amount") or 0)
            pay_count += int(d.get("added_count") or 0)
            pay_removed += int(d.get("removed_count") or 0)

    # ── One card per person ──
    per: dict[str, dict] = {}
    for e in entries:
        if not e["user_id"]:
            continue
        p = per.setdefault(e["user_id"], {"count": 0, "signed_in": 0, "cats": Counter(),
                                          "first": None, "last": None, "name": e["who"]})
        if e["category"] == "login":
            p["signed_in"] += 1
            continue
        p["count"] += 1
        p["cats"][e["action"]] += 1
        p["last"] = p["last"] or e["time"]   # entries are newest first
        p["first"] = e["time"]

    people = []
    seen = set()
    for u in users:
        uid = str(u.get("_id"))
        roles = [r for r in (u.get("roles") or []) if r in ROLE_LABELS]
        if uid not in per and (u.get("is_active") is False or not roles):
            continue
        seen.add(uid)
        people.append(_person(uid, u.get("name") or u.get("username") or u.get("email") or "?",
                              ", ".join(ROLE_LABELS[r] for r in roles) or "No access yet", per.get(uid)))
    for uid, p in per.items():  # someone in the log who is no longer a user
        if uid not in seen:
            people.append(_person(uid, p["name"], "", p))
    people.sort(key=lambda p: (-p["count"], p["name"].lower()))

    return {
        "entries": entries,
        "categories": [{"id": k, "label": v, "count": counts.get(k, 0)} for k, v in CATEGORIES.items()],
        "people": people,
        "summary": {
            "changes": len(work),
            "people_working": len({e["user_id"] for e in work if e["user_id"]}),
            "customers_touched": len({e["customer_id"] for e in work if e["customer_id"]}),
            "new_customers": sum(1 for e in entries if e["action"] == "customer_created"),
            "steps_done": steps_done,
            "steps_undone": steps_undone,
            "payments_amount": pay_added,
            "payments_count": pay_count,
            "payments_removed": pay_removed,
            "new_accounts": sum(1 for e in entries if e["action"] == "account_created"),
        },
    }


# Short words for a person's summary line, in this order.
_SUMMARY = [
    ("customer_created", "new customer", "new customers"),
    ("customer_updated", "edit", "edits"),
    ("steps_changed", "step update", "step updates"),
    ("serials_saved", "serial", "serials"),
    ("worker_assigned", "assignment", "assignments"),
    ("payment_saved", "payment save", "payment saves"),
    ("receipt_sent", "receipt sent", "receipts sent"),
    ("receipt_printed", "receipt printed", "receipts printed"),
    ("invoice_saved", "invoice", "invoices"),
    ("worker_payment_added", "worker payment", "worker payments"),
    ("documents_generated", "document set", "document sets"),
    ("file_uploaded", "upload", "uploads"),
    ("signing_link_sent", "signing link", "signing links"),
    ("quotation_created", "quotation", "quotations"),
]


def _person(uid: str, name: str, role: str, p: dict | None) -> dict:
    if not p or not p["count"]:
        summary = "Signed in, no changes" if p and p["signed_in"] else "No entries today"
        return {"user_id": uid, "name": name, "role": role, "count": 0, "summary": summary,
                "first": None, "last": None}
    bits = []
    shown = 0
    for action, one, many in _SUMMARY:
        n = p["cats"].get(action, 0)
        if n:
            bits.append(f"{n} {one if n == 1 else many}")
            shown += n
    if p["count"] - shown:
        bits.append(f"{p['count'] - shown} other")
    return {"user_id": uid, "name": name, "role": role, "count": p["count"], "summary": " · ".join(bits),
            "first": p["first"], "last": p["last"]}
