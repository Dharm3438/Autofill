from pydantic import BaseModel, Field, model_validator
from datetime import date
from typing import Optional, List, Literal

from .catalog import WORKER_TASKS
from .customer import IsoDay, Serials, Text
from ..core.localtime import local_today


# Single source of truth for the physical installation steps tracked per customer.
# Editing this list (add / rename / reorder) automatically flows everywhere because
# stored customer steps are merged against it on every read/write (see merge_steps).
# `short` is the abbreviation shown inside the status circles on the
# installation list (red = pending, green = done). Keep them unique.
# `group` (optional) bundles steps that are done together by the same person:
# they keep individual done/pending checkboxes but share one completed date and
# one "done by" (see INSTALLATION_STEP_GROUPS). Grouped steps must be adjacent.
INSTALLATION_STEPS = [
    {"key": "structure", "label": "Solar Structure", "short": "S"},
    {"key": "painting", "label": "Painting / Coating", "short": "C"},
    {"key": "cement_grouting", "label": "Cement Grouting", "short": "G"},
    {"key": "wiring", "label": "Solar Wiring", "short": "W", "group": "wiring"},
    {"key": "earthing_la", "label": "Earthing + LA", "short": "EL", "group": "wiring"},
    {"key": "acdb", "label": "ACDB Installation", "short": "A", "group": "wiring"},
    {"key": "dcdb", "label": "DCDB Installation", "short": "D", "group": "wiring"},
    {"key": "generation_meter", "label": "Generation Meter Installation", "short": "M", "group": "wiring"},
    {"key": "inverter", "label": "Inverter Installation", "short": "I"},
    {"key": "panels", "label": "Solar Panel Installation", "short": "P"},
    {"key": "document_upload", "label": "Documents Ready", "short": "DU"},
    {"key": "dcr_ready", "label": "DCR Ready", "short": "DR"},
    {"key": "rts_upload", "label": "RTS Document Upload", "short": "RTS"},
    {"key": "net_meter", "label": "Net Meter Installation", "short": "N"},
    {"key": "subsidy_received", "label": "Subsidy Received", "short": "SR"},
]

STEP_KEYS = {s["key"] for s in INSTALLATION_STEPS}

# The last step. Every step before it is the work itself.
SUBSIDY_STEP = "subsidy_received"
WORK_STEP_KEYS = tuple(s["key"] for s in INSTALLATION_STEPS if s["key"] != SUBSIDY_STEP)

STEP_LABELS = {s["key"]: s["label"] for s in INSTALLATION_STEPS}

INSTALLATION_STEP_GROUPS = [
    {"key": "wiring", "label": "Wiring & Electrical"},
]
GROUP_KEYS = {g["key"] for g in INSTALLATION_STEP_GROUPS}
GROUP_LABELS = {g["key"]: g["label"] for g in INSTALLATION_STEP_GROUPS}


# Who can be picked as "Done by" comes from the Workers dropdown list (catalog
# type "worker", services/workers.worker_roster), never from code. A worker
# without office tasks is a site worker: offered, A–Z, for every site job
# (structure, colour, grouting, the Wiring & Electrical group, inverter,
# panels, net meter). A worker with office tasks (WORKER_TASKS: Documents
# ready; DCR & RTS) is offered only for those steps. An office step nobody is
# set to do, and subsidy received, have no "Done by". A customer may keep a
# name saved before (see check_performed_by).
SITE_WORK_STEPS = {"structure", "painting", "cement_grouting", "wiring", "inverter", "panels", "net_meter"}
OFFICE_STEPS = {step for task in WORKER_TASKS.values() for step in task["steps"]}
_STEP_BY_KEY = {s["key"]: s for s in INSTALLATION_STEPS}


class Roster:
    """Who may be picked: `site` (names, A–Z) and `office` (step key → names, A–Z)."""

    def __init__(self, site=(), office=None):
        self.site = list(site or [])
        self.office = {k: list(v) for k, v in (office or {}).items() if v}

    def __eq__(self, other):
        return isinstance(other, Roster) and (self.site, self.office) == (other.site, other.office)

    def __repr__(self):
        return f"Roster(site={self.site!r}, office={self.office!r})"


def roster_from(items) -> Roster:
    """The Roster from active Workers list items ({value, tasks}): duplicates
    dropped (case ignored), each list A–Z."""
    seen, site, office = set(), [], {}
    for item in items or []:
        name = (item.get("value") or "").strip()
        if not name or name.lower() in seen:
            continue
        seen.add(name.lower())
        tasks = [t for t in (item.get("tasks") or []) if t in WORKER_TASKS]
        if not tasks:
            site.append(name)
        for t in tasks:
            for step in WORKER_TASKS[t]["steps"]:
                office.setdefault(step, []).append(name)
    by_name = lambda names: sorted(names, key=str.lower)  # noqa: E731
    return Roster(by_name(site), {k: by_name(v) for k, v in office.items()})


def _as_roster(workers) -> Roster:
    """A Roster, or a plain list of names (= site workers only)."""
    return workers if isinstance(workers, Roster) else Roster(site=workers or [])


def workers_for(step_key: str, workers=None) -> Optional[List[str]]:
    """The "Done by" names for a step from `workers` (a Roster): every site
    worker for site work, the workers set to do an office step for it; None
    when the step has no "Done by" (subsidy, or an office step nobody does)."""
    roster = _as_roster(workers)
    step = _STEP_BY_KEY.get(step_key) or {}
    key = step.get("group") or step_key
    if key in SITE_WORK_STEPS:
        return list(roster.site)
    names = roster.office.get(key)
    return list(names) if names else None


def check_performed_by(step_key: str, name: Optional[str], current: Optional[str],
                       workers=None) -> None:
    """Raise ValueError unless `name` may be saved as this step's "Done by":
    blank, the name already saved (kept from before), or one of the step's
    workers."""
    if not name or name == current:
        return
    workers = workers_for(step_key, workers)
    label = GROUP_LABELS.get(_STEP_BY_KEY[step_key].get("group")) or STEP_LABELS[step_key]
    if workers is None:
        raise ValueError(f"{label} has no \"Done by\".")
    if name not in workers:
        raise ValueError(f"{name} isn't on the Workers list for {label}.")


def group_step_keys(group_key: str) -> List[str]:
    """Member step keys of a group, in canonical order."""
    return [s["key"] for s in INSTALLATION_STEPS if s.get("group") == group_key]


def default_installation_steps() -> List[dict]:
    """A fresh set of steps, all pending, in canonical order."""
    return [
        {
            "key": s["key"],
            "status": "pending",
            "completed_date": None,
            "performed_by": None,
        }
        for s in INSTALLATION_STEPS
    ]


def merge_steps(stored: Optional[list], workers=None) -> List[dict]:
    """
    Reconcile a customer's stored steps against the current INSTALLATION_STEPS:
      • keep existing data (status/date/person) keyed by step key
      • add any new keys as pending
      • drop unknown/removed keys
      • preserve canonical order
    Tolerates customers created before this feature (stored is None) and future
    edits to the step list — no migration needed.
    `workers` (a Roster, services/workers.worker_roster) fills each step's "Done by" names; only
    answers that show the checklist need it.
    """
    by_key = {s.get("key"): s for s in (stored or []) if isinstance(s, dict)}
    merged = []
    for s in INSTALLATION_STEPS:
        existing = by_key.get(s["key"]) or {}
        merged.append(
            {
                "key": s["key"],
                "label": s["label"],
                "short": s["short"],
                "group": s.get("group"),
                "group_label": GROUP_LABELS.get(s.get("group")),
                "status": existing.get("status", "pending"),
                "completed_date": existing.get("completed_date"),
                "performed_by": existing.get("performed_by"),
                # Who / what last changed it (services/work_steps.py stamps every save).
                "tick_id": existing.get("tick_id"),
                "source": existing.get("source"),
                "ticked_at": existing.get("ticked_at"),
                "ticked_by": existing.get("ticked_by"),
                "workers": workers_for(s["key"], workers),
            }
        )
    return merged


def summarize_steps(steps: List[dict]) -> dict:
    """The checklist as the API answers it: steps plus done / total counts."""
    return {
        "steps": steps,
        "done_count": sum(1 for s in steps if s.get("status") == "done"),
        "total": len(steps),
        "overall_status": compute_overall_status(steps),
    }


# Once either of these is ticked the customer leaves "In progress" for
# "RTS & subsidy": the site and office work is in, only the net meter and the
# subsidy are left (the Installations page's status strip).
RTS_STATUS_STEPS = ("rts_upload", "net_meter")


def compute_overall_status(steps: List[dict]) -> str:
    """not_started (0 done) / in_progress (some done) / rts_subsidy (RTS upload
    or net meter done, not everything) / completed (all done). The overview
    pipeline (`_overview_base_pipeline`) computes the same in MongoDB."""
    total = len(steps)
    done = {s.get("key") for s in steps if s.get("status") == "done"}
    if total == 0 or not done:
        return "not_started"
    if len(done) >= total:
        return "completed"
    if done & set(RTS_STATUS_STEPS):
        return "rts_subsidy"
    return "in_progress"


# The checklist steps whose completion dates drive INSTALLATION_DATE.
INSTALLATION_DATE_STEP_KEYS = ("inverter", "panels")


def compute_installation_date(steps: List[dict]) -> str:
    """Derive INSTALLATION_DATE from the checklist.

    It is the completed date of the Inverter Installation and Solar Panel
    Installation steps — whichever is present. If only one of the two has a
    date, that date is used; if both are present, the later of the two wins.
    Null until at least one of them is marked done with a date.

    Completed dates are ISO strings (YYYY-MM-DD), so lexical max == latest.
    """
    dates = [
        s["completed_date"]
        for s in steps
        if s.get("key") in INSTALLATION_DATE_STEP_KEYS and s.get("completed_date")
    ]
    return max(dates) if dates else None


class StepSeen(BaseModel):
    """A step as the page showed it (sent back as `base`): a save is refused
    when the stored step no longer matches (services/work_steps.py)."""
    status: Optional[Literal["pending", "done"]] = None
    completed_date: Optional[str] = Field(default=None, max_length=10)
    performed_by: Optional[str] = Field(default=None, max_length=80)
    tick_id: Optional[str] = Field(default=None, max_length=40)


class InstallationStepUpdate(BaseModel):
    status: Optional[Literal["pending", "done"]] = None
    completed_date: IsoDay = None
    performed_by: Text = None
    # The step as the Manage window showed it. Left out by pages cached from
    # before this check (then nothing is compared).
    base: Optional[StepSeen] = None


class InstallationGroupUpdate(BaseModel):
    """Save a whole step group at once: which members are done, plus the one
    completed date and "done by" shared by every done member."""
    done_keys: List[str] = Field(default_factory=list)
    completed_date: IsoDay = None
    performed_by: Text = None
    base: Optional[dict[str, StepSeen]] = None


# Work and payment dates must be real days for this business: not in the
# future (India's today) and not before it started using the app's records.
# A typo such as 2062 or 1926 would otherwise print as the installation date on
# documents, or put a receipt number in the wrong financial year.
EARLIEST_WORK_DAY = date(2020, 1, 1)


def check_work_day(value: Optional[str], current: Optional[str] = None, what: str = "The date") -> None:
    """ValueError unless `value` ("YYYY-MM-DD") is between EARLIEST_WORK_DAY and
    today. Blank, or unchanged from the saved `current`, is always fine, so a
    record saved before this rule can still be re-saved as it is."""
    if not value or value == current:
        return
    day = date.fromisoformat(value)
    if day > local_today():
        raise ValueError(f"{what} can't be in the future")
    if day < EARLIEST_WORK_DAY:
        raise ValueError(f"{what} can't be before {EARLIEST_WORK_DAY.strftime('%d-%m-%Y')}")


# Payment status values:
#   paid    — received covers the system cost
#   due     — a system cost is set and part of it is still outstanding
#   no_cost — no system cost set, so "paid" can't be judged
PAYMENT_STATUSES = ("paid", "due", "no_cost")


def payment_info(customer: dict) -> dict:
    """Total / received / remaining for one customer.

    Total is SYSTEM_COST (whole rupees, set on the customer form). Received is
    the sum of the dated received-payment entries. Nothing here is stored: the
    installations overview computes the same values inside MongoDB with
    PAYMENT_EXPRESSIONS below, so the two must stay in step (see tests).
    """
    total = customer.get("SYSTEM_COST") or 0
    entries = customer.get("received_payments") or []
    received = sum(e.get("amount") or 0 for e in entries)
    if total <= 0:
        status = "no_cost"
    else:
        status = "paid" if received >= total else "due"
    return {
        "total_payment": total,
        "received_payment": received,
        "remaining_payment": max(total - received, 0),
        # Share of the cost received, 0–100 (overpayment capped at 100).
        "paid_percent": min(received / total * 100, 100.0) if total > 0 else 0.0,
        "received_payments": entries,
        "payment_status": status,
    }


# The same calculations as MongoDB aggregation expressions, applied in two
# $addFields stages (the second uses the first's results).
_TOTAL = {"$ifNull": ["$SYSTEM_COST", 0]}
PAYMENT_EXPRESSIONS = (
    {
        # Sum of every entry's amount (missing list or amounts count as 0).
        "_received": {"$sum": "$received_payments.amount"},
    },
    {
        "paid_percent": {"$cond": [
            {"$gt": [_TOTAL, 0]},
            {"$min": [100, {"$multiply": [{"$divide": ["$_received", _TOTAL]}, 100]}]},
            0,
        ]},
        "payment_status": {"$switch": {
            "branches": [
                {"case": {"$lte": [_TOTAL, 0]}, "then": "no_cost"},
                {"case": {"$gte": ["$_received", _TOTAL]}, "then": "paid"},
            ],
            "default": "due",
        }},
    },
)


def subsidy_for_kw(kw) -> int:
    """PM Surya Ghar central subsidy (whole rupees) for a system of `kw` kW:
    ₹30,000 per kW up to 2 kW, ₹18,000 per kW for the part between 2 and 3 kW,
    capped at ₹78,000 (3 kW and above). 1 kW → 30,000, 2 kW → 60,000,
    2.5 kW → 69,000, 3 kW+ → 78,000. No capacity → 0."""
    try:
        kw = float(kw or 0)
    except (TypeError, ValueError):
        return 0
    if kw <= 0:
        return 0
    amount = 30_000 * min(kw, 2) + 18_000 * max(min(kw, 3) - 2, 0)
    return int(round(amount))


# Where a customer's subsidy figure comes from (customer_subsidy_info):
#   portal     — the portal's own amount (portal.subsidy_amount, MIS import)
#   kw         — worked out from SOLAR_CAPACITY (subsidy_for_kw)
#   commercial — a Commercial installation: no PM Surya Ghar subsidy, ₹0
SUBSIDY_SOURCES = ("portal", "kw", "commercial")


def customer_subsidy_info(customer: dict) -> tuple:
    """(amount, source) of the subsidy a customer gets: the portal's own amount
    when there is one (it wins even for a Commercial customer: it is what the
    portal will pay); else ₹0 for a Commercial installation; else
    subsidy_for_kw(SOLAR_CAPACITY). Callers must read INSTALLATION_TYPE and
    portal.subsidy_amount along with SOLAR_CAPACITY."""
    amount = (customer.get("portal") or {}).get("subsidy_amount")
    if isinstance(amount, (int, float)) and not isinstance(amount, bool) and amount > 0:
        return int(amount), "portal"
    if customer.get("INSTALLATION_TYPE") == "Commercial":
        return 0, "commercial"
    return subsidy_for_kw(customer.get("SOLAR_CAPACITY")), "kw"


def customer_subsidy(customer: dict) -> int:
    """The subsidy a customer gets (see customer_subsidy_info)."""
    return customer_subsidy_info(customer)[0]


# Request payments stages, in the order the money is asked for.
#   before_panels — structure done, panels not installed: ask for their own share
#                   now, so their panels can be ordered.
#   installed     — panels installed, subsidy not received: own share still due.
#   balance       — subsidy received, or panels installed with the own share paid
#                   and only the subsidy part left (subsidy_pending): everything still due.
PAYMENT_STAGES = ("before_panels", "installed", "balance")
STRUCTURE_STEP = "structure"
# Wiring done also counts, in case the structure step was never ticked.
WIRING_STEP = "wiring"
PANELS_STEP = "panels"


def payment_due(customer: dict, steps: List[dict]) -> Optional[dict]:
    """Money to ask a customer for now, or None.

      • Subsidy Received done → "balance": SYSTEM_COST − received.
      • else panels installed → "installed": own share − received; once the own
        share is paid, "balance" with subsidy_pending (SYSTEM_COST − received:
        the subsidy part is still owed even though nobody ticked Subsidy Received).
      • else Solar Structure done → "before_panels": own share − received.
    Own share = SYSTEM_COST − subsidy (customer_subsidy: the portal's amount, else from SOLAR_CAPACITY).
    Customers without a system cost (e.g. imported old ones) are left out."""
    total = customer.get("SYSTEM_COST") or 0
    if total <= 0:
        return None
    from .work_rules import Work   # work_rules imports this module
    work = Work(steps)
    received = payment_info(customer)["received_payment"]
    subsidy = customer_subsidy(customer)
    own_share = max(total - subsidy, 0)
    # "Reached" (work_rules): a later tick proves the earlier work, e.g. the
    # wiring ticked without the structure still means the structure is up.
    if work.is_done(SUBSIDY_STEP):
        stage, target, step = "balance", total, SUBSIDY_STEP
    elif work.reached(PANELS_STEP):
        stage, target, step = "installed", own_share, PANELS_STEP
    elif work.reached(STRUCTURE_STEP):
        stage, target, step = "before_panels", own_share, STRUCTURE_STEP
    else:
        return None
    subsidy_pending = False
    if stage == "installed" and received >= own_share:
        stage, target, subsidy_pending = "balance", total, True
    due = target - received
    if due <= 0:
        return None
    return {
        "stage": stage, "due": due, "received": received, "total": total,
        "subsidy": subsidy, "target": target, "since": work.date(step),
        "subsidy_pending": subsidy_pending,
    }


PAYMENT_MODES = ("cash", "online", "cheque")


class ReceivedPayment(BaseModel):
    # Whole rupees. Only a payment brought in from Tally may be negative (a refund
    # or cheque bounce); the save endpoint refuses any other (receipts.negative_payment).
    amount: int = Field(ge=-100_000_000, le=100_000_000)
    date: IsoDay = None
    # How it was paid. Optional: entries saved before modes existed have none.
    mode: Optional[Literal["cash", "online", "cheque"]] = None
    # Cheque payments only (required then; cleared for any other mode).
    cheque_no: Text = None
    cheque_bank: Text = None
    # Set by the server (services/receipts.py), never trusted from the client:
    # the receipt number is kept only if this customer's stored entry already
    # had it, and the sent / printed times are always copied from the stored entry.
    receipt_no: Text = None
    receipt_sent_at: Text = None
    receipt_printed_at: Text = None
    # A payment brought in from Tally: the voucher's GUID, sent back by the form.
    # Kept only if this customer's stored entry has it; `source` / `tally` are
    # then copied from that entry (services/receipts.attach_tally).
    tally_ref: Text = None

    @model_validator(mode="after")
    def _cheque_details(self):
        if self.mode == "cheque":
            missing = [label for label, v in (("cheque number", self.cheque_no), ("bank name", self.cheque_bank)) if not v]
            if missing:
                raise ValueError(f"A cheque payment needs the {' and '.join(missing)}")
        else:
            self.cheque_no = None
            self.cheque_bank = None
        return self


class PaymentUpdate(BaseModel):
    received_payments: List[ReceivedPayment] = Field(default_factory=list)
    # A save that drops saved payments must say so (the form sets it after its
    # confirmation popup). Without it the server answers 409, so a stale tab or
    # an old cached page can't wipe payments by accident.
    confirm_removals: bool = False
    # The saved entries the form was showing (its last answer from the server).
    # If the stored list no longer matches, someone else saved payments
    # meanwhile and the save is refused (409) instead of overwriting theirs.
    # Left out by pages cached from before this check.
    base_payments: Optional[List[dict]] = Field(default=None, max_length=500)


class ReceiptSent(BaseModel):
    receipt_no: str = Field(min_length=1, max_length=40)


class SerialsUpdate(BaseModel):
    """Inverter serial number(s) entered on the installation page.

    Recorded purely as equipment data — it does not drive the installation
    date, which is derived from the checklist's Inverter / Solar Panel
    Installation steps (see compute_installation_date).
    """
    INVERTER_SR_NO: Serials = None


# ── On hold ───────────────────────────────────────────────────────────────────
# An admin can put a customer "on hold" (not replying, not following up…) to
# take them out of the New / Old installation lists. Stored as a separate
# `on_hold` sub-document ({since, by, by_name, reason}; absent = not on hold),
# NOT as a customer_category value, so taking a customer off hold (removing the
# field) puts them straight back in their own New / Old list.
INSTALLATION_CATEGORIES = ("new", "old", "on_hold")


def hold_query(category: str) -> dict:
    """The on-hold part of the Installations category filter ("" = everyone):
    New / Old leave on-hold customers out; "on_hold" shows only them."""
    if category == "on_hold":
        return {"on_hold": {"$ne": None}}
    if category in ("new", "old"):
        return {"on_hold": None}   # matches a missing field or null
    return {}


class HoldUpdate(BaseModel):
    on_hold: bool
    reason: Optional[str] = Field(default=None, max_length=200)

    @model_validator(mode="after")
    def _clean_reason(self):
        self.reason = (self.reason or "").strip() or None
        return self


def compute_serials_update(body: "SerialsUpdate") -> dict:
    """Build the $set fields for a serials update (comma-separated, cleaned)."""
    return {"INVERTER_SR_NO": body.INVERTER_SR_NO}
