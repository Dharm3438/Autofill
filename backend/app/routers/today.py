"""Today page: what each team can do now (`today:view`, admin only for now).

Every active customer (not on hold, subsidy not received yet) is placed on the
list of each job that can be done for them today, worked out from the
installation checklist, the stock on hand and (for panels) the money received:

  structure      nothing started yet                        — structure team
  grouting       structure done, grouting pending           — grouting person
  painting       structure done, colour pending             — colour person
  wiring         structure done, wiring group or inverter
                 pending (the same team does both)          — wiring & fitting team
  panels         wiring group + inverter done, panels pending — wiring & fitting team
  office         panels done, DCR / RTS / documents pending — office
  net_meter      documents uploaded, net meter pending      — wiring team or anyone
  subsidy        net meter installed, subsidy not received  — follow up with dealer / customer
  stuck          work started, no step done in STUCK_DAYS days (before the net meter)

Grouting and colour never block anything (they show as a warning on panels).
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
from datetime import date, datetime
from typing import Optional

from fastapi import APIRouter, Depends

from ..core.database import get_db
from ..core.localtime import BUSINESS_TZ, local_today
from ..core.permissions import P, has_perm, require
from ..models.installation import (
    SUBSIDY_STEP,
    group_step_keys,
    merge_steps,
    payment_info,
    subsidy_for_kw,
)
from ..models.inventory import line_label
from ..services.formatting import fmt_inr
from .inventory import _demand_lines, stock_on_hand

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
JOBS = ("structure", "grouting", "painting", "wiring", "panels", "office", "net_meter", "subsidy", "stuck")

WIRING_GROUP = "wiring"
WIRING_KEYS = tuple(group_step_keys(WIRING_GROUP))
OFFICE_KEYS = ("dcr_ready", "rts_upload", "document_upload")

# Who can show up at all: not on hold, and not an imported pre-app customer
# that is already "old" (same rule as Sales). Subsidy-received customers are
# dropped in Python (mongomock can't do $not + $elemMatch).
TODAY_QUERY = {
    "on_hold": None,
    "$or": [{"customer_category": {"$ne": "old"}}, {"import_batch": {"$exists": False}}],
}
TODAY_FIELDS = {
    "CONSUMER_NAME": 1, "CONSUMER_PHONE": 1, "DEALER_NAME": 1,
    "INSTALLATION_CITY": 1, "INSTALLATION_DISTRICT": 1, "SOLAR_CAPACITY": 1,
    "PANEL_COMPANY": 1, "PANEL_WATT": 1, "NO_OF_PANEL": 1,
    "INVERTER_MAKE": 1, "INVERTER_CAPACITY": 1,
    "SYSTEM_COST": 1, "received_payments.amount": 1,
    "installation_steps": 1, "CONSUMER_APP_DATE": 1, "created_at": 1,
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
    wiring_rows, panel_rows = [], []

    for c in customers:
        steps = merge_steps(c.get("installation_steps"))
        by_key = {s["key"]: s for s in steps}
        done = {k: (s.get("completed_date") or "") for k, s in by_key.items() if s.get("status") == "done"}
        if SUBSIDY_STEP in done:
            continue
        cid = str(c["_id"])
        eq = _equipment(c)
        kw = c.get("SOLAR_CAPACITY")
        people[cid] = {
            "name": c.get("CONSUMER_NAME") or "",
            "phone": c.get("CONSUMER_PHONE") or None,
            "dealer": c.get("DEALER_NAME") or None,
            "city": c.get("INSTALLATION_CITY") or None,
            "district": c.get("INSTALLATION_DISTRICT") or None,
            "kw": kw,
            "day": None,   # days since structure, until the net meter is in
            "panels": (f"{c.get('NO_OF_PANEL')} × {line_label(*eq['panel'][:3])}" if eq["panel"] else None),
            "inverter": (line_label(*eq["inverter"][:3]) if eq["inverter"] else None),
        }

        def row(job, since, **extra):
            wait = _days(since, today)
            r = {"id": cid, "job": job, "since": since or None, "wait": wait,
                 "late": wait is not None and wait > LATE_DAYS.get(job, STUCK_DAYS),
                 "ready": True, "actions": [], "notes": [], **extra}
            rows[job].append(r)
            return r

        def note(r, tone, text):
            r["notes"].append({"tone": tone, "text": text})

        registered = c.get("CONSUMER_APP_DATE") or _created_day(c.get("created_at"))
        if "structure" not in done:
            row("structure", registered, actions=["structure"])
            continue

        structure_on = done["structure"] or None
        day = _days(structure_on, today) if "net_meter" not in done else None
        people[cid]["day"] = day

        # Money: their own share (cost − subsidy) must be in before panels.
        cost = c.get("SYSTEM_COST") or 0
        received = payment_info(c)["received_payment"]
        due = max(cost - subsidy_for_kw(kw) - received, 0) if cost > 0 else 0

        if "panels" not in done:
            if eq["panel"]:
                need[eq["panel"][:3]] = need.get(eq["panel"][:3], 0) + eq["panel"][3]
                need_who[eq["panel"][:3]] = need_who.get(eq["panel"][:3], 0) + 1
            if due and show_money:
                collect.append({"id": cid, "due": due, "own_share": cost - subsidy_for_kw(kw),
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
        if wiring_left or "inverter" not in done:
            r = row("wiring", structure_on)
            r["_eq"] = eq
            r["_wiring_left"] = wiring_left
            r["_inverter_left"] = "inverter" not in done
            # For Undo: the group members already done, and their shared date.
            r["wiring_done"] = [k for k in WIRING_KEYS if k in done]
            r["wiring_date"] = _latest(*(done[k] for k in WIRING_KEYS if k in done))
            wiring_rows.append(r)
        elif "panels" not in done:
            r = row("panels", _latest(*(done[k] for k in WIRING_KEYS), done["inverter"]))
            r["_eq"], r["_due"], r["_cost"] = eq, due, cost
            r["_own"], r["_received"] = cost - subsidy_for_kw(kw), received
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
                note(r, "warn", f"₹{fmt_inr(subsidy_for_kw(kw))} subsidy expected")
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
    # wiring list, panels on the panels list (only once payment is in).
    left = dict(stock)
    for r in sorted(wiring_rows, key=order):
        if r.pop("_wiring_left"):
            r["actions"].append("group:wiring")
        eq = r.pop("_eq")
        if r.pop("_inverter_left"):
            line = eq["inverter"]
            if line and left.get(line[:3], 0) >= 1:
                left[line[:3]] -= 1
                r["actions"].append("inverter")
            elif line:
                r["notes"].append({"tone": "bad", "text": f"No {line_label(*line[:3])} inverter in stock"})
            else:
                r["notes"].append({"tone": "warn", "text": "Inverter make not set"})
                r["actions"].append("inverter")
        if not r["actions"]:
            r["ready"] = False
    for r in sorted(panel_rows, key=order):
        eq, due = r.pop("_eq"), r.pop("_due")
        cost, own, received = r.pop("_cost"), r.pop("_own"), r.pop("_received")
        line = eq["panel"]
        if due:
            r["ready"] = False
            r["notes"].insert(0, {"tone": "bad", "text": (
                f"Collect ₹{fmt_inr(due)} first (their share ₹{fmt_inr(own)}, received ₹{fmt_inr(received)})"
                if show_money else "Waiting for office to clear payment")})
        elif line and left.get(line[:3], 0) < line[3]:
            r["ready"] = False
            r["notes"].insert(0, {"tone": "bad", "text": (
                f"Need {line[3]} × {line_label(*line[:3])}, {max(left.get(line[:3], 0), 0)} in stock")})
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

    data = {
        "today": today.isoformat(),
        "stuck_days": STUCK_DAYS,
        "target_days": TARGET_DAYS,
        "late_days": LATE_DAYS,
        "wiring_keys": list(WIRING_KEYS),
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


@router.get("")
async def today_board(user=Depends(require(P.TODAY_VIEW))):
    db = get_db()
    customers = [c async for c in db.customers.find(TODAY_QUERY, TODAY_FIELDS)]
    stock = await stock_on_hand(db)
    data = build_today(
        customers, stock, local_today(),
        show_money=has_perm(user, P.PAYMENTS_MANAGE),
        show_order=has_perm(user, P.INVENTORY_MANAGE),
    )
    data["on_hold"] = await db.customers.count_documents({"on_hold": {"$ne": None}})
    return {"success": True, "data": data}
