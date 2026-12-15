"""What the installation checklist MEANS — the one place every page asks.

The checklist itself (the ticks) lives on the customer in `installation_steps`
and is changed only through `services/work_steps.py`. This module never
writes; it reads ticks and answers questions about them, so the Today page,
Request payments, Inventory & Orders and anything new all give the same answer
for the same customer. See docs/INSTALLATION_STEPS.md.

Two words used everywhere:

  done     the step is ticked (exactly what Installations → Manage shows).
  reached  the step is ticked, OR a later step that can't happen without it is
           ticked. Panels ticked but Solar Structure not ticked → the structure
           is "reached": nobody needs to go and build it, but it's still
           unticked in Manage, so pages show "Not ticked: Structure" instead
           of putting the customer back on the Structure list.

Pages decide what work is still to do from `reached`, and show the step's own
tick (`done`) wherever they show ticks. Never test `status == "done"` on a step
in a page's own code to decide what's next: add a rule here instead.
"""
from typing import Dict, Iterable, List, Optional

from .installation import INSTALLATION_STEPS, SUBSIDY_STEP, group_step_keys

WIRING_KEYS = tuple(group_step_keys("wiring"))
OFFICE_KEYS = ("document_upload", "dcr_ready", "rts_upload")
_SITE_AFTER_STRUCTURE = ("painting", "cement_grouting", *WIRING_KEYS, "inverter", "panels")

# step → the later steps whose tick proves this step's work is in place.
# Kept to what is physically true: the net meter can't be fitted before the
# wiring, inverter and panels; nothing on the roof happens before the
# structure. Office papers are NOT implied by the net meter (they can really be
# missing) and nothing is implied by an office step (documents can be signed,
# and a DCR uploaded, before anything is fitted).
IMPLIED_BY: Dict[str, frozenset] = {
    "structure": frozenset({*_SITE_AFTER_STRUCTURE, "net_meter", SUBSIDY_STEP}),
    **{k: frozenset({"net_meter", SUBSIDY_STEP}) for k in (*WIRING_KEYS, "inverter", "panels")},
    **{k: frozenset({SUBSIDY_STEP}) for k in (*OFFICE_KEYS, "net_meter")},
}

# Today's jobs → the checklist steps each one stands for. A job is finished
# when all of its steps are reached; the Today assignment of a finished job is
# cleared by the write service in the same save.
JOB_STEPS: Dict[str, tuple] = {
    "structure": ("structure",),
    "grouting": ("cement_grouting",),
    "painting": ("painting",),
    # Wiring & inverter: one job, one assignment, finished once both are in.
    "wiring": (*WIRING_KEYS, "inverter"),
    "panels": ("panels",),
    "office": ("document_upload",),
    "dcr_rts": ("dcr_ready", "rts_upload"),
    "net_meter": ("net_meter",),
}

_ORDER = {s["key"]: i for i, s in enumerate(INSTALLATION_STEPS)}
_LABEL = {s["key"]: s["label"] for s in INSTALLATION_STEPS}


class Work:
    """Answers about one customer's checklist (merged steps or stored list)."""

    def __init__(self, steps: Optional[Iterable[dict]]):
        self.by_key = {s.get("key"): s for s in (steps or []) if isinstance(s, dict) and s.get("key") in _ORDER}
        # key → completed date ("" when ticked without a date)
        self.done = {k: (s.get("completed_date") or "") for k, s in self.by_key.items()
                     if s.get("status") == "done"}

    def is_done(self, key: str) -> bool:
        return key in self.done

    def reached(self, key: str) -> bool:
        return key in self.done or any(k in self.done for k in IMPLIED_BY.get(key, ()))

    def all_reached(self, keys: Iterable[str]) -> bool:
        return all(self.reached(k) for k in keys)

    def date(self, key: str) -> Optional[str]:
        """When the step was done; for a step only reached, the earliest date
        of the later steps that prove it (None when nothing is dated)."""
        if key in self.done:
            return self.done[key] or None
        dates = [self.done[k] for k in IMPLIED_BY.get(key, ()) if self.done.get(k)]
        return min(dates) if dates else None

    def not_ticked(self) -> List[str]:
        """Steps whose work is in place (reached) but that nobody ticked, in
        checklist order: shown as "Not ticked: …" so the office can tick them."""
        return [k for k in _ORDER if k not in self.done and self.reached(k)]

    def job_finished(self, job: str) -> bool:
        return self.all_reached(JOB_STEPS[job])

    def wiring_left(self) -> List[str]:
        return [k for k in WIRING_KEYS if not self.reached(k)]

    def last_done(self) -> Optional[str]:
        """Key of the latest dated tick (same day → the later checklist step)."""
        dated = [k for k in self.done if self.done[k]]
        return max(dated, key=lambda k: (self.done[k], _ORDER[k]), default=None)


def label(key: str) -> str:
    return _LABEL.get(key, key)
