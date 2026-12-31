"""Today page: what each team can do now (`today:view`, admin only for now).

Every active customer (not on hold, subsidy not received yet) is placed on the
list of each job that can be done for them today, worked out from the
installation checklist and (for panels) the money received. No stock is kept:

  structure      nothing started yet                        — structure team
  grouting       structure done, grouting pending           — grouting person
  painting       structure done, colour pending             — colour person
  wiring         Wiring & inverter: structure done, the wiring group or the
                 inverter pending — one row and ONE assignment for both (the
                 worker's site link shows both; each send ticks its own steps)
                                                            — wiring & fitting team
  panels         structure done, panels pending; ready once their own share is
                 paid (wiring / inverter not needed first, only a warning).
                 The panels worker's link also shows wiring & inverter.
                                                            — wiring & fitting team
  office         panels done, documents ready / DCR / RTS pending — documents
                 assigned to whoever does Documents ready; DCR and RTS
                 together to whoever does DCR & RTS (Dropdown Lists → Workers).
                 One button per pending step; the row stays until all three are done.
  net_meter      all three office steps done, net meter pending — any worker (assigned)
  subsidy        net meter installed, subsidy not received  — follow up with dealer / customer
  stuck          work started, no step done in STUCK_DAYS days (before the net meter)

Every list also has a Done table on the page: each customer carries `done`
(what's finished, with its date and "Done by"; `done_record`). Customers whose
subsidy came in within DONE_DAYS stay in `customers` with no rows (`off`), so
the Subsidy list's Done table has them. Customers not on the page at all (on
hold, imported as installed, subsidy received earlier) are found by the search
box through GET /api/today/lookup, each with the reason (`off_reason`).

Grouting, colour, wiring and the inverter never block panels (only a warning).
Panels are "not ready" until the customer's own share (SYSTEM_COST − subsidy)
is fully received (still markable).

What to order lives on the Inventory & Orders tab (GET /api/inventory/orders).
Payment amounts are only sent to users with `payments:manage`; the installation
team sees "waiting for office to clear payment" instead.

The answer is compact: one small record per customer plus row ids per job; no
customer documents, so it stays small however many customers there are.
"""
from datetime import date, datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from ..services import activity
from ..core.database import get_db
from ..core.localtime import local_today
from ..core.permissions import P, has_perm, parse_object_id, require
from ..models.installation import (
    SUBSIDY_STEP,
    merge_steps,
    payment_info,
    customer_subsidy,
    workers_for,
)
from ..models.customer import registered_date
from ..models.work_rules import OFFICE_KEYS, WIRING_KEYS, Work, label as step_label
from ..models.inventory import line_label
from ..services.formatting import fmt_inr
from ..services.fuzzy_search import page_exact_first, search_plan
from ..services import site_capture as sc
from .site import live_links
from ..services.workers import worker_roster
from .inventory import _demand_lines

router = APIRouter(prefix="/today", tags=["today"])

# Work started but nothing ticked for this many days → Stuck.
STUCK_DAYS = 10
# Goal: structure to net meter within this many days ("Day 12 of 30").
TARGET_DAYS = 30
# A row's wait turns red after this many days.
LATE_DAYS = {
    "structure": 7, "grouting": 7, "painting": 7, "wiring": 7, "panels": 7,
    "office": 7, "net_meter": 14, "subsidy": 60,
}
# "wiring" = the Wiring & inverter list (one job for both).
JOBS = ("structure", "grouting", "painting", "wiring", "panels", "office", "net_meter", "subsidy", "stuck")

# "Left:" line on each row: the work still to do, in checklist order (the
# wiring group counts as one).
LEFT_STEPS = (
    ("structure", ("structure",)), ("painting", ("painting",)), ("grouting", ("cement_grouting",)),
    ("wiring", WIRING_KEYS), ("inverter", ("inverter",)), ("panels", ("panels",)),
    ("documents", ("document_upload",)), ("dcr", ("dcr_ready",)), ("rts", ("rts_upload",)),
    ("net_meter", ("net_meter",)),
)
LEFT_LABEL = {
    "structure": "Structure", "painting": "Colour", "grouting": "Grouting", "wiring": "Wiring",
    "inverter": "Inverter", "panels": "Panels", "dcr": "DCR", "rts": "RTS",
    "documents": "Documents", "net_meter": "Net meter",
}


# Jobs with "Done by" workers: each row can be assigned to a
# worker (site jobs are also split into Payment received / No payment on the page).
# job → the checklist step whose worker list applies.
JOB_WORKER_STEP = {
    "structure": "structure", "grouting": "cement_grouting", "painting": "painting",
    # Wiring & inverter is one job: one worker for the wiring group and the inverter.
    "wiring": WIRING_KEYS[0], "panels": "panels",
    # Office papers has two assignments: Documents Ready ("office") and DCR
    # Ready + RTS Upload together ("dcr_rts"), each offering the workers set
    # to do that task in Dropdown Lists → Workers.
    "office": "document_upload", "dcr_rts": "dcr_ready",
    "net_meter": "net_meter",
}


# Checklist step → the Today job it is assigned under: Installations → Manage
# shows an "Assign to…" box on these steps (the wiring group's parts and the
# inverter all map to "wiring"; DCR Ready and RTS Upload share "dcr_rts").
STEP_JOB = {
    **{step: job for job, step in JOB_WORKER_STEP.items()},
    **{k: "wiring" for k in WIRING_KEYS},
    "inverter": "wiring",
    "rts_upload": "dcr_rts",
}


def job_workers(workers=None) -> dict:
    """job → the workers it can be assigned to (A–Z), from `workers` (a Roster,
    services/workers): every site job and the net meter offer the site
    workers; office = whoever does Documents ready, dcr_rts = whoever does DCR
    & RTS. A job nobody is set to do is left out (no assigning, no worker
    needed to mark it done)."""
    out = {}
    for job, step in JOB_WORKER_STEP.items():
        names = workers_for(step, workers)
        if names is not None:
            out[job] = names
    return out


def work_left(work: Work) -> list:
    """Labels of the work still to do before the subsidy (empty once the net
    meter is in). Work proven by a later tick counts as done (work_rules)."""
    return [LEFT_LABEL[k] for k, keys in LEFT_STEPS if not work.all_reached(keys)]


# The page's Done tables: name → the checklist steps it stands for (the wiring
# group counts as one). The page joins documents + DCR + RTS for Office papers.
DONE_STEPS = (
    ("structure", ("structure",)), ("grouting", ("cement_grouting",)), ("painting", ("painting",)),
    ("wiring", WIRING_KEYS), ("inverter", ("inverter",)), ("panels", ("panels",)),
    ("documents", ("document_upload",)), ("dcr", ("dcr_ready",)), ("rts", ("rts_upload",)),
    ("net_meter", ("net_meter",)), ("subsidy", (SUBSIDY_STEP,)),
)
# Done tables show the last DONE_DAYS days; a search shows every one.
DONE_DAYS = 30


def done_record(by_key: dict, done: dict) -> dict:
    """What's finished: name → [date] or [date, done by] (date None when the
    step was ticked without one). Compact: it goes out for every customer."""
    out = {}
    for name, keys in DONE_STEPS:
        if not all(k in done for k in keys):
            continue
        day = _latest(*(done[k] for k in keys))
        by = next((by_key[k].get("performed_by") for k in keys if by_key[k].get("performed_by")), None)
        out[name] = [day, by] if by else [day]
    return out

# Who can show up at all: not on hold, and not a customer the portal import
# added as already installed (its steps were ticked by the import, so the
# office only chases its subsidy on the portal, not here) — whether New
# (registered from 1 April 2026) or Old. Subsidy-received customers are
# dropped in Python (mongomock can't do $not + $elemMatch).
IMPORTED_BY = "Portal import"   # scripts/import_portal.IMPORTED_BY
IMPORTED_INSTALLED = {
    "import_batch": {"$exists": True},
    "installation_steps": {"$elemMatch": {"key": "net_meter", "performed_by": IMPORTED_BY}},
}
TODAY_QUERY = {"on_hold": None, "$nor": [IMPORTED_INSTALLED]}
# Everyone the job lists leave out: what the search box asks /today/lookup for.
OFF_TODAY_QUERY = {"$or": [
    {"on_hold": {"$ne": None}},
    IMPORTED_INSTALLED,
    {"installation_steps": {"$elemMatch": {"key": SUBSIDY_STEP, "status": "done"}}},
]}
LOOKUP_LIMIT = 20
TODAY_FIELDS = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "CONSUMER_NO": 1, "DEALER_NAME": 1,
    "SUBSIDY_APP_NO": 1, "CONSUMER_APP_NO": 1,   # the page's search box (with name/phone/consumer no)
    "INSTALLATION_CITY": 1, "INSTALLATION_DISTRICT": 1, "SOLAR_CAPACITY": 1,
    "PANEL_COMPANY": 1, "PANEL_WATT": 1, "NO_OF_PANEL": 1,
    "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1,
    "SYSTEM_COST": 1, "received_payments.amount": 1,
    "installation_steps": 1, "SUBSIDY_APP_DATE": 1, "CONSUMER_APP_DATE": 1, "created_at": 1,
    "REGISTERED_DATE": 1,
    "portal.subsidy_amount": 1, "INSTALLATION_TYPE": 1,
    "CONSUMER_ADDRESS": 1, "PIN_CODE": 1, "today_assign": 1,
    "portal_found": 1,   # the In portal / Portal missing badge and filter
    # Site links (one per worker) and what each part's link sent: the rows'
    # "Link sent · opened" / "Photos sent" status.
    "site.links": 1,
    **{f"site.{part}.{k}": 1 for part in sc.PARTS for k in ("sent_at", "worker")},
}


def _num(v) -> str:
    """3.0 → "3", 3.3 → "3.3"."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return ""
    return str(int(f)) if f == int(f) else f"{f:g}"


def _days(since: Optional[str], today: date) -> Optional[int]:
    if not since:
        return None
    try:
        return (today - date.fromisoformat(since[:10])).days
    except ValueError:
        return None


def _latest(*dates) -> Optional[str]:
    known = [d for d in dates if d]
    return max(known) if known else None


def _imported_installed(c: dict, by_key: dict) -> bool:
    return bool(c.get("import_batch")) and (by_key.get("net_meter") or {}).get("performed_by") == IMPORTED_BY


def off_reason(c: dict, by_key: dict, done: dict) -> Optional[dict]:
    """Why a customer isn't on any job list (None = they are, or should be)."""
    hold = c.get("on_hold")
    if hold:
        hold = hold if isinstance(hold, dict) else {}
        return {"kind": "on_hold", "since": str(hold.get("since") or "")[:10] or None,
                "by": hold.get("by_name") or None, "reason": hold.get("reason") or None}
    if _imported_installed(c, by_key):
        return {"kind": "imported"}
    if SUBSIDY_STEP in done:
        return {"kind": "finished", "date": done[SUBSIDY_STEP] or None}
    return None


def _checklist(c: dict):
    """(steps, step by key, done: key → completed date or "")."""
    steps = merge_steps(c.get("installation_steps"))
    by_key = {s["key"]: s for s in steps}
    done = Work(steps).done
    return steps, by_key, done


def person(c: dict, by_key: dict, done: dict, show_money: bool) -> dict:
    """The page's small record for one customer (shared by the board and the lookup)."""
    eq = _equipment(c)
    received = payment_info(c)["received_payment"]
    # Portal date, else application date, else the day added (same as every page).
    registered = c.get("REGISTERED_DATE") or registered_date(c)
    assigned = {job: a.get("name") for job, a in (c.get("today_assign") or {}).items()
                if job in JOB_WORKER_STEP and isinstance(a, dict) and a.get("name")}
    p = {
        "name": c.get("CONSUMER_NAME") or "",
        "phone": c.get("CONSUMER_PHONE") or None,
        "type": c.get("INSTALLATION_TYPE") or None,   # the Commercial badge
        "consumer_no": c.get("CONSUMER_NO") or None,
        "subsidy_app_no": c.get("SUBSIDY_APP_NO") or None,   # searched in the browser
        "app_no": c.get("CONSUMER_APP_NO") or None,
        "dealer": c.get("DEALER_NAME") or None,
        "city": c.get("INSTALLATION_CITY") or None,
        "district": c.get("INSTALLATION_DISTRICT") or None,
        "kw": c.get("SOLAR_CAPACITY"),
        "day": None,   # days since structure, until the net meter is in
        "panels": (f"{c.get('NO_OF_PANEL')} × {line_label(*eq['panel'][:3])}" if eq["panel"] else None),
        "inverter": (line_label(*eq["inverter"][:3]) if eq["inverter"] else None),
        "left": work_left(Work(by_key.values())),
        "done": done_record(by_key, done),   # the Done tables
        "address": c.get("CONSUMER_ADDRESS") or None,
        "pin": c.get("PIN_CODE") or None,
        "registered": registered,   # newest first in both tables
        "portal_date": c.get("SUBSIDY_APP_DATE") or None,   # days since it on every row; sort
        "paid": received > 0,       # Payment received vs No payment table
        "assigned": assigned,       # job → worker name
        "portal_found": bool(c.get("portal_found")),   # In portal / Portal missing (utils/portal.js)
    }
    site = c.get("site") or {}
    # worker → their open site link (made only when the admin tapped Send).
    links = {x["worker"]: {k: x[k] for k in ("url", "sent_at", "opened_at", "expires_at")}
             for x in live_links(c) if x["scoped"]}
    if links:
        p["links"] = links
    sent = {part: [site[part].get("sent_at"), site[part].get("worker")]
            for part in sc.PARTS if isinstance(site.get(part), dict) and site[part].get("sent_at")}
    if sent:
        p["site_sent"] = sent   # part → [when, by whom]
    if show_money:
        p["received"] = received
        # Balance as on the payment receipts: SYSTEM_COST − received (None without a cost).
        cost_set = c.get("SYSTEM_COST") or 0
        p["balance"] = max(cost_set - received, 0) if cost_set > 0 else None
    return p


def _equipment(c: dict) -> dict:
    """The customer's panel and inverter lines (or None)."""
    lines = {cat: (cat, co, sp, qty) for cat, co, sp, qty, _ in _demand_lines(c, {"panel": False, "inverter": False})}
    return {"panel": lines.get("panel"), "inverter": lines.get("inverter")}


def build_today(customers: list, today: date, show_money: bool, workers=None) -> dict:
    """The whole Today answer from customer documents. Pure, so tests call it directly."""
    people = {}
    rows = {job: [] for job in JOBS}
    inverter_rows, panel_rows = [], []

    for c in customers:
        steps, by_key, done = _checklist(c)
        cid = str(c["_id"])
        if SUBSIDY_STEP in done:
            # Finished: no job list, but the Subsidy list's Done table shows the
            # last DONE_DAYS days (older ones are found through /lookup).
            ago = _days(done[SUBSIDY_STEP], today)
            if ago is not None and ago <= DONE_DAYS:
                people[cid] = {**person(c, by_key, done, show_money), "off": off_reason(c, by_key, done)}
            continue
        eq = _equipment(c)
        received = payment_info(c)["received_payment"]
        registered = c.get("REGISTERED_DATE") or registered_date(c)
        people[cid] = person(c, by_key, done, show_money)

        def row(job, since, **extra):
            wait = _days(since, today)
            r = {"id": cid, "job": job, "since": since or None, "wait": wait,
                 "late": wait is not None and wait > LATE_DAYS.get(job, STUCK_DAYS),
                 "ready": True, "actions": [], "notes": [], **extra}
            rows[job].append(r)
            return r

        def note(r, tone, text):
            r["notes"].append({"tone": tone, "text": text})

        # What's next comes from work_rules (the same answer every page gets):
        # a job is open while its step isn't "reached" — ticked, or proven by
        # a later tick. A step that is reached but not ticked is shown on the
        # row ("Not ticked in Manage: …") instead of reopening the job.
        work = Work(steps)
        if not work.reached("structure"):
            row("structure", registered, actions=["structure"])
            continue

        structure_on = work.date("structure")
        day = _days(structure_on, today) if not work.reached("net_meter") else None
        people[cid]["day"] = day
        unticked = [step_label(k) for k in work.not_ticked()]
        if unticked:
            people[cid]["not_ticked"] = unticked

        # Money: their own share (cost − subsidy) must be in before panels.
        cost = c.get("SYSTEM_COST") or 0
        subsidy = customer_subsidy(c)
        due = max(cost - subsidy - received, 0) if cost > 0 else 0

        if not work.is_done("cement_grouting"):
            row("grouting", structure_on, actions=["cement_grouting"])
        if not work.is_done("painting"):
            row("painting", structure_on, actions=["painting"])

        # Wiring & inverter: one row (one assignment) while either is open.
        wiring_left = work.wiring_left()
        inverter_left = not work.reached("inverter")
        if wiring_left or inverter_left:
            r = row("wiring", structure_on, actions=["group:wiring"] if wiring_left else [],
                    wiring_left=wiring_left)
            if wiring_left and len(wiring_left) < len(WIRING_KEYS):
                note(r, "warn", f"Wiring {len(WIRING_KEYS) - len(wiring_left)} of {len(WIRING_KEYS)} done — left: "
                                + ", ".join(step_label(k) for k in wiring_left))
            if not wiring_left:
                note(r, "ok", "Wiring done — inverter left")
            elif not inverter_left:
                note(r, "ok", "Inverter done — wiring left")
            if inverter_left:
                r["_eq"] = eq
                inverter_rows.append(r)
        if not work.reached("panels"):
            # Panels can go up once the structure is: only payment blocks them.
            # Missing wiring / inverter is just a reminder.
            r = row("panels", structure_on, since_what="since structure")
            r["_eq"], r["_due"], r["_cost"] = eq, due, cost
            r["_own"], r["_received"] = cost - subsidy, received
            if wiring_left:
                note(r, "warn", "Wiring not done yet")
            if not work.reached("inverter"):
                note(r, "warn", "Inverter not installed yet")
            if not work.is_done("cement_grouting"):
                note(r, "warn", "Grouting not done yet")
            if not work.is_done("painting"):
                note(r, "warn", "Colour not done yet")
            panel_rows.append(r)

        if work.reached("panels"):
            office_left = [k for k in OFFICE_KEYS if not work.reached(k)]
            if office_left:
                # Every pending office step gets its own button; the row stays
                # until all three are done.
                row("office", _latest(work.date("panels"), *(done[k] for k in OFFICE_KEYS if k in done)),
                    actions=office_left, office={k: work.reached(k) for k in OFFICE_KEYS})
        if work.all_reached(OFFICE_KEYS) and not work.reached("net_meter"):
            row("net_meter", _latest(*(work.date(k) for k in OFFICE_KEYS)), actions=["net_meter"])
        if work.is_done("net_meter"):
            r = row("subsidy", done["net_meter"] or None, actions=[SUBSIDY_STEP])
            if show_money:
                note(r, "warn", f"₹{fmt_inr(subsidy)} subsidy expected")
        if not work.reached("net_meter"):
            last_key = work.last_done()
            idle = _days(done[last_key], today) if last_key else None
            if idle is not None and idle > STUCK_DAYS:
                row("stuck", done[last_key], last_step=by_key[last_key]["label"])

    # Longest waiting first (unknown dates last), then by name.
    def order(r):
        return (r["wait"] is None, -(r["wait"] or 0), people[r["id"]]["name"].lower())
    for job in JOBS:
        rows[job].sort(key=order)

    for r in inverter_rows:
        if not r.pop("_eq")["inverter"]:
            r["notes"].append({"tone": "warn", "text": "Inverter make not set"})
        r["actions"].append("inverter")
    # Panels: ready once their own share is paid (never locked).
    for r in panel_rows:
        eq, due = r.pop("_eq"), r.pop("_due")
        cost, own, received = r.pop("_cost"), r.pop("_own"), r.pop("_received")
        if due:
            r["ready"] = False
            r["notes"].insert(0, {"tone": "bad", "text": (
                f"Collect ₹{fmt_inr(due)} first (their share ₹{fmt_inr(own)}, received ₹{fmt_inr(received)})"
                if show_money else "Waiting for office to clear payment")})
        elif not cost and show_money:
            r["notes"].insert(0, {"tone": "warn", "text": "No system cost entered"})
        elif not eq["panel"]:
            r["notes"].insert(0, {"tone": "warn", "text": "Panel make not set"})
        elif cost:
            r["notes"].insert(0, {"tone": "ok", "text": "Paid"})
        r["actions"].append("panels")

    # Ready ones first, then the longest waiting.
    for job in JOBS:
        rows[job].sort(key=lambda r: (not r["ready"], order(r)))

    data = {
        "today": today.isoformat(),
        "stuck_days": STUCK_DAYS,
        "target_days": TARGET_DAYS,
        "late_days": LATE_DAYS,
        "wiring_keys": list(WIRING_KEYS),
        "workers": job_workers(workers),
        "customers": people,
        "jobs": rows,
    }
    return data


def assign_info(c: dict, workers=None, phones=None) -> dict:
    """Manage's "Assign to…" boxes for one customer (read with TODAY_FIELDS):
    the same `today_assign`, workers and site-link status the Today page shows.
    `person` is the Today page's record (assigned, links, site_sent, and the
    lines of the worker's WhatsApp message)."""
    _, by_key, done = _checklist(c)
    return {
        "step_job": STEP_JOB,
        "workers": job_workers(workers),
        "person": person(c, by_key, done, show_money=False),
        "phones": dict(phones or {}),
    }


async def worker_phones(db) -> dict:
    return {doc["value"]: doc.get("phone")
            async for doc in db.catalog_items.find({"type": "worker"}, {"value": 1, "phone": 1})}


async def _board(db, user) -> dict:
    """The whole Today board for this user (see build_today)."""
    customers = [c async for c in db.customers.find(TODAY_QUERY, TODAY_FIELDS)]
    data = build_today(
        customers, local_today(),
        show_money=has_perm(user, P.PAYMENTS_MANAGE),
        workers=await worker_roster(db),
    )
    data["worker_phones"] = await worker_phones(db)
    return data


@router.get("")
async def today_board(user=Depends(require(P.TODAY_VIEW))):
    db = get_db()
    data = await _board(db, user)
    data["on_hold"] = await db.customers.count_documents({"on_hold": {"$ne": None}})
    return {"success": True, "data": data}


def customer_slice(data: dict, customer_id: str) -> dict:
    """One customer's part of a board: their summary record, and for each job
    list their row with its position in the full list,
    so the page can put it back exactly where a full reload would."""
    def find(rows):
        for i, r in enumerate(rows):
            if r["id"] == customer_id:
                return {"at": i, "row": r}
        return None

    out = {
        "id": customer_id,
        "customer": data["customers"].get(customer_id),
        "jobs": {job: find(rows) for job, rows in data["jobs"].items()},
    }
    return out


@router.get("/customer/{customer_id}")
async def today_customer(customer_id: str, user=Depends(require(P.TODAY_VIEW))):
    """One customer's rows after a change that touches only them (a step
    marked done or undone). Only this customer's part is sent."""
    parse_object_id(customer_id)
    data = await _board(get_db(), user)
    return {"success": True, "data": customer_slice(data, customer_id)}


@router.get("/lookup")
async def today_lookup(search: str = Query("", max_length=200), user=Depends(require(P.TODAY_VIEW))):
    """The search box's answer for customers on no job list: on hold, added by
    the portal import as already installed, or subsidy received. Same record
    as the board (with `done`) plus `off` = why they aren't on a list. Same
    search rules as Installations (fuzzy names); at most LOOKUP_LIMIT."""
    if not search.strip():
        return {"success": True, "data": {"customers": {}, "more": False}}
    db = get_db()
    plan = await search_plan(db.customers, search)
    query = {"$and": [plan.filter, OFF_TODAY_QUERY]}
    fields = {**TODAY_FIELDS, "on_hold": 1, "import_batch": 1}
    show_money = has_perm(user, P.PAYMENTS_MANAGE)
    # Exact matches first, then similar spellings, so the limit keeps the exact ones.
    found = await page_exact_first(db.customers, query, plan, [("CONSUMER_NAME", 1), ("_id", 1)],
                                   0, LOOKUP_LIMIT + 1, fields)
    people = {}
    for c in found[:LOOKUP_LIMIT]:
        _, by_key, done = _checklist(c)
        off = off_reason(c, by_key, done)
        if off:
            people[str(c["_id"])] = {**person(c, by_key, done, show_money), "off": off,
                                     **({"similar": True} if c.get("_similar") else {})}
    return {"success": True, "data": {"customers": people, "more": len(found) > LOOKUP_LIMIT}}


class AssignBody(BaseModel):
    customer_id: str
    job: str
    worker: Optional[str] = Field(default=None, max_length=80)   # None / "" = unassign


@router.put("/assign")
async def assign_worker(body: AssignBody, user=Depends(require(P.TODAY_VIEW, P.INSTALLATIONS_WRITE))):
    """Assign a customer's job to one of its workers (job_workers), or
    clear it. Kept on the customer as `today_assign.<job>`; the row shows it
    and the page WhatsApps the worker their customers."""
    if body.job not in JOB_WORKER_STEP:
        raise HTTPException(status_code=400, detail="This job has no workers to assign")
    worker = (body.worker or "").strip() or None
    db = get_db()
    if worker and worker not in job_workers(await worker_roster(db)).get(body.job, []):
        raise HTTPException(status_code=422, detail=f"{worker} isn't on the Workers list for this job")
    oid = parse_object_id(body.customer_id)
    c = await db.customers.find_one({"_id": oid}, {"_id": 1, "CONSUMER_NAME": 1, "today_assign": 1})
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    old = ((c.get("today_assign") or {}).get(body.job) or {}).get("name")
    now = datetime.now(timezone.utc).isoformat()
    field = f"today_assign.{body.job}"
    if worker:
        update = {"$set": {field: {"name": worker, "at": now, "by": str(user["_id"]),
                                   "by_name": user.get("name") or user.get("username")}}}
    else:
        update = {"$unset": {field: ""}}
    if old != worker:
        await db.customers.update_one({"_id": oid}, update)
        await activity.record("worker_assigned", user, customer=c,
                              detail={"job": body.job, "field_changes": {"worker": {"from": old, "to": worker}}})
    return {"success": True, "data": {"customer_id": body.customer_id, "job": body.job, "worker": worker},
            "message": f"Assigned to {worker}" if worker else "Unassigned"}
