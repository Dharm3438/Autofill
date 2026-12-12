"""
The super admin's daily digest: one email a day with a high-level picture of
how the app was used — new accounts, who did what, installation steps ticked,
payments entered, quotations made, documents and signing — plus a 7-day trend.

Sources:
  • activity_log (services/activity.py) for who did what;
  • users / customers / quotations `created_at` for what was created (these
    are complete even for days before the activity log existed).

Recipients are the active users flagged `is_super_admin: true`. That flag is
set only on the server (`python scripts/super_admin.py grant <user>`), never
through the API, so no admin can make themselves one.

Sending: POST /api/digest/daily (routers/digest.py), called once a day by the
scheduled GitHub Actions workflow .github/workflows/daily-digest.yml. Each day
is sent once (`digest_runs`), so a retried call doesn't send it twice.
"""
import asyncio
from collections import Counter, defaultdict
from datetime import date, datetime, time, timedelta, timezone
from html import escape

from ..core.config import settings
from ..core.localtime import BUSINESS_TZ
from ..models.installation import STEP_LABELS
from .activity import ACTIONS
from .formatting import fmt_inr
from .mailer import layout, send_email

TREND_DAYS = 7

# Actions that count as "doing work" (signing in alone doesn't).
WORK_ACTIONS = frozenset(ACTIONS) - {"login", "account_created", "customer_signed", "signing_incomplete"}

PAYMENT_MODES = {"cash": "Cash", "online": "Online", "cheque": "Cheque", "unknown": "No mode"}
UPLOAD_KINDS = {"installation": "installation photo", "np_stamp": "stamped NP page", "dcr": "DCR"}


def day_bounds(day: date) -> tuple[datetime, datetime]:
    """India's day as a UTC [start, end) pair."""
    start = datetime.combine(day, time.min, tzinfo=BUSINESS_TZ).astimezone(timezone.utc)
    return start, start + timedelta(days=1)


def _iso_range(day: date) -> dict:
    """users / customers store created_at as UTC ISO strings, which sort as text."""
    start, end = day_bounds(day)
    return {"$gte": start.isoformat(), "$lt": end.isoformat()}


def _dt_range(day: date) -> dict:
    start, end = day_bounds(day)
    return {"$gte": start, "$lt": end}


async def _find(coll, query: dict, projection: dict | None = None) -> list[dict]:
    return [d async for d in coll.find(query, projection)]


def _uname(u: dict) -> str:
    return u.get("name") or u.get("username") or u.get("email") or "?"


async def build_digest(db, day: date) -> dict:
    """Everything the email shows, as plain data (tested on its own)."""
    day_str = day.isoformat()
    acts = await _find(db.activity_log, {"day": day_str})
    users = await _find(db.users, {}, {"password_hash": 0})
    new_customers = await _find(db.customers, {"created_at": _iso_range(day)},
                                {"CONSUMER_NAME": 1, "created_by": 1, "created_by_name": 1})
    quotations = await _find(db.quotations, {"created_at": _dt_range(day)},
                             {"customer_name": 1, "total_pay": 1, "system_kw": 1, "created_by_name": 1})

    start_iso, end_iso = _iso_range(day)["$gte"], _iso_range(day)["$lt"]
    new_accounts = [
        {"name": _uname(u), "email": u.get("email"), "roles": u.get("roles") or []}
        for u in users
        if isinstance(u.get("created_at"), str) and start_iso <= u["created_at"] < end_iso
    ]
    active_users = [u for u in users if u.get("is_active") is not False]
    pending = [_uname(u) for u in active_users if not u.get("roles")]

    # ── Per person ──
    people: dict[str, dict] = {}
    for a in acts:
        if not a.get("user_id"):
            continue
        p = people.setdefault(a["user_id"], {"name": a.get("user_name") or "?", "counts": Counter(),
                                             "customers": set(), "first": a["at"], "last": a["at"]})
        p["counts"][a["action"]] += 1
        if a.get("customer_id") and a["action"] in WORK_ACTIONS:
            p["customers"].add(a["customer_id"])
        p["first"], p["last"] = min(p["first"], a["at"]), max(p["last"], a["at"])
    # Customers added count from the customers themselves (complete), per creator.
    added_by = Counter(c.get("created_by") for c in new_customers)

    staff = []
    for u in active_users:
        if not u.get("roles"):
            continue
        uid = str(u["_id"])
        p = people.get(uid)
        c = p["counts"] if p else Counter()
        work = sum(n for k, n in c.items() if k in WORK_ACTIONS)
        staff.append({
            "name": _uname(u),
            "roles": u.get("roles") or [],
            "signed_in": c["login"],
            "customers_added": max(added_by.get(uid, 0), c["customer_created"]),
            "customers_edited": c["customer_updated"],
            "steps": c["steps_changed"],
            "payments": c["payment_saved"],
            "quotations": c["quotation_created"],
            "documents": c["documents_generated"] + c["signing_link_sent"] + c["file_uploaded"],
            "other": c["serials_saved"] + c["hold_changed"] + c["customer_deleted"] + c["worker_assigned"]
                     + c["quotation_updated"] + c["quotation_deleted"] + c["user_access_changed"],
            "work": work + max(0, added_by.get(uid, 0) - c["customer_created"]),
            "customers_touched": len(p["customers"]) if p else 0,
            "first": _local_hhmm(p["first"]) if p else None,
            "last": _local_hhmm(p["last"]) if p else None,
        })
    staff.sort(key=lambda s: (-s["work"], -s["signed_in"], s["name"].lower()))

    # ── Installation steps ──
    step_done, step_undone = Counter(), 0
    step_customers = set()
    for a in acts:
        if a["action"] == "steps_changed":
            for k in a.get("detail", {}).get("done") or []:
                step_done[STEP_LABELS.get(k, k)] += 1
            step_undone += len(a.get("detail", {}).get("undone") or [])
            step_customers.add(a.get("customer_id"))

    # ── Payments ──
    pay_count = pay_amount = removed = 0
    by_mode = Counter()
    pay_customers = set()
    for a in acts:
        if a["action"] == "payment_saved":
            d = a.get("detail") or {}
            pay_count += d.get("added_count") or 0
            pay_amount += d.get("added_amount") or 0
            removed += d.get("removed_count") or 0
            for m, amt in (d.get("added_by_mode") or {}).items():
                by_mode[m] += amt
            if d.get("added_count"):
                pay_customers.add(a.get("customer_id"))

    def count(action):
        return sum(1 for a in acts if a["action"] == action)

    uploads = Counter((a.get("detail") or {}).get("kind") for a in acts if a["action"] == "file_uploaded")

    totals = {
        "new_accounts": len(new_accounts),
        "customers_added": len(new_customers),
        "customers_edited": len({a.get("customer_id") for a in acts if a["action"] == "customer_updated"}),
        "customers_deleted": count("customer_deleted"),
        "steps_done": sum(step_done.values()),
        "steps_undone": step_undone,
        "step_customers": len(step_customers),
        "payments": pay_count,
        "payment_amount": pay_amount,
        "payments_removed": removed,
        "payment_customers": len(pay_customers),
        "quotations": len(quotations),
        "quotation_value": sum(int(q.get("total_pay") or 0) for q in quotations),
        "documents_generated": count("documents_generated"),
        "signing_links": count("signing_link_sent"),
        "signed": count("customer_signed"),
        "uploads": sum(uploads.values()),
        "people_active": sum(1 for s in staff if s["work"]),
        "people_signed_in": sum(1 for s in staff if s["signed_in"] or s["work"]),
        "staff": len(staff),
    }

    # ── Overall snapshot ──
    snapshot = {
        "customers": await db.customers.count_documents({}),
        "on_hold": await db.customers.count_documents({"on_hold": {"$exists": True}}),
        "users": len(active_users),
        "pending_accounts": len(pending),
    }

    # ── Trend: entries and active people per day ──
    first_day = day - timedelta(days=TREND_DAYS - 1)
    trend_acts = await _find(db.activity_log, {"day": {"$gte": first_day.isoformat(), "$lte": day_str}},
                             {"day": 1, "action": 1, "user_id": 1})
    per_day = defaultdict(lambda: {"entries": 0, "people": set()})
    for a in trend_acts:
        if a["action"] in WORK_ACTIONS:
            per_day[a["day"]]["entries"] += 1
            if a.get("user_id"):
                per_day[a["day"]]["people"].add(a["user_id"])
    trend = []
    for i in range(TREND_DAYS):
        d = (first_day + timedelta(days=i)).isoformat()
        trend.append({"day": d, "entries": per_day[d]["entries"], "people": len(per_day[d]["people"])})

    return {
        "day": day_str,
        "totals": totals,
        "snapshot": snapshot,
        "new_accounts": new_accounts,
        "pending": pending,
        "staff": staff,
        "steps": step_done.most_common(),
        "payment_modes": {PAYMENT_MODES.get(m, m): amt for m, amt in by_mode.most_common()},
        "quotations": [
            {"name": q.get("customer_name"), "kw": q.get("system_kw"), "total": q.get("total_pay"),
             "by": q.get("created_by_name")}
            for q in quotations
        ],
        "uploads": {UPLOAD_KINDS.get(k, k or "file"): n for k, n in uploads.items()},
        "customers_added_by": Counter(c.get("created_by_name") or "?" for c in new_customers).most_common(),
        "trend": trend,
    }


def _local_hhmm(at) -> str | None:
    if not isinstance(at, datetime):
        return None
    if at.tzinfo is None:  # Mongo hands back naive UTC
        at = at.replace(tzinfo=timezone.utc)
    return at.astimezone(BUSINESS_TZ).strftime("%I:%M %p").lstrip("0")


# ── Email ─────────────────────────────────────────────────────────────────────

def _rupees(n) -> str:
    return "₹" + fmt_inr(int(n or 0))


def _tile(label: str, value, sub: str = "") -> str:
    return f"""
      <td style="width:33%; padding:6px; vertical-align:top;">
        <div style="background:#fff; border:1px solid #dddbd8; border-radius:10px; padding:12px;">
          <div style="font-size:22px; font-weight:600; color:#1a3a2a;">{escape(str(value))}</div>
          <div style="font-size:12px; color:#555;">{escape(label)}</div>
          {f'<div style="font-size:11px; color:#888; margin-top:2px;">{escape(sub)}</div>' if sub else ''}
        </div>
      </td>"""


def _section(title: str, body: str) -> str:
    return f"""
      <h3 style="font-size:15px; color:#1a3a2a; margin:24px 0 8px;">{escape(title)}</h3>
      {body}"""


def _plain_list(items: list[str]) -> str:
    if not items:
        return '<p style="color:#888; margin:0;">Nothing.</p>'
    return ('<ul style="margin:0; padding-left:18px; color:#333; font-size:14px;">'
            + "".join(f"<li>{i}</li>" for i in items) + "</ul>")


def _fmt_day(d: str) -> str:
    return date.fromisoformat(d).strftime("%a %d %b %Y")


def render_digest(data: dict) -> tuple[str, str]:
    """(subject, html) for one day's digest."""
    t, snap = data["totals"], data["snapshot"]
    day_label = _fmt_day(data["day"])
    subject = (f"Daily summary {date.fromisoformat(data['day']).strftime('%d %b')}: "
               f"{t['customers_added']} customers, {t['steps_done']} steps, "
               f"{t['payments']} payments, {t['quotations']} quotations")

    tiles = (
        "<table style='width:100%; border-collapse:collapse;'><tr>"
        + _tile("Customers added", t["customers_added"],
                f"{t['customers_edited']} edited" if t["customers_edited"] else "")
        + _tile("Installation steps done", t["steps_done"],
                f"for {t['step_customers']} customers" if t["step_customers"] else "")
        + _tile("Payments entered", t["payments"], _rupees(t["payment_amount"]) if t["payments"] else "")
        + "</tr><tr>"
        + _tile("Quotations made", t["quotations"], _rupees(t["quotation_value"]) if t["quotations"] else "")
        + _tile("New accounts", t["new_accounts"],
                f"{snap['pending_accounts']} waiting for a role" if snap["pending_accounts"] else "")
        + _tile("People working", f"{t['people_active']} / {t['staff']}",
                f"{t['people_signed_in']} opened the app")
        + "</tr></table>"
    )

    # Who used the app
    if data["staff"]:
        head = "".join(
            f'<th style="text-align:{"left" if i == 0 else "right"}; padding:6px 4px; font-weight:600; '
            f'border-bottom:1px solid #dddbd8;">{h}</th>'
            for i, h in enumerate(["Person", "Cust. +", "Edits", "Steps", "Pay", "Quot.", "Docs", "Last seen"])
        )
        rows = []
        for s in data["staff"]:
            idle = not s["work"]
            style = "color:#aaa;" if idle else "color:#333;"
            cells = [s["customers_added"], s["customers_edited"], s["steps"], s["payments"],
                     s["quotations"], s["documents"]]
            last = s["last"] or ("signed in" if s["signed_in"] else "—")
            rows.append(
                f'<tr style="{style}"><td style="padding:5px 4px;">{escape(s["name"])}</td>'
                + "".join(f'<td style="padding:5px 4px; text-align:right;">{n or "·"}</td>' for n in cells)
                + f'<td style="padding:5px 4px; text-align:right; white-space:nowrap;">{escape(last)}</td></tr>'
            )
        people = (f'<table style="width:100%; border-collapse:collapse; font-size:13px;">'
                  f'<tr>{head}</tr>{"".join(rows)}</table>')
        idle = [s["name"] for s in data["staff"] if not s["work"]]
        if idle:
            people += (f'<p style="font-size:13px; color:#a14b00; margin:8px 0 0;">No entries today: '
                       f'{escape(", ".join(idle))}</p>')
    else:
        people = '<p style="color:#888; margin:0;">No staff accounts yet.</p>'

    # Details
    details = []
    if data["customers_added_by"]:
        details.append("Customers added by " + escape(", ".join(f"{n} ({c})" for n, c in data["customers_added_by"])))
    if data["steps"]:
        details.append("Steps done: " + escape(", ".join(f"{label} ×{n}" for label, n in data["steps"])))
    if t["steps_undone"]:
        details.append(f"{t['steps_undone']} step(s) un-ticked")
    if t["payments"]:
        modes = ", ".join(f"{m} {_rupees(a)}" for m, a in data["payment_modes"].items())
        details.append(f"Payments: {t['payments']} entries for {t['payment_customers']} customers, "
                       f"{_rupees(t['payment_amount'])} ({escape(modes)})")
    if t["payments_removed"]:
        details.append(f"{t['payments_removed']} payment entr{'y' if t['payments_removed'] == 1 else 'ies'} removed")
    for q in data["quotations"]:
        details.append(escape(f"Quotation: {q['name']} — {q['kw']} kW, ") + _rupees(q["total"])
                       + escape(f" (by {q['by']})" if q.get("by") else ""))
    docs = []
    if t["documents_generated"]:
        docs.append(f"{t['documents_generated']} document sets generated")
    if t["uploads"]:
        docs.append(", ".join(f"{n} {k}" for k, n in data["uploads"].items()) + " uploaded")
    if t["signing_links"]:
        docs.append(f"{t['signing_links']} signing links sent")
    if t["signed"]:
        docs.append(f"{t['signed']} customers signed")
    if docs:
        details.append("Documents: " + escape("; ".join(docs)))
    if t["customers_deleted"]:
        details.append(f"{t['customers_deleted']} customer(s) deleted")

    accounts = [
        escape(f"{a['name']} ({a['email']})") + (" — <b>needs a role</b>" if not a["roles"] else "")
        for a in data["new_accounts"]
    ]
    if data["pending"] and not data["new_accounts"]:
        accounts.append(f"{len(data['pending'])} account(s) still waiting for a role: "
                        + escape(", ".join(data["pending"])))

    # Trend
    peak = max([d["entries"] for d in data["trend"]] + [1])
    bars = "".join(
        f'<tr><td style="padding:2px 6px 2px 0; font-size:12px; color:#555; white-space:nowrap;">'
        f'{date.fromisoformat(d["day"]).strftime("%a %d")}</td>'
        f'<td style="padding:2px 0; width:100%;"><div style="background:#1a3a2a; height:10px; border-radius:3px; '
        f'width:{max(2, round(100 * d["entries"] / peak)) if d["entries"] else 0}%;"></div></td>'
        f'<td style="padding:2px 0 2px 6px; font-size:12px; color:#555; text-align:right; white-space:nowrap;">'
        f'{d["entries"]} · {d["people"]} ppl</td></tr>'
        for d in data["trend"]
    )
    trend = f'<table style="width:100%; border-collapse:collapse;">{bars}</table>'

    body = f"""
      <h2 style="margin:0 0 4px; font-size:18px; color:#1a3a2a;">Daily summary</h2>
      <p style="margin:0 0 12px; color:#555;">{escape(day_label)}</p>
      {tiles}
      {_section("Who used the app", people)}
      {_section("What was done", _plain_list(details))}
      {_section("New accounts", _plain_list(accounts))}
      {_section(f"Last {TREND_DAYS} days (entries · people)", trend)}
      <p style="font-size:12px; color:#888; margin:24px 0 0;">
        Overall: {snap['customers']} customers ({snap['on_hold']} on hold), {snap['users']} active accounts.
        Times are India time.
        <a href="{escape(settings.FRONTEND_URL)}" style="color:#1a3a2a;">Open the app</a>
      </p>
    """
    return subject, layout(body)


async def super_admin_emails(db) -> list[str]:
    return [u["email"] async for u in db.users.find(
        {"is_super_admin": True, "is_active": {"$ne": False}}, {"email": 1}) if u.get("email")]


async def send_daily_digest(db, day: date, force: bool = False) -> dict:
    """Build and email one day's digest to every super admin, once per day
    unless `force`. Returns what happened."""
    day_str = day.isoformat()
    if not force and await db.digest_runs.find_one({"_id": day_str}):
        return {"sent": False, "reason": "already sent", "day": day_str}
    recipients = await super_admin_emails(db)
    if not recipients:
        return {"sent": False, "reason": "no super admin (run scripts/super_admin.py grant <user>)", "day": day_str}
    subject, html = render_digest(await build_digest(db, day))
    for to in recipients:
        await asyncio.to_thread(send_email, to, subject, html)
    await db.digest_runs.update_one(
        {"_id": day_str},
        {"$set": {"sent_at": datetime.now(timezone.utc), "to": recipients, "subject": subject}},
        upsert=True,
    )
    return {"sent": True, "day": day_str, "recipients": len(recipients), "subject": subject}
