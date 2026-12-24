"""Works out every worker's account from the checklist (models/worker_pay.py).

Nothing here is stored: fix a "Done by", a date, the kW or the panels in Manage
/ the customer form and the account follows. `account_data` is the one place the
numbers come from; the router only shapes answers.
"""
from datetime import date, datetime, timedelta, timezone

from ..core.localtime import BUSINESS_TZ
from ..models.work_rules import WIRING_KEYS, Work
from ..models.worker_pay import DEFAULT_RATES, DEFAULT_START, PAY_JOBS, job_pay

SETTINGS_ID = "worker_pay"
READ = {f: 1 for f in ("CONSUMER_NAME", "INSTALLATION_CITY", "SOLAR_CAPACITY", "NO_OF_PANEL",
                       "gattu_count", "installation_steps")}


def key(name) -> str:
    return " ".join(str(name or "").split()).lower()


async def load_settings(db) -> dict:
    doc = await db.app_meta.find_one({"_id": SETTINGS_ID}) or {}
    start = doc.get("start") or DEFAULT_START
    return {
        "start": start,
        "versions": sorted(doc.get("versions") or [{"from": start, "rates": DEFAULT_RATES}], key=lambda v: v["from"]),
        "opening": doc.get("opening") or {},
        "updated_at": doc.get("updated_at"),
    }


def rates_on(settings: dict, day: str) -> dict:
    """The rates for work done on `day`; the first ones for anything earlier."""
    versions = settings["versions"]
    return next((v["rates"] for v in reversed(versions) if v["from"] <= day), versions[0]["rates"])


def _tick_day(step: dict) -> str | None:
    """A step's completed date; ticked without one = India's day of the tick."""
    if step.get("completed_date"):
        return step["completed_date"]
    try:
        at = datetime.fromisoformat(step["ticked_at"])
    except (KeyError, TypeError, ValueError):
        return None
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return at.astimezone(BUSINESS_TZ).date().isoformat()


def customer_jobs(customer: dict, settings: dict) -> list[dict]:
    """The paid jobs done on this customer since the start date."""
    work = Work(customer.get("installation_steps"))
    out = []
    for job, conf in PAY_JOBS.items():
        steps = WIRING_KEYS if job == "wiring" else (conf["step"],)
        if not all(work.is_done(k) for k in steps):
            continue
        days = [d for d in (_tick_day(work.by_key[k]) for k in steps) if d]
        day = max(days, default=None)
        if not day or day < settings["start"]:
            continue
        worker = work.by_key[conf["step"]].get("performed_by")
        if not worker and job == "wiring":   # the group's one name, wherever it is
            names = {key(n): n for n in (work.by_key[k].get("performed_by") for k in steps) if n}
            worker = next(iter(names.values())) if len(names) == 1 else None
        amount, how = job_pay(job, customer, rates_on(settings, day))
        out.append({
            "customer_id": str(customer["_id"]), "customer": customer.get("CONSUMER_NAME"),
            "city": customer.get("INSTALLATION_CITY"), "job": job, "label": conf["label"],
            "date": day, "worker": worker or None, "amount": amount, "how": how,
        })
    return out


async def account_data(db) -> dict:
    """{settings, accounts: {worker id: account}, problems}. An account has its
    jobs and payments (latest first) and earned / given / opening / balance."""
    settings = await load_settings(db)
    start = settings["start"]
    accounts, by_name = {}, {}
    async for w in db.catalog_items.find({"type": "worker"}, {"value": 1, "active": 1, "phone": 1}):
        wid = str(w["_id"])
        accounts[wid] = {"id": wid, "name": w.get("value"), "active": w.get("active") is not False,
                         "phone": w.get("phone"), "jobs": [], "payments": []}
        by_name[key(w.get("value"))] = accounts[wid]

    # A tick without a date is dated by its UTC time: read a day earlier, `customer_jobs` decides.
    ticked = (date.fromisoformat(start) - timedelta(days=1)).isoformat()
    query = {"$or": [
        {"installation_steps": {"$elemMatch": {"completed_date": {"$gte": start}}}},
        {"installation_steps": {"$elemMatch": {"completed_date": None, "ticked_at": {"$gte": ticked}}}},
    ]}
    problems = []
    async for c in db.customers.find(query, READ):
        for j in customer_jobs(c, settings):
            account = by_name.get(key(j["worker"])) if j["worker"] else None
            if not j["worker"]:
                problems.append({**j, "reason": "No worker name"})
            elif not account:
                problems.append({**j, "reason": f"{j['worker']} is not on the Workers list"})
            else:
                account["jobs"].append(j)
                if j["amount"] is None:
                    problems.append({**j, "reason": j["how"]})

    async for p in db.worker_payments.find({}):
        account = accounts.get(p["worker_id"])
        if account is None:   # never expected: a worker with payments can't be deleted
            account = accounts[p["worker_id"]] = {"id": p["worker_id"], "name": p.get("worker_name"),
                                                  "active": False, "phone": None, "jobs": [], "payments": []}
        account["payments"].append(payment_out(p, start))

    for a in accounts.values():
        a["jobs"].sort(key=lambda j: (j["date"], j["customer"] or ""), reverse=True)
        a["payments"].sort(key=lambda p: (p["date"], p["created_at"] or ""), reverse=True)
        a["opening"] = int(settings["opening"].get(a["id"]) or 0)
        a["earned"] = sum(j["amount"] or 0 for j in a["jobs"])
        a["given"] = sum(p["amount"] for p in a["payments"] if p["counted"])
        a["balance"] = a["opening"] + a["earned"] - a["given"]
    problems.sort(key=lambda j: j["date"], reverse=True)
    return {"settings": settings, "accounts": accounts, "problems": problems}


def payment_out(p: dict, start: str) -> dict:
    """A payment as the page shows it. One dated before the start date is
    already inside the opening balance, so it is shown but not counted."""
    return {
        "id": str(p["_id"]), "worker_id": p["worker_id"], "worker": p.get("worker_name"),
        "amount": p["amount"], "date": p["date"], "mode": p["mode"], "note": p.get("note"),
        "by_name": p.get("created_by_name"), "updated_by_name": p.get("updated_by_name"),
        "created_at": p.get("created_at"), "updated_at": p.get("updated_at"),
        "counted": p["date"] >= start,
    }
