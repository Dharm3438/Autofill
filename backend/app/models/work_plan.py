"""Team day plans (Today page, Phase 2).

The admin picks jobs from the Today page's ready lists for a day and a team;
each pick is one `plan_items` document:

    _id, date ("YYYY-MM-DD"), team, customer_id, job, actions[], order,
    status ("planned" | "done" | "missed"), reason,
    planned_by, planned_by_name, planned_at,
    result_by_name, result_at, before {step_key: {status, completed_date, performed_by}}

`actions` are the Today row's buttons at the time ("structure", "group:wiring",
"inverter", "panels", "dcr_ready", ...). Marking an item done ticks those
checklist steps (and keeps what they were in `before`, so Undo puts them back).

The status shown is worked out on every read (`effective_status`), so the
plan never disagrees with the checklist: an item whose steps got ticked
anywhere else counts as done, and one still open after its day counts as
missed ("Not marked").
"""
from datetime import date, timedelta
from typing import Literal, Optional

from pydantic import BaseModel, Field, field_validator

from .installation import STEP_KEYS, group_step_keys

PLAN_TEAMS = [
    {"key": "structure", "name": "Structure team", "capacity": 2, "jobs": ["structure"]},
    {"key": "grouting", "name": "Cement grouting", "capacity": 4, "jobs": ["grouting"]},
    {"key": "painting", "name": "Colour", "capacity": 4, "jobs": ["painting"]},
    {"key": "fitting", "name": "Wiring & fitting team", "capacity": 3, "jobs": ["wiring", "inverter", "panels"]},
    {"key": "net_meter", "name": "Net meter", "capacity": 3, "jobs": ["net_meter"],
     "who": "Wiring team or anyone free"},
    {"key": "office", "name": "Office", "capacity": 6, "jobs": ["office"]},
]
TEAM_KEYS = {t["key"] for t in PLAN_TEAMS}
JOB_TEAM = {job: t["key"] for t in PLAN_TEAMS for job in t["jobs"]}

# The buttons each job may carry.
JOB_ACTIONS = {
    "structure": {"structure"},
    "grouting": {"cement_grouting"},
    "painting": {"painting"},
    # Plans made before the inverter had its own list may still carry
    # ["group:wiring", "inverter"] under "wiring"; they keep working.
    "wiring": {"group:wiring"},
    "inverter": {"inverter"},
    "panels": {"panels"},
    "office": {"dcr_ready", "rts_upload", "document_upload"},
    "net_meter": {"net_meter"},
}
ACTION_LABEL = {
    "structure": "Structure", "cement_grouting": "Grouting", "painting": "Colour",
    "group:wiring": "Wiring", "inverter": "Inverter", "panels": "Panels",
    "dcr_ready": "DCR ready", "rts_upload": "RTS upload", "document_upload": "Documents upload",
    "net_meter": "Net meter",
}

MISS_REASONS = ["Customer not home", "Material not there", "Rain / weather",
                "Ran out of time", "Roof not ready", "Other"]
NOT_MARKED = "Not marked"

# How far ahead a day can be planned.
PLAN_DAYS_AHEAD = 7


def action_steps(action: str) -> list:
    """Checklist step keys an action ticks."""
    if action.startswith("group:"):
        return group_step_keys(action.split(":", 1)[1])
    return [action] if action in STEP_KEYS else []


def what_label(actions: list) -> str:
    return " + ".join(ACTION_LABEL.get(a, a) for a in actions)


def effective_status(item: dict, done_keys: set, today: date) -> tuple:
    """(status, reason) as shown: a recorded result wins; otherwise ticked
    steps make it done and a past day with nothing ticked makes it missed."""
    status = item.get("status") or "planned"
    if status in ("done", "missed"):
        return status, item.get("reason")
    steps = [k for a in item.get("actions") or [] for k in action_steps(a)]
    if steps and all(k in done_keys for k in steps):
        return "done", None
    if item.get("date", "") < today.isoformat():
        return "missed", NOT_MARKED
    return "planned", None


def parse_day(value: str) -> date:
    return date.fromisoformat(str(value)[:10])


def annotate_today(data: dict, items: list, done_by_customer: dict, today: date) -> None:
    """Mark the Today page's rows: "planned" (open item for today or later)
    or "missed" (latest missed item for that job, when not planned again)."""
    planned, missed = {}, {}
    for it in items:
        key = (it["customer_id"], it["job"])
        status, reason = effective_status(it, done_by_customer.get(it["customer_id"], set()), today)
        if status == "planned":
            if key not in planned or it["date"] < planned[key]["date"]:
                planned[key] = {"date": it["date"], "team": it["team"], "item_id": str(it["_id"])}
        elif status == "missed":
            if key not in missed or it["date"] > missed[key]["date"]:
                missed[key] = {"date": it["date"], "reason": reason}
    for job, rows in data["jobs"].items():
        for r in rows:
            key = (r["id"], job)
            if key in planned:
                r["planned"] = planned[key]
            elif key in missed:
                r["missed"] = missed[key]


def review_window(day: date) -> tuple:
    """(first, last) day of the 7 days ending on `day`, as ISO text."""
    return (day - timedelta(days=6)).isoformat(), day.isoformat()


class PlanItemCreate(BaseModel):
    date: str
    customer_id: str
    job: str
    actions: list = Field(min_length=1)

    @field_validator("date")
    @classmethod
    def _date(cls, v):
        try:
            return parse_day(v).isoformat()
        except ValueError:
            raise ValueError("Date must be YYYY-MM-DD")


class PlanOrder(BaseModel):
    date: str
    team: str
    ids: list


class PlanResult(BaseModel):
    status: Literal["done", "missed", "planned"]
    reason: Optional[str] = Field(default=None, max_length=100)
