"""The ONLY code that changes a customer's installation checklist.

Every tick and un-tick — Installations → Manage, the site-work links, the
customer signing (Documents Ready), the DCR upload (DCR Ready), and anything
added later — goes through one of the functions below. Nothing else
may write `installation_steps` (tests/test_work_steps.py fails if it does).
Read docs/INSTALLATION_STEPS.md before changing this file.

The rules, in one place:

1. Tick = "mark done IF STILL PENDING" (`tick`). A step that is already done
   is left exactly as it is — date, "Done by", everything — and the answer
   says who did it (`already`). The first tick wins, so a double tap or two
   automatic ticks can never overwrite a tick made elsewhere.
   The one exception is a site-link send (`site_tick`): its photos are the
   proof, so it overrides a tick made by hand in Manage with the day the
   photos were taken and the worker who sent them.
2. Every change stamps the changed steps: `tick_id` (new random id per save),
   `source` (manage / site / signing / dcr / release_order / portal (Subsidy check) /
   portal_check (the same, before the portal's date was known) / system; "today" on ticks made
   before the Today page lost its Mark done), `ticked_at`, `ticked_by`.
3. An edit from Manage (`set_step`, `set_group`: untick, new date, new
   "Done by") sends `base` = the step as the window showed it. If the step was
   changed since by someone else, the edit is refused (409) with the step as
   it is now, instead of silently overwriting it.
   A step whose site-link photos came in can't be un-ticked there
   (`site_locks`): Site work → Reset takes the photos and the tick away
   together. Its date and "Done by" can still be corrected.
4. Each save is ONE conditional write on the customer: it lands only if the
   checklist is still the one it was worked out from; otherwise it is worked
   out again on the fresh checklist (STEP_SAVE_TRIES). MongoDB updates one
   document atomically, so no locks are needed.
5. The same write also keeps the derived fields in step: INSTALLATION_DATE,
   and the Today assignments of jobs that are now finished are removed.
6. Every save that changes something goes to the activity log with its source.
"""
import secrets
from datetime import datetime, timezone
from typing import Callable, Iterable, List, Optional

from fastapi import HTTPException

from ..core.errors import Conflict
from ..core.localtime import local_today
from ..core.permissions import parse_object_id
from ..models.installation import (
    STEP_KEYS,
    STEP_LABELS,
    GROUP_KEYS,
    GROUP_LABELS,
    check_performed_by,
    check_work_day,
    compute_installation_date,
    group_step_keys,
    merge_steps,
    summarize_steps,
    workers_for,
)
from ..models.work_rules import JOB_STEPS, Work
from . import activity
from .site_capture import PART_LABELS, PART_STEPS, STEP_PART
from .workers import worker_roster

# "today" is still found on ticks made by the Today page's old Mark done.
SOURCES = ("manage", "site", "signing", "dcr", "release_order", "portal", "portal_check", "system")

# What is stored per step. Labels, groups and worker lists live in code.
STEP_FIELDS = ("key", "status", "completed_date", "performed_by")
STAMP_FIELDS = ("tick_id", "source", "ticked_at", "ticked_by")
STORED_FIELDS = STEP_FIELDS + STAMP_FIELDS

# How often a save is worked out again when someone else saved this
# customer's checklist between our read and our write.
STEP_SAVE_TRIES = 5

_READ = {"CONSUMER_NAME": 1, "installation_steps": 1, "today_assign": 1,
         **{f"site.{p}.{f}": 1 for p in PART_STEPS for f in ("sent_at", "worker")}}

# performed_by left out (keep what is saved) — distinct from None (clear it).
UNSET = object()


def storable(steps: list) -> list:
    """The stored form of merged steps: STORED_FIELDS only, stamps kept."""
    out = []
    for s in steps:
        row = {k: s.get(k) for k in STEP_FIELDS}
        for k in STAMP_FIELDS:
            if s.get(k) is not None:
                row[k] = s[k]
        out.append(row)
    return out


def _who(user: Optional[dict]) -> Optional[str]:
    if not isinstance(user, dict):
        return None
    return user.get("name") or user.get("username") or None


def _view(s: dict) -> tuple:
    """A step as a page sees it: what base is compared against."""
    return (s.get("status") or "pending", s.get("completed_date") or None,
            s.get("performed_by") or None, s.get("tick_id") or None)


def _base_view(b: Optional[dict]) -> Optional[tuple]:
    if b is None:
        return None
    return (b.get("status") or "pending", b.get("completed_date") or None,
            b.get("performed_by") or None, b.get("tick_id") or None)


def _step_out(s: dict) -> dict:
    """A step as the 409 sends it: everything `_view` compares (tick_id too),
    so the page can send it back as the new `base` and the retry matches."""
    return {k: s.get(k) for k in (*STEP_FIELDS, *STAMP_FIELDS)}


class StepConflict(Conflict):
    """409: the step changed since the page loaded it. Carries the steps as
    they are now so the page can show them."""

    def __init__(self, detail: str, steps: list):
        super().__init__(detail, conflict="steps", steps=[_step_out(s) for s in steps])


def _changed_by(s: dict) -> str:
    who = s.get("ticked_by") or s.get("performed_by")
    return f" by {who}" if who else ""


def site_locks(customer: dict) -> dict:
    """{step key: worker} for steps whose part came in from a site link with
    photos: Manage may not un-tick them (date / "Done by" stay editable)."""
    site = customer.get("site") or {}
    out = {}
    for part, keys in PART_STEPS.items():
        doc = site.get(part) or {}
        if isinstance(doc, dict) and doc.get("sent_at"):
            for k in keys:
                out[k] = doc.get("worker") or "a worker"
    return out


def _refuse_untick(customer: dict, before: list, steps: list) -> None:
    """409 when a save would un-tick a step whose site photos came in."""
    locks = site_locks(customer)
    was = {s["key"]: s["status"] for s in before}
    going = [s["key"] for s in steps if s["status"] != "done" and was.get(s["key"]) == "done" and s["key"] in locks]
    if going:
        k = going[0]
        raise HTTPException(status_code=409, detail=(
            f"{STEP_LABELS[k]} came in with photos from {locks[k]}'s site link, so it can't be unticked here. "
            f"If that work isn't done, use Site work → Reset ({PART_LABELS[STEP_PART[k]]}), "
            "which removes the photos and the tick together."))


def _check_day(value, current) -> None:
    try:
        check_work_day(value, current, "The completed date")
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


# ── The one write ─────────────────────────────────────────────────────────────

async def _write(db, customer_id: str, change: Callable, *, source: str, user: Optional[dict],
                 restamp: Iterable[str] = (), guard_untick: bool = False,
                 keep_ticked_at: bool = False) -> dict:
    """Read → `change(customer, steps)` → conditional write, retried on a race.

    `change` mutates the merged steps and may raise (refusals). It is run
    again on the fresh checklist after a race, so it must only depend on what
    it is given. Steps it changed are stamped here; so are `restamp` steps
    that are done but carry another source (a site send taking over a Manage
    tick with the same values). `guard_untick` refuses un-ticking a step whose
    site photos came in. `keep_ticked_at` leaves when / by whom the step was
    first ticked. Returns {customer, before, steps, changed, tick_id}."""
    restamp = set(restamp)
    if source not in SOURCES:
        raise ValueError(f"unknown source {source!r}")
    oid = parse_object_id(customer_id)
    for _ in range(STEP_SAVE_TRIES):
        c = await db.customers.find_one({"_id": oid}, _READ)
        if not c:
            raise HTTPException(status_code=404, detail="Customer not found")
        before = merge_steps(c.get("installation_steps"))
        steps = merge_steps(c.get("installation_steps"))
        result = await change(c, steps)
        old = {s["key"]: s for s in before}
        if guard_untick:
            _refuse_untick(c, before, steps)
        changed = [s["key"] for s in steps if _view(s)[:3] != _view(old[s["key"]])[:3]
                   or (s["key"] in restamp and s["status"] == "done" and old[s["key"]].get("source") != source)]
        if not changed:
            return {"customer": c, "before": before, "steps": steps, "changed": [], "tick_id": None,
                    "result": result}
        tick_id = secrets.token_urlsafe(9)
        now = datetime.now(timezone.utc).isoformat()
        for s in steps:
            if s["key"] not in changed:
                continue
            if s["status"] == "done":
                s.update(tick_id=tick_id, source=source)
                if not (keep_ticked_at and s.get("ticked_at")):
                    s.update(ticked_at=now, ticked_by=_who(user))
            else:
                s.update(status="pending", completed_date=None, performed_by=None,
                         tick_id=None, source=None, ticked_at=None, ticked_by=None)
        update = {"$set": {
            "installation_steps": storable(steps),
            "INSTALLATION_DATE": compute_installation_date(steps),
            "updated_at": now,
        }}
        work = Work(steps)
        finished = [job for job in (c.get("today_assign") or {}) if job in JOB_STEPS and work.job_finished(job)]
        if finished:
            update["$unset"] = {f"today_assign.{job}": "" for job in finished}
        # Missing and null both match None: a customer whose checklist was never saved.
        res = await db.customers.update_one({"_id": oid, "installation_steps": c.get("installation_steps")}, update)
        if res.matched_count == 1:
            diff = activity.step_changes(before, steps)
            if diff["steps"]:
                diff["source"] = source
                await activity.record("steps_changed", user, customer=c, customer_id=customer_id, detail=diff)
            return {"customer": c, "before": before, "steps": steps, "changed": changed,
                    "tick_id": tick_id, "result": result}
    raise HTTPException(status_code=409, detail="Others are saving this customer's steps right now. Please try again.")


def mark_locks(steps: list, locks: Optional[dict]) -> list:
    """Each done step whose site photos came in carries `site_lock` = the
    worker, so Manage greys out its tick box."""
    for s in steps:
        s["site_lock"] = (locks or {}).get(s["key"]) if s.get("status") == "done" else None
    return steps


async def answer(db, customer_id: str, steps: list, locks: Optional[dict] = None, **extra) -> dict:
    """The API answer after a save: the checklist again, with "Done by" names."""
    shown = mark_locks(merge_steps(steps, await worker_roster(db)), locks)
    return {
        "customer_id": customer_id,
        "INSTALLATION_DATE": compute_installation_date(steps),
        **summarize_steps(shown),
        **extra,
    }


# ── Tick (site links, signing, DCR, anything automatic) ───────────────────────

async def tick(db, customer_id: str, keys: Iterable[str], *, source: str, user: Optional[dict] = None,
               performed_by=UNSET, by_if_allowed: bool = False, completed_date: Optional[str] = None,
               fixed_by: Optional[str] = None) -> dict:
    """Mark `keys` done — only those still pending. Already-done steps are
    untouched and listed in `already`. A newly ticked member of a group whose
    other members are done takes the group's date and "Done by".

    `performed_by`: the worker; checked against the Workers list (422), or with
    `by_if_allowed` simply left blank on steps it isn't allowed for (site
    links, automatic ticks). `fixed_by`: a label saved as "Done by" as it is,
    unchecked (the Subsidy check's "Portal MIS", for a step nobody is set to do).
    Returns {ticked, already, tick_id, steps}."""
    keys = [k for k in dict.fromkeys(keys)]
    bad = [k for k in keys if k not in STEP_KEYS]
    if bad:
        raise HTTPException(status_code=400, detail="Unknown installation step")
    if completed_date is not None:
        _check_day(completed_date, None)
    roster = await worker_roster(db) if performed_by is not UNSET and performed_by else None

    async def change(c, steps):
        by_key = {s["key"]: s for s in steps}
        pending = [k for k in keys if by_key[k]["status"] != "done"]
        day = completed_date or local_today().isoformat()
        for k in pending:
            s = by_key[k]
            by = fixed_by
            if fixed_by is None and performed_by is not UNSET and performed_by:
                allowed = workers_for(k, roster) or []
                if performed_by in allowed:
                    by = performed_by
                elif not by_if_allowed:
                    try:
                        check_performed_by(k, performed_by, None, roster)
                    except ValueError as e:
                        raise HTTPException(status_code=422, detail=str(e))
            date = day
            if s.get("group"):
                mate = next((o for o in steps if o.get("group") == s["group"] and o["status"] == "done"
                             and o["key"] not in pending), None)
                if mate:
                    date, by = mate["completed_date"] or day, mate.get("performed_by")
            s.update(status="done", completed_date=date, performed_by=by)
        return [{"key": k, "label": STEP_LABELS[k], "date": by_key[k].get("completed_date"),
                 "by": by_key[k].get("performed_by")} for k in keys if k not in pending]

    out = await _write(db, customer_id, change, source=source, user=user)
    return {"ticked": out["changed"], "already": out["result"], "tick_id": out["tick_id"],
            "steps": out["steps"], "before": out["before"]}


async def portal_date(db, customer_id: str, key: str, *, day: str, by: str,
                      user: Optional[dict] = None) -> bool:
    """The portal's own date arrived for a step ticked before it was known
    (source "portal_check"): `day` replaces the day it was ticked, and the
    source becomes "portal". Any other step — unticked, or corrected in Manage
    since — is left alone. True = the date was filled in."""
    _check_day(day, None)

    async def change(_c, steps):
        s = next(x for x in steps if x["key"] == key)
        if s["status"] == "done" and s.get("source") == "portal_check":
            s.update(completed_date=day, performed_by=by)

    out = await _write(db, customer_id, change, source="portal", user=user, keep_ticked_at=True)
    return key in out["changed"]


async def site_tick(db, customer_id: str, keys: Iterable[str], *, worker: Optional[str], day: str,
                    user: Optional[dict] = None) -> dict:
    """A site-link send: its photos prove the work, so `keys` become done on
    `day` (the day the photos were taken) by `worker` — over a tick made by
    hand in Manage too. "Done by" is the worker when the Workers list allows
    them for the step, else what was saved stays. Returns {ticked (every step
    it set or took over), steps, before}."""
    keys = [k for k in dict.fromkeys(keys)]
    if any(k not in STEP_KEYS for k in keys):
        raise HTTPException(status_code=400, detail="Unknown installation step")
    _check_day(day, None)
    roster = await worker_roster(db) if worker else None

    async def change(_c, steps):
        by_key = {s["key"]: s for s in steps}
        for k in keys:
            s = by_key[k]
            by = worker if worker and worker in (workers_for(k, roster) or []) else None
            if by is None and s["status"] == "done":
                by = s.get("performed_by")
            s.update(status="done", completed_date=day, performed_by=by)

    out = await _write(db, customer_id, change, source="site", user=user, restamp=keys)
    return {"ticked": out["changed"], "steps": out["steps"], "before": out["before"]}


async def untick(db, customer_id: str, keys: Iterable[str], *, source: str, user: Optional[dict] = None,
                 only: Optional[Callable[[dict], bool]] = None) -> dict:
    """Un-tick these steps (an admin's deliberate choice, e.g. the site reset).
    `only(step)` can limit it to steps still as the caller expects."""
    keys = set(keys)

    async def change(_c, steps):
        for s in steps:
            if s["key"] in keys and s["status"] == "done" and (only is None or only(s)):
                s["status"] = "pending"

    out = await _write(db, customer_id, change, source=source, user=user)
    return {"unticked": out["changed"], "steps": out["steps"]}


async def auto_tick(db, customer_id: str, step_key: str, *, source: str, user: Optional[dict] = None) -> bool:
    """Tick an office step because the app saw the work happen (signed →
    Documents Ready, DCR uploaded → DCR Ready, release order sent → RTS Upload). "Done by" = the one worker set
    to do that step, blank when nobody or several are. Never raises (what
    called it is already saved). True = it ticked the step."""
    try:
        names = workers_for(step_key, await worker_roster(db)) or []
        out = await tick(db, customer_id, [step_key], source=source, user=user,
                         performed_by=names[0] if len(names) == 1 else UNSET, by_if_allowed=True)
        return step_key in out["ticked"]
    except Exception as e:  # never fail what already happened
        print(f"auto tick {step_key} failed for {customer_id}: {e!r}")
        return False


# ── Edits from Installations → Manage ────────────────────────────────────────

async def set_step(db, customer_id: str, step_key: str, *, status: Optional[str], completed_date: Optional[str],
                   performed_by=UNSET, base: Optional[dict] = None, user: Optional[dict] = None,
                   source: str = "manage") -> dict:
    """Manage's save of one step: tick, untick, or change its date / "Done by".
    With `base` (the step as the window showed it) the save is refused when
    someone else changed the step since, unless it already is what this save
    wants."""
    if step_key not in STEP_KEYS:
        raise HTTPException(status_code=400, detail="Unknown installation step")
    roster = await worker_roster(db) if performed_by is not UNSET and performed_by else None

    async def change(c, steps):
        target = next(s for s in steps if s["key"] == step_key)
        new_status = status if status is not None else target["status"]
        seen = _base_view(base)
        if seen is not None and _view(target) != seen:
            wanted = (new_status, completed_date if new_status == "done" else None)
            if (target["status"], target.get("completed_date") if target["status"] == "done" else None) != wanted:
                raise StepConflict(
                    f"{STEP_LABELS[step_key]} was changed{_changed_by(target)} while you had it open. "
                    "It's shown as it is now: check it and save again.", steps)
        if new_status == "done":
            _check_day(completed_date, target["completed_date"])
            target["status"] = "done"
            target["completed_date"] = (completed_date if completed_date is not None
                                        else (target["completed_date"] or local_today().isoformat()))
            if performed_by is not UNSET:
                if performed_by and performed_by != target["performed_by"]:
                    try:
                        check_performed_by(step_key, performed_by, target["performed_by"], roster)
                    except ValueError as e:
                        raise HTTPException(status_code=422, detail=str(e))
                target["performed_by"] = performed_by or None
            # Grouped steps share one date and person.
            if target.get("group"):
                for s in steps:
                    if s is not target and s.get("group") == target["group"] and s["status"] == "done":
                        s["completed_date"] = target["completed_date"]
                        s["performed_by"] = target["performed_by"]
        else:
            target["status"] = "pending"

    out = await _write(db, customer_id, change, source=source, user=user, guard_untick=True)
    return {"steps": out["steps"], "tick_id": out["tick_id"], "locks": site_locks(out["customer"])}


async def set_group(db, customer_id: str, group_key: str, *, done_keys: List[str], completed_date: Optional[str],
                    performed_by: Optional[str], base: Optional[dict] = None, user: Optional[dict] = None,
                    source: str = "manage") -> dict:
    """Manage's save of a step group (wiring): which members are done, with one
    date and "Done by" for all done members. `base` = {member key: the step as
    shown}; refused when a member was changed by someone else since."""
    if group_key not in GROUP_KEYS:
        raise HTTPException(status_code=400, detail="Unknown installation step group")
    members = group_step_keys(group_key)
    done = set(done_keys) & set(members)
    roster = await worker_roster(db) if performed_by else None

    async def change(_c, steps):
        group = [s for s in steps if s["key"] in members]
        if base is not None:
            moved = [s for s in group if s["key"] in base and _view(s) != _base_view(base[s["key"]])]
            if moved:
                names = ", ".join(STEP_LABELS[s["key"]] for s in moved)
                raise StepConflict(f"{GROUP_LABELS[group_key]} was changed{_changed_by(moved[0])} while you had it "
                                   f"open ({names}). It's shown as it is now: check it and save again.", steps)
        current_by = next((s["performed_by"] for s in group if s["status"] == "done" and s["performed_by"]), None)
        if performed_by and performed_by != current_by:
            try:
                check_performed_by(members[0], performed_by, current_by, roster)
            except ValueError as e:
                raise HTTPException(status_code=422, detail=str(e))
        current_day = next((s["completed_date"] for s in group if s["status"] == "done" and s["completed_date"]), None)
        if done:
            _check_day(completed_date, current_day)
        shared_date = completed_date or local_today().isoformat()
        for s in group:
            if s["key"] in done:
                s.update(status="done", completed_date=shared_date, performed_by=performed_by or None)
            else:
                s["status"] = "pending"

    out = await _write(db, customer_id, change, source=source, user=user, guard_untick=True)
    return {"steps": out["steps"], "tick_id": out["tick_id"], "locks": site_locks(out["customer"])}
