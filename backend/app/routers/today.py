"""Today page: what each team can do now (`today:view`, admin only for now).

Every active customer (not on hold, subsidy not received yet) is placed on the
list of each job that can be done for them today, worked out from the
installation checklist, the stock on hand and (for panels) the money received:

  structure      nothing started yet                        — structure team
  grouting       structure done, grouting pending           — grouting person
  painting       structure done, colour pending             — colour person
  wiring         structure done, wiring group pending       — wiring & fitting team
  inverter       structure done, inverter pending; ready when one is in stock
                 (otherwise shown as blocked)               — wiring & fitting team
  panels         structure done, panels pending; ready once their own share is
                 paid and the stock covers them (wiring / inverter not
                 needed first, only a warning)                — wiring & fitting team
  office         panels done, DCR / RTS / documents pending — office
  net_meter      documents uploaded, net meter pending      — wiring team or anyone
  subsidy        net meter installed, subsidy not received  — follow up with dealer / customer
  stuck          work started, no step done in STUCK_DAYS days (before the net meter)

Grouting, colour, wiring and the inverter never block panels (only a warning).
Panels are blocked until the customer's own share (SYSTEM_COST − subsidy) is
fully received, and until the stock can cover them. An inverter needs one in
stock. Stock goes to the longest-waiting customers first.

Admins also get "order today" (panels / inverters short for customers whose
structure is up) and "collect before panels" (own share still due). Payment
amounts are only sent to users with `payments:manage`; the installation team
sees "waiting for office to clear payment" instead.

The answer is compact: one small record per customer plus row ids per job; no
customer documents, so it stays small however many customers there are.
"""
from datetime import date, datetime, timedelta, timezone
from typing import Optional

from bson import ObjectId
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from ..services import activity
from ..core.database import get_db
from ..core.localtime import BUSINESS_TZ, local_today
from ..core.permissions import P, has_perm, parse_object_id, require
from ..models.installation import (
    SUBSIDY_STEP,
    group_step_keys,
    merge_steps,
    payment_info,
    customer_subsidy,
    workers_for,
)
from ..models.inventory import line_label
from ..services.formatting import fmt_inr
from ..models.work_plan import (
    JOB_ACTIONS,
    JOB_TEAM,
    MISS_REASONS,
    PLAN_DAYS_AHEAD,
    PLAN_TEAMS,
    PlanItemCreate,
    PlanOrder,
    PlanResult,
    action_steps,
    annotate_today,
    effective_status,
    parse_day,
    review_window,
    what_label,
)
from .installations import change_steps
from .inventory import _demand_lines, stock_on_hand

router = APIRouter(prefix="/today", tags=["today"])

# Work started but nothing ticked for this many days → Stuck.
STUCK_DAYS = 10
# Goal: structure to net meter within this many days ("Day 12 of 30").
TARGET_DAYS = 30
# A row's wait turns red after this many days.
LATE_DAYS = {
    "structure": 7, "grouting": 7, "painting": 7, "wiring": 7, "inverter": 7, "panels": 7,
    "office": 7, "net_meter": 14, "subsidy": 60,
}
JOBS = ("structure", "grouting", "painting", "wiring", "inverter", "panels", "office", "net_meter", "subsidy", "stuck")

WIRING_GROUP = "wiring"
WIRING_KEYS = tuple(group_step_keys(WIRING_GROUP))
OFFICE_KEYS = ("dcr_ready", "rts_upload", "document_upload")
# "Left:" line on each row: the work still to do, in checklist order (the
# wiring group counts as one).
LEFT_STEPS = (
    ("structure", ("structure",)), ("painting", ("painting",)), ("grouting", ("cement_grouting",)),
    ("wiring", WIRING_KEYS), ("inverter", ("inverter",)), ("panels", ("panels",)),
    ("dcr", ("dcr_ready",)), ("rts", ("rts_upload",)), ("documents", ("document_upload",)),
    ("net_meter", ("net_meter",)),
)
LEFT_LABEL = {
    "structure": "Structure", "painting": "Colour", "grouting": "Grouting", "wiring": "Wiring",
    "inverter": "Inverter", "panels": "Panels", "dcr": "DCR", "rts": "RTS",
    "documents": "Documents", "net_meter": "Net meter",
}


# Jobs with "Done by" workers (STEP_WORKERS): their lists are split into
# Payment received / No payment, and each row can be assigned to a worker.
# job → the checklist step whose worker list applies.
JOB_WORKER_STEP = {
    "structure": "structure", "grouting": "cement_grouting", "painting": "painting",
    "wiring": WIRING_KEYS[0], "inverter": "inverter", "panels": "panels",
}


def job_workers() -> dict:
    """job → the workers it can be assigned to (sorted)."""
    return {job: workers_for(step) or [] for job, step in JOB_WORKER_STEP.items()}


def work_left(done) -> list:
    """Labels of the work still to do before the subsidy (empty once the net meter is in)."""
    return [LEFT_LABEL[k] for k, keys in LEFT_STEPS if not all(s in done for s in keys)]

# Who can show up at all: not on hold, and not an imported pre-app customer
# that is already "old" (same rule as Sales). Subsidy-received customers are
# dropped in Python (mongomock can't do $not + $elemMatch).
TODAY_QUERY = {
    "on_hold": None,
    "$or": [{"customer_category": {"$ne": "old"}}, {"import_batch": {"$exists": False}}],
}
TODAY_FIELDS = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "CONSUMER_NO": 1, "DEALER_NAME": 1,
    "INSTALLATION_CITY": 1, "INSTALLATION_DISTRICT": 1, "SOLAR_CAPACITY": 1,
    "PANEL_COMPANY": 1, "PANEL_WATT": 1, "NO_OF_PANEL": 1,
    "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1,
    "SYSTEM_COST": 1, "received_payments.amount": 1,
    "installation_steps": 1, "CONSUMER_APP_DATE": 1, "created_at": 1,
    "portal.subsidy_amount": 1,
    "CONSUMER_ADDRESS": 1, "PIN_CODE": 1, "today_assign": 1,
}


def _num(v) -> str:
    """3.0 → "3", 3.3 → "3.3"."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return ""
    return str(int(f)) if f == int(f) else f"{f:g}"


def _created_day(value) -> Optional[str]:
    """India day of created_at (stored as ISO text in UTC)."""
    try:
        dt = value if isinstance(value, datetime) else datetime.fromisoformat(str(value))
    except (TypeError, ValueError):
        return None
    if dt.tzinfo is None:
        return dt.date().isoformat()
    return dt.astimezone(BUSINESS_TZ).date().isoformat()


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


def _equipment(c: dict) -> dict:
    """The customer's panel and inverter stock lines (or None)."""
    lines = {cat: (cat, co, sp, qty) for cat, co, sp, qty, _ in _demand_lines(c, {"panel": False, "inverter": False})}
    return {"panel": lines.get("panel"), "inverter": lines.get("inverter")}


def build_today(customers: list, stock: dict, today: date, show_money: bool, show_order: bool) -> dict:
    """The whole Today answer from customer documents and stock on hand
    ({(category, company, spec): units}). Pure, so tests call it directly."""
    people = {}
    rows = {job: [] for job in JOBS}
    need = {}            # stock line → units needed by customers whose structure is up
    need_who = {}
    collect = []
    inverter_rows, panel_rows = [], []

    for c in customers:
        steps = merge_steps(c.get("installation_steps"))
        by_key = {s["key"]: s for s in steps}
        done = {k: (s.get("completed_date") or "") for k, s in by_key.items() if s.get("status") == "done"}
        if SUBSIDY_STEP in done:
            continue
        cid = str(c["_id"])
        eq = _equipment(c)
        kw = c.get("SOLAR_CAPACITY")
        received = payment_info(c)["received_payment"]
        registered = c.get("CONSUMER_APP_DATE") or _created_day(c.get("created_at"))
        assigned = {job: a.get("name") for job, a in (c.get("today_assign") or {}).items()
                    if job in JOB_WORKER_STEP and isinstance(a, dict) and a.get("name")}
        people[cid] = {
            "name": c.get("CONSUMER_NAME") or "",
            "phone": c.get("CONSUMER_PHONE") or None,
            "consumer_no": c.get("CONSUMER_NO") or None,
            "dealer": c.get("DEALER_NAME") or None,
            "city": c.get("INSTALLATION_CITY") or None,
            "district": c.get("INSTALLATION_DISTRICT") or None,
            "kw": kw,
            "day": None,   # days since structure, until the net meter is in
            "panels": (f"{c.get('NO_OF_PANEL')} × {line_label(*eq['panel'][:3])}" if eq["panel"] else None),
            "inverter": (line_label(*eq["inverter"][:3]) if eq["inverter"] else None),
            "left": work_left(done),
            "address": c.get("CONSUMER_ADDRESS") or None,
            "pin": c.get("PIN_CODE") or None,
            "registered": registered,   # newest first in both tables
            "paid": received > 0,       # Payment received vs No payment table
            "assigned": assigned,       # job → worker name
        }
        if show_money:
            people[cid]["received"] = received

        def row(job, since, **extra):
            wait = _days(since, today)
            r = {"id": cid, "job": job, "since": since or None, "wait": wait,
                 "late": wait is not None and wait > LATE_DAYS.get(job, STUCK_DAYS),
                 "ready": True, "actions": [], "notes": [], **extra}
            rows[job].append(r)
            return r

        def note(r, tone, text):
            r["notes"].append({"tone": tone, "text": text})

        if "structure" not in done:
            row("structure", registered, actions=["structure"])
            continue

        structure_on = done["structure"] or None
        day = _days(structure_on, today) if "net_meter" not in done else None
        people[cid]["day"] = day

        # Money: their own share (cost − subsidy) must be in before panels.
        cost = c.get("SYSTEM_COST") or 0
        subsidy = customer_subsidy(c)
        due = max(cost - subsidy - received, 0) if cost > 0 else 0

        if "panels" not in done:
            if eq["panel"]:
                need[eq["panel"][:3]] = need.get(eq["panel"][:3], 0) + eq["panel"][3]
                need_who[eq["panel"][:3]] = need_who.get(eq["panel"][:3], 0) + 1
            if due and show_money:
                collect.append({"id": cid, "due": due, "own_share": cost - subsidy,
                                "received": received,
                                "panels_next": all(k in done for k in WIRING_KEYS) and "inverter" in done})
        if "inverter" not in done and eq["inverter"]:
            need[eq["inverter"][:3]] = need.get(eq["inverter"][:3], 0) + 1
            need_who[eq["inverter"][:3]] = need_who.get(eq["inverter"][:3], 0) + 1

        if "cement_grouting" not in done:
            row("grouting", structure_on, actions=["cement_grouting"])
        if "painting" not in done:
            row("painting", structure_on, actions=["painting"])

        wiring_left = [k for k in WIRING_KEYS if k not in done]
        if wiring_left:
            # Wiring never waits for stock.
            row("wiring", structure_on, actions=["group:wiring"],
                # For Undo: the group members already done, and their shared date.
                wiring_done=[k for k in WIRING_KEYS if k in done],
                wiring_date=_latest(*(done[k] for k in WIRING_KEYS if k in done)))
        if "inverter" not in done:
            # Usually fitted on the wiring visit, but it doesn't have to be.
            r = row("inverter", structure_on)
            r["_eq"] = eq
            inverter_rows.append(r)
        if "panels" not in done:
            # Panels can go up once the structure is: only payment and stock
            # block them. Missing wiring / inverter is just a reminder.
            r = row("panels", structure_on, since_what="since structure")
            r["_eq"], r["_due"], r["_cost"] = eq, due, cost
            r["_own"], r["_received"] = cost - subsidy, received
            if wiring_left:
                note(r, "warn", "Wiring not done yet")
            if "inverter" not in done:
                note(r, "warn", "Inverter not installed yet")
            if "cement_grouting" not in done:
                note(r, "warn", "Grouting not done yet")
            if "painting" not in done:
                note(r, "warn", "Colour not done yet")
            panel_rows.append(r)

        if "panels" in done:
            office_left = [k for k in OFFICE_KEYS if k not in done]
            if office_left:
                row("office", _latest(done["panels"], *(done[k] for k in OFFICE_KEYS if k in done)),
                    actions=[office_left[0]], office={k: k in done for k in OFFICE_KEYS})
        if "document_upload" in done and "net_meter" not in done:
            row("net_meter", done["document_upload"] or None, actions=["net_meter"])
        if "net_meter" in done:
            r = row("subsidy", done["net_meter"] or None, actions=[SUBSIDY_STEP])
            if show_money:
                note(r, "warn", f"₹{fmt_inr(subsidy)} subsidy expected")
        if "net_meter" not in done:
            # Latest date; on the same day, the later step in the checklist.
            order_of = {s["key"]: i for i, s in enumerate(steps)}
            last_key = max((k for k in done if done[k]), key=lambda k: (done[k], order_of[k]), default=None)
            idle = _days(done[last_key], today) if last_key else None
            if idle is not None and idle > STUCK_DAYS:
                row("stuck", done[last_key], last_step=by_key[last_key]["label"])

    # Longest waiting first (unknown dates last), then by name.
    def order(r):
        return (r["wait"] is None, -(r["wait"] or 0), people[r["id"]]["name"].lower())
    for job in JOBS:
        rows[job].sort(key=order)

    # Stock goes to the longest-waiting customers first: inverters on the
    # inverter list, panels on the panels list (only once payment is in).
    left = dict(stock)
    for r in sorted(inverter_rows, key=order):
        line = r.pop("_eq")["inverter"]
        if line and left.get(line[:3], 0) >= 1:
            left[line[:3]] -= 1
            r["notes"].append({"tone": "ok", "text": f"{line_label(*line[:3])} in stock"})
            r["actions"].append("inverter")
        elif line:
            r["ready"] = False
            r["notes"].append({"tone": "bad", "text": f"No {line_label(*line[:3])} inverter in stock"})
        else:
            r["notes"].append({"tone": "warn", "text": "Inverter make not set"})
            r["actions"].append("inverter")
    # Panels: paid customers take the stock, longest waiting first; unpaid
    # ones are only checked against what is left (they don't hold stock).
    for r in sorted(panel_rows, key=lambda r: (bool(r["_due"]), order(r))):
        eq, due = r.pop("_eq"), r.pop("_due")
        cost, own, received = r.pop("_cost"), r.pop("_own"), r.pop("_received")
        line = eq["panel"]
        blockers = []
        if due:
            blockers.append(
                f"Collect ₹{fmt_inr(due)} first (their share ₹{fmt_inr(own)}, received ₹{fmt_inr(received)})"
                if show_money else "Waiting for office to clear payment")
        if line and left.get(line[:3], 0) < line[3]:
            blockers.append(f"Need {line[3]} × {line_label(*line[:3])}, {max(left.get(line[:3], 0), 0)} in stock")
        if blockers:
            r["ready"] = False
            for i, text in enumerate(blockers):
                r["notes"].insert(i, {"tone": "bad", "text": text})
        else:
            if line:
                left[line[:3]] -= line[3]
            if not cost and show_money:
                r["notes"].insert(0, {"tone": "warn", "text": "No system cost entered"})
            elif not line:
                r["notes"].insert(0, {"tone": "warn", "text": "Panel make not set"})
            else:
                r["notes"].insert(0, {"tone": "ok", "text": "Paid · panels in stock" if cost else "Panels in stock"})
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
        "workers": job_workers(),
        "customers": people,
        "jobs": rows,
    }
    if show_order:
        to_order = []
        for key, qty in need.items():
            have = stock.get(key, 0)
            if qty > max(have, 0):
                to_order.append({
                    "category": key[0], "label": line_label(*key), "need": qty,
                    "in_stock": have, "order": qty - max(have, 0), "customers": need_who[key],
                })
        to_order.sort(key=lambda o: (o["category"] != "panel", -o["order"], o["label"].lower()))
        data["order"] = to_order
    if show_money:
        collect.sort(key=lambda x: (not x["panels_next"], -x["due"]))
        data["collect"] = collect
    return data


async def _board(db, user) -> dict:
    """The whole Today board for this user (see build_today), with plan marks."""
    customers = [c async for c in db.customers.find(TODAY_QUERY, TODAY_FIELDS)]
    stock = await stock_on_hand(db)
    data = build_today(
        customers, stock, local_today(),
        show_money=has_perm(user, P.PAYMENTS_MANAGE),
        show_order=has_perm(user, P.INVENTORY_MANAGE),
    )

    # Phase 2: which rows are already planned, or were missed.
    today = local_today()
    since = (today - timedelta(days=30)).isoformat()
    items = [it async for it in db.plan_items.find({"date": {"$gte": since}})]
    done_by_customer = {str(c["_id"]): _done_keys(c) for c in customers}
    annotate_today(data, items, done_by_customer, today)
    data["worker_phones"] = {
        doc["value"]: doc.get("phone")
        async for doc in db.catalog_items.find({"type": "worker"}, {"value": 1, "phone": 1})
    }
    return data


@router.get("")
async def today_board(user=Depends(require(P.TODAY_VIEW))):
    db = get_db()
    data = await _board(db, user)
    data["on_hold"] = await db.customers.count_documents({"on_hold": {"$ne": None}})
    data["plan_teams"] = PLAN_TEAMS
    return {"success": True, "data": data}


# Steps whose change can move other customers' rows: the structure puts a
# customer in the stock queue, and fitting an inverter or panels uses stock
# that the next customers in the queue were waiting for. After those the page
# reloads the whole board; after anything else only that customer changes.
STOCK_STEPS = ("structure", "inverter", "panels")


def customer_slice(data: dict, customer_id: str) -> dict:
    """One customer's part of a board: their summary record, and for each job
    list (and the collect list) their row with its position in the full list,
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
    if "collect" in data:
        out["collect"] = find(data["collect"])
    return out


@router.get("/customer/{customer_id}")
async def today_customer(customer_id: str, user=Depends(require(P.TODAY_VIEW))):
    """One customer's rows after a change that touches only them (a step that
    isn't in STOCK_STEPS, or a plan added / removed / marked). The board is
    worked out in full on the server — a row's place in the stock queue
    depends on everyone — but only this customer's part is sent."""
    parse_object_id(customer_id)
    data = await _board(get_db(), user)
    return {"success": True, "data": customer_slice(data, customer_id)}


class AssignBody(BaseModel):
    customer_id: str
    job: str
    worker: Optional[str] = Field(default=None, max_length=80)   # None / "" = unassign


@router.put("/assign")
async def assign_worker(body: AssignBody, user=Depends(require(P.TODAY_VIEW, P.INSTALLATIONS_WRITE))):
    """Assign a customer's job to one of that task's workers (STEP_WORKERS), or
    clear it. Kept on the customer as `today_assign.<job>`; the row shows it
    and the page WhatsApps the worker their customers."""
    if body.job not in JOB_WORKER_STEP:
        raise HTTPException(status_code=400, detail="This job has no workers to assign")
    worker = (body.worker or "").strip() or None
    if worker and worker not in job_workers()[body.job]:
        raise HTTPException(status_code=422, detail=f"{worker} isn't on the list for this job")
    db = get_db()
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


# ── Phase 2: team day plans ──────────────────────────────────────────────────

def _done_keys(c: dict) -> set:
    return {s["key"] for s in merge_steps(c.get("installation_steps")) if s.get("status") == "done"}


_BRIEF = {"CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "DEALER_NAME": 1, "INSTALLATION_CITY": 1,
          "INSTALLATION_DISTRICT": 1, "SOLAR_CAPACITY": 1, "installation_steps": 1}


async def _customers_for(db, items: list) -> dict:
    ids = list({it["customer_id"] for it in items})
    oids = [ObjectId(i) for i in ids if ObjectId.is_valid(i)]
    return {str(c["_id"]): c async for c in db.customers.find({"_id": {"$in": oids}}, _BRIEF)}


def _item_out(it: dict, c: Optional[dict], today: date) -> dict:
    status, reason = effective_status(it, _done_keys(c) if c else set(), today)
    c = c or {}
    return {
        "id": str(it["_id"]), "date": it["date"], "team": it["team"], "job": it["job"],
        "customer_id": it["customer_id"], "actions": it.get("actions") or [],
        "what": what_label(it.get("actions") or []), "order": it.get("order", 0),
        "status": status, "reason": reason,
        # True when someone pressed Done / Couldn't do (Undo is offered).
        "recorded": (it.get("status") or "planned") != "planned",
        "result_by_name": it.get("result_by_name"),
        "planned_by_name": it.get("planned_by_name"),
        "customer": {
            "name": c.get("CONSUMER_NAME") or "(deleted customer)", "phone": c.get("CONSUMER_PHONE") or None,
            "dealer": c.get("DEALER_NAME") or None, "city": c.get("INSTALLATION_CITY") or None,
            "district": c.get("INSTALLATION_DISTRICT") or None, "kw": c.get("SOLAR_CAPACITY"),
        },
    }


def _day_or_400(value: str) -> date:
    try:
        return parse_day(value)
    except ValueError:
        raise HTTPException(status_code=400, detail="Date must be YYYY-MM-DD")


@router.get("/plan")
async def get_plan(date_: str = Query(alias="date"), _=Depends(require(P.TODAY_VIEW))):
    """One day's plan: every team's items in visit order, with their status."""
    db = get_db()
    day = _day_or_400(date_).isoformat()
    items = [it async for it in db.plan_items.find({"date": day})]
    people = await _customers_for(db, items)
    today = local_today()
    out = [_item_out(it, people.get(it["customer_id"]), today) for it in items]
    out.sort(key=lambda i: (i["team"], i["order"], i["id"]))
    return {"success": True, "data": {
        "date": day, "today": today.isoformat(), "teams": PLAN_TEAMS,
        "reasons": MISS_REASONS, "items": out,
    }}


@router.post("/plan")
async def add_plan_item(body: PlanItemCreate, user=Depends(require(P.TODAY_VIEW))):
    """Put one job on a team's list for a day (today up to PLAN_DAYS_AHEAD ahead)."""
    db = get_db()
    today = local_today()
    day = parse_day(body.date)
    if day < today or day > today + timedelta(days=PLAN_DAYS_AHEAD):
        raise HTTPException(status_code=400, detail=f"Plan today or up to {PLAN_DAYS_AHEAD} days ahead")
    if body.job not in JOB_TEAM:
        raise HTTPException(status_code=400, detail="This job can't be planned")
    if not set(body.actions) <= JOB_ACTIONS[body.job]:
        raise HTTPException(status_code=400, detail="Those steps don't belong to this job")
    c = await db.customers.find_one({"_id": parse_object_id(body.customer_id)}, {"on_hold": 1, "CONSUMER_NAME": 1})
    if not c:
        raise HTTPException(status_code=404, detail="Customer not found")
    if c.get("on_hold"):
        raise HTTPException(status_code=409, detail="This customer is on hold")
    async for other in db.plan_items.find({
        "customer_id": body.customer_id, "job": body.job, "date": {"$gte": today.isoformat()},
        "status": {"$nin": ["done", "missed"]},
    }):
        raise HTTPException(status_code=409, detail=f"Already planned for {other['date']}")
    team = JOB_TEAM[body.job]
    order = await db.plan_items.count_documents({"date": day.isoformat(), "team": team})
    doc = {
        "date": day.isoformat(), "team": team, "customer_id": body.customer_id, "job": body.job,
        "actions": list(body.actions), "order": order, "status": "planned", "reason": None,
        "planned_by": str(user["_id"]), "planned_by_name": user.get("name") or user.get("username"),
        "planned_at": datetime.now(timezone.utc).isoformat(),
    }
    res = await db.plan_items.insert_one(doc)
    await activity.record("plan_added", user, customer=c,
                          detail={"date": doc["date"], "team": team, "job": body.job, "actions": doc["actions"]})
    return {"success": True, "data": {"id": str(res.inserted_id), "team": team},
            "message": f"Added to {next(t['name'] for t in PLAN_TEAMS if t['key'] == team)}"}


@router.put("/plan/order")
async def order_plan(body: PlanOrder, _=Depends(require(P.TODAY_VIEW))):
    """Set a team's visit order for a day: `ids` first to last."""
    db = get_db()
    day = _day_or_400(body.date).isoformat()
    for i, item_id in enumerate(body.ids):
        await db.plan_items.update_one(
            {"_id": parse_object_id(item_id), "date": day, "team": body.team}, {"$set": {"order": i}})
    return {"success": True, "data": None}


@router.delete("/plan/{item_id}")
async def remove_plan_item(item_id: str, user=Depends(require(P.TODAY_VIEW))):
    db = get_db()
    it = await db.plan_items.find_one({"_id": parse_object_id(item_id)})
    if not it:
        raise HTTPException(status_code=404, detail="Not found")
    if it.get("status") == "done":
        raise HTTPException(status_code=409, detail="This job is done. Undo it first.")
    await db.plan_items.delete_one({"_id": it["_id"]})
    await activity.record("plan_removed", user, customer_id=it.get("customer_id"),
                          detail={"date": it.get("date"), "team": it.get("team"), "job": it.get("job")})
    return {"success": True, "data": None, "message": "Removed from the plan"}


@router.put("/plan/{item_id}/result")
async def set_plan_result(item_id: str, body: PlanResult,
                          user=Depends(require(P.TODAY_VIEW, P.INSTALLATIONS_WRITE))):
    """Done (ticks the job's checklist steps with today's date), Couldn't do
    (with a reason), or back to planned (Undo: puts the steps back)."""
    db = get_db()
    it = await db.plan_items.find_one({"_id": parse_object_id(item_id)})
    if not it:
        raise HTTPException(status_code=404, detail="Not found")
    now = datetime.now(timezone.utc).isoformat()
    who = user.get("name") or user.get("username")
    current = it.get("status") or "planned"
    update = {}

    if body.status == "done":
        if current == "done":
            raise HTTPException(status_code=409, detail="Already done")
        today = local_today().isoformat()
        c = await db.customers.find_one({"_id": parse_object_id(it["customer_id"])}, {"installation_steps": 1})
        if not c:
            raise HTTPException(status_code=404, detail="Customer not found")
        done_now = _done_keys(c)
        changes = {}
        for a in it.get("actions") or []:
            keys = action_steps(a)
            # A step group shares one date, so all its members get today.
            group = a.startswith("group:")
            for k in keys:
                if group or k not in done_now:
                    changes[k] = {"status": "done", "completed_date": today}
        before = await change_steps(db, it["customer_id"], changes, user=user) if changes else {}
        update = {"status": "done", "reason": None, "before": before,
                  "result_by_name": who, "result_at": now}
    elif body.status == "missed":
        reason = (body.reason or "").strip()
        if not reason:
            raise HTTPException(status_code=400, detail="Say why it couldn't be done")
        if current == "done":
            raise HTTPException(status_code=409, detail="This job is done. Undo it first.")
        update = {"status": "missed", "reason": reason, "result_by_name": who, "result_at": now}
        await activity.record("plan_missed", user, customer_id=it.get("customer_id"),
                              detail={"date": it.get("date"), "team": it.get("team"), "job": it.get("job"),
                                      "reason": reason})
    else:
        if current == "done" and it.get("before"):
            await change_steps(db, it["customer_id"], it["before"], user=user)
        update = {"status": "planned", "reason": None, "before": None,
                  "result_by_name": None, "result_at": None}

    await db.plan_items.update_one({"_id": it["_id"]}, {"$set": update})
    it.update(update)
    c = await db.customers.find_one({"_id": parse_object_id(it["customer_id"])}, _BRIEF)
    return {"success": True, "data": _item_out(it, c, local_today())}


@router.get("/review")
async def review(date_: str = Query(alias="date"), _=Depends(require(P.TODAY_VIEW))):
    """How a day went: per team planned / done / missed (with reasons), the
    7 days up to it, and the most common reasons in the 30 days up to it."""
    db = get_db()
    day = _day_or_400(date_)
    month_start = (day - timedelta(days=29)).isoformat()
    items = [it async for it in db.plan_items.find({"date": {"$gte": month_start, "$lte": day.isoformat()}})]
    people = await _customers_for(db, items)
    today = local_today()
    rows = [_item_out(it, people.get(it["customer_id"]), today) for it in items]

    teams = []
    for t in PLAN_TEAMS:
        mine = [r for r in rows if r["date"] == day.isoformat() and r["team"] == t["key"]]
        teams.append({
            "key": t["key"], "name": t["name"], "planned": len(mine),
            "done": sum(r["status"] == "done" for r in mine),
            "missed": [{"name": r["customer"]["name"], "city": r["customer"]["city"], "what": r["what"],
                        "reason": r["reason"], "customer_id": r["customer_id"]}
                       for r in mine if r["status"] == "missed"],
            "open": sum(r["status"] == "planned" for r in mine),
        })
    first, last = review_window(day)
    week = [r for r in rows if first <= r["date"] <= last]
    reasons: dict = {}
    for r in rows:
        if r["status"] == "missed" and r["reason"]:
            reasons[r["reason"]] = reasons.get(r["reason"], 0) + 1
    return {"success": True, "data": {
        "date": day.isoformat(), "today": today.isoformat(), "teams": teams,
        "day": {"planned": sum(t["planned"] for t in teams), "done": sum(t["done"] for t in teams),
                "missed": sum(len(t["missed"]) for t in teams)},
        "week": {"from": first, "to": last, "planned": len(week),
                 "done": sum(r["status"] == "done" for r in week)},
        "reasons": sorted(({"reason": k, "count": v} for k, v in reasons.items()), key=lambda x: -x["count"]),
    }}
