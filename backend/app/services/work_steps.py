"""The ONLY code that changes a customer's installation checklist.

Every tick and un-tick — Installations → Manage, the site-work links, the
customer signing (Documents Ready), the DCR upload (DCR Ready), and anything
added later — goes through one of the functions below. Nothing else
may write `installation_steps` (tests/test_work_steps.py fails if it does).
Read docs/INSTALLATION_STEPS.md before changing this file.

The rules, in one place:

1. Tick = "mark done IF STILL PENDING" (`tick`). A step that is already done
   is left exactly as it is — date, "Done by", everything — and the answer
   says who did it (`already`). The first tick wins, so a site link sent
   after a Manage tick, a double tap, or two automatic ticks can never
   overwrite a tick made elsewhere.
2. Every change stamps the changed steps: `tick_id` (new random id per save),
   `source` (manage / site / signing / dcr / system; "today" on ticks made
   before the Today page lost its Mark done), `ticked_at`, `ticked_by`.
3. An edit from Manage (`set_step`, `set_group`: untick, new date, new
   "Done by") sends `base` = the step as the window showed it. If the step was
   changed since by someone else, the edit is refused (409) with the step as
   it is now, instead of silently overwriting it.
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
from .workers import worker_roster

# "today" is still found on ticks made by the Today page's old Mark done.
SOURCES = ("manage", "site", "signing", "dcr", "system")

# What is stored per step. Labels, groups and worker lists live in code.
STEP_FIELDS = ("key", "status", "completed_date", "performed_by")
STAMP_FIELDS = ("tick_id", "source", "ticked_at", "ticked_by")
STORED_FIELDS = STEP_FIELDS + STAMP_FIELDS

# How often a save is worked out again when someone else saved this
# customer's checklist between our read and our write.
STEP_SAVE_TRIES = 5

_READ = {"CONSUMER_NAME": 1, "installation_steps": 1, "today_assign": 1}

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

    def __init__(self, detail: str, steps: list, keys: Optional[List[str]] = None, name: str = ""):
        # keys: the steps refused (the page shows them as they are now and
        # keeps its other edits); name: the row's label for a combined message.
        super().__init__(detail, conflict="steps", steps=[_step_out(s) for s in steps], keys=keys or [])
        self.name = name


def _changed_by(s: dict) -> str:
    who = s.get("ticked_by") or s.get("performed_by")
    return f" by {who}" if who else ""


def _check_day(value, current) -> None:
    try:
        check_work_day(value, current, "The completed date")
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


# ── The one write ─────────────────────────────────────────────────────────────

async def _write(db, customer_id: str, change: Callable, *, source: str, user: Optional[dict]) -> dict:
    """Read → `change(customer, steps)` → conditional write, retried on a race.

    `change` mutates the merged steps and may raise (refusals). It is run
    again on the fresh checklist after a race, so it must only depend on what
    it is given. Steps it changed are stamped here. Returns
    {customer, before, steps, changed, tick_id}."""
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
        changed = [s["key"] for s in steps if _view(s)[:3] != _view(old[s["key"]])[:3]]
        if not changed:
            return {"customer": c, "before": before, "steps": steps, "changed": [], "tick_id": None,
                    "result": result}
        tick_id = secrets.token_urlsafe(9)
        now = datetime.now(timezone.utc).isoformat()
        for s in steps:
            if s["key"] not in changed:
                continue
            if s["status"] == "done":
                s.update(tick_id=tick_id, source=source, ticked_at=now, ticked_by=_who(user))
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


async def answer(db, customer_id: str, steps: list, **extra) -> dict:
    """The API answer after a save: the checklist again, with "Done by" names."""
    shown = merge_steps(steps, await worker_roster(db))
    return {
        "customer_id": customer_id,
        "INSTALLATION_DATE": compute_installation_date(steps),
        **summarize_steps(shown),
        **extra,
    }


# ── Tick (site links, signing, DCR, anything automatic) ───────────────────────

async def tick(db, customer_id: str, keys: Iterable[str], *, source: str, user: Optional[dict] = None,
               performed_by=UNSET, by_if_allowed: bool = False, completed_date: Optional[str] = None) -> dict:
    """Mark `keys` done — only those still pending. Already-done steps are
    untouched and listed in `already`. A newly ticked member of a group whose
    other members are done takes the group's date and "Done by".

    `performed_by`: the worker; checked against the Workers list (422), or with
    `by_if_allowed` simply left blank on steps it isn't allowed for (site
    links, automatic ticks). Returns {ticked, already, tick_id, steps}."""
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
            by = None
            if performed_by is not UNSET and performed_by:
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
    Documents Ready, DCR uploaded → DCR Ready). "Done by" = the one worker set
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

def _apply_step(steps: list, step_key: str, *, status, completed_date, performed_by, base, roster) -> None:
    """One step's Manage edit on the merged checklist (raises on a refusal)."""
    target = next(s for s in steps if s["key"] == step_key)
    new_status = status if status is not None else target["status"]
    seen = _base_view(base)
    if seen is not None and _view(target) != seen:
        wanted = (new_status, completed_date if new_status == "done" else None)
        if (target["status"], target.get("completed_date") if target["status"] == "done" else None) != wanted:
            raise StepConflict(
                f"{STEP_LABELS[step_key]} was changed{_changed_by(target)} while you had it open. "
                "It's shown as it is now: check it and save again.", steps, keys=[step_key],
                name=f"{STEP_LABELS[step_key]}{_changed_by(target)}")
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
                    raise HTTPException(status_code=422, detail=f"{STEP_LABELS[step_key]}: {e}")
            target["performed_by"] = performed_by or None
        # Grouped steps share one date and person.
        if target.get("group"):
            for s in steps:
                if s is not target and s.get("group") == target["group"] and s["status"] == "done":
                    s["completed_date"] = target["completed_date"]
                    s["performed_by"] = target["performed_by"]
    else:
        target["status"] = "pending"


def _apply_group(steps: list, group_key: str, *, done_keys, completed_date, performed_by, base, roster) -> None:
    """A step group's Manage edit on the merged checklist (raises on a refusal)."""
    members = group_step_keys(group_key)
    done = set(done_keys) & set(members)
    group = [s for s in steps if s["key"] in members]
    if base is not None:
        moved = [s for s in group if s["key"] in base and _view(s) != _base_view(base[s["key"]])]
        if moved:
            names = ", ".join(STEP_LABELS[s["key"]] for s in moved)
            raise StepConflict(f"{GROUP_LABELS[group_key]} was changed{_changed_by(moved[0])} while you had it "
                               f"open ({names}). It's shown as it is now: check it and save again.", steps,
                               keys=list(members), name=f"{GROUP_LABELS[group_key]}{_changed_by(moved[0])}")
    current_by = next((s["performed_by"] for s in group if s["status"] == "done" and s["performed_by"]), None)
    if performed_by and performed_by != current_by:
        try:
            check_performed_by(members[0], performed_by, current_by, roster)
        except ValueError as e:
            raise HTTPException(status_code=422, detail=f"{GROUP_LABELS[group_key]}: {e}")
    current_day = next((s["completed_date"] for s in group if s["status"] == "done" and s["completed_date"]), None)
    if done:
        _check_day(completed_date, current_day)
    shared_date = completed_date or local_today().isoformat()
    for s in group:
        if s["key"] in done:
            s.update(status="done", completed_date=shared_date, performed_by=performed_by or None)
        else:
            s["status"] = "pending"


async def set_step(db, customer_id: str, step_key: str, *, status: Optional[str], completed_date: Optional[str],
                   performed_by=UNSET, base: Optional[dict] = None, user: Optional[dict] = None,
                   source: str = "manage") -> dict:
    """Manage's save of one step: tick, untick, or change its date / "Done by".
    With `base` (the step as the window showed it) the save is refused when
    someone else changed the step since, unless it already is what this save
    wants."""
    return await set_many(db, customer_id, steps=[{
        "key": step_key, "status": status, "completed_date": completed_date,
        "performed_by": performed_by, "base": base,
    }], user=user, source=source)


async def set_group(db, customer_id: str, group_key: str, *, done_keys: List[str], completed_date: Optional[str],
                    performed_by: Optional[str], base: Optional[dict] = None, user: Optional[dict] = None,
                    source: str = "manage") -> dict:
    """Manage's save of a step group (wiring): which members are done, with one
    date and "Done by" for all done members. `base` = {member key: the step as
    shown}; refused when a member was changed by someone else since."""
    return await set_many(db, customer_id, groups=[{
        "key": group_key, "done_keys": done_keys, "completed_date": completed_date,
        "performed_by": performed_by, "base": base,
    }], user=user, source=source)


async def set_many(db, customer_id: str, *, steps: Iterable[dict] = (), groups: Iterable[dict] = (),
                   user: Optional[dict] = None, source: str = "manage") -> dict:
    """Manage's one Save for every edited row: steps ({key, status,
    completed_date, performed_by (UNSET = keep), base}) and groups ({key,
    done_keys, completed_date, performed_by, base}), applied together in ONE
    write. All or nothing: a refused row (someone else changed it, a bad
    date or name) saves none of them. Every row changed elsewhere is named in
    one 409, whose `keys` lists their step keys."""
    steps, groups = list(steps), list(groups)
    if not steps and not groups:
        raise HTTPException(status_code=400, detail="Nothing to save")
    for e in steps:
        if e["key"] not in STEP_KEYS:
            raise HTTPException(status_code=400, detail="Unknown installation step")
    for g in groups:
        if g["key"] not in GROUP_KEYS:
            raise HTTPException(status_code=400, detail="Unknown installation step group")
    keys = [e["key"] for e in steps] + [k for g in groups for k in group_step_keys(g["key"])]
    if len(keys) != len(set(keys)):
        raise HTTPException(status_code=400, detail="A step was sent twice")
    needs_roster = any(e.get("performed_by") not in (UNSET, None, "") for e in steps) or \
        any(g.get("performed_by") for g in groups)
    roster = await worker_roster(db) if needs_roster else None

    async def change(_c, merged):
        conflicts = []
        for e in steps:
            try:
                _apply_step(merged, e["key"], status=e.get("status"), completed_date=e.get("completed_date"),
                            performed_by=e.get("performed_by", UNSET), base=e.get("base"), roster=roster)
            except StepConflict as err:
                conflicts.append(err)
        for g in groups:
            try:
                _apply_group(merged, g["key"], done_keys=g.get("done_keys") or [],
                             completed_date=g.get("completed_date"), performed_by=g.get("performed_by"),
                             base=g.get("base"), roster=roster)
            except StepConflict as err:
                conflicts.append(err)
        if conflicts:
            # Sent back as stored (not as changed by the rows applied above).
            fresh = merge_steps(_c.get("installation_steps"))
            detail = conflicts[0].detail if len(conflicts) == 1 else (
                "Changed by someone else while you had it open: " + "; ".join(c.name for c in conflicts)
                + ". They're shown as they are now: check them and save again.")
            raise StepConflict(detail, fresh, keys=[k for c in conflicts for k in c.extra["keys"]])

    out = await _write(db, customer_id, change, source=source, user=user)
    return {"steps": out["steps"], "tick_id": out["tick_id"]}
