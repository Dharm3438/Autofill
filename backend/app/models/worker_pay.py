"""Worker payments: what each job pays, and the request bodies.

A worker's account is worked out, never stored:

    earned  = the rate of every job they are "Done by" on, since the start date
    given   = the payments entered for them (collection `worker_payments`)
    balance = opening + earned - given      (below zero = an advance)

Rates are the same for every worker and are data (`app_meta` "worker_pay",
Worker payments -> Rates), kept as versions with a from-date so a new rate never
changes work already done. DEFAULT_RATES is only what the first version holds.
See services/worker_pay.py and routers/worker_payments.py.
"""
from typing import Literal, Optional

from pydantic import BaseModel, Field, field_validator

from .customer import IsoDay

DEFAULT_START = "2027-01-01"

DEFAULT_RATES = {
    "structure_per_kw": 1000,
    "colour_per_3kw": 800,
    "gattu_each": 550,
    "wiring_site": 3000,
    "panel_base": 1000,     # up to PANELS_IN_BASE panels
    "panel_extra": 150,     # each panel above that
}
PANELS_IN_BASE = 6
COLOUR_KW = 3
DEFAULT_GATTU = 4
MAX_GATTU = 20

# job -> its label and the checklist step whose "Done by" is paid. Wiring needs
# the whole Wiring & Electrical group done and goes to the Solar Wiring worker.
# Net meter and the office steps pay nothing.
PAY_JOBS = {
    "structure": {"label": "Structure", "step": "structure"},
    "colour": {"label": "Colour", "step": "painting"},
    "gattu": {"label": "Gattu", "step": "cement_grouting"},
    "wiring": {"label": "Wiring", "step": "wiring"},
    "panels": {"label": "Panels", "step": "panels"},
}


def _n(v) -> str:
    return f"{float(v):.2f}".rstrip("0").rstrip(".")


def gattu_of(customer: dict) -> int:
    return customer.get("gattu_count") or DEFAULT_GATTU


def job_pay(job: str, customer: dict, rates: dict) -> tuple[Optional[int], str]:
    """(whole rupees, how it was worked out). (None, what is missing) when the
    customer has no kW / number of panels."""
    r = {**DEFAULT_RATES, **(rates or {})}
    kw, panels = customer.get("SOLAR_CAPACITY"), customer.get("NO_OF_PANEL")
    if job in ("structure", "colour") and not kw:
        return None, "System kW is not set"
    if job == "structure":
        return round(kw * r["structure_per_kw"]), f"{_n(kw)} kW × ₹{r['structure_per_kw']:,}"
    if job == "colour":
        return round(kw * r["colour_per_3kw"] / COLOUR_KW), f"{_n(kw)} kW at ₹{r['colour_per_3kw']:,} per {COLOUR_KW} kW"
    if job == "gattu":
        n = gattu_of(customer)
        return n * r["gattu_each"], f"{n} gattu × ₹{r['gattu_each']:,}"
    if job == "wiring":
        return r["wiring_site"], "Per site"
    if not panels:
        return None, "Number of panels is not set"
    extra = max(0, int(panels) - PANELS_IN_BASE)
    how = f"{int(panels)} panels: ₹{r['panel_base']:,}"
    if extra:
        how += f" + {extra} extra × ₹{r['panel_extra']:,}"
    return r["panel_base"] + extra * r["panel_extra"], how


Mode = Literal["cash", "online", "cheque"]


class WorkerPaymentIn(BaseModel):
    worker_id: str = Field(max_length=40)
    amount: int = Field(ge=1, le=10_000_000)
    date: IsoDay
    mode: Mode
    note: Optional[str] = Field(default=None, max_length=300)
    # Made by the browser once per form: a repeated send saves nothing twice.
    client_key: Optional[str] = Field(default=None, max_length=60)
    # Same worker, amount and date as a saved payment: asked about first.
    confirm_duplicate: bool = False
    # Edits only: the entry's `updated_at` as the form opened it.
    base: Optional[str] = Field(default=None, max_length=40)

    @field_validator("date")
    @classmethod
    def _date_needed(cls, v):
        if not v:
            raise ValueError("Pick the date the money was given")
        return v

    @field_validator("note")
    @classmethod
    def _note(cls, v):
        return (v or "").strip() or None


class RatesIn(BaseModel):
    structure_per_kw: int = Field(ge=0, le=1_000_000)
    colour_per_3kw: int = Field(ge=0, le=1_000_000)
    gattu_each: int = Field(ge=0, le=1_000_000)
    wiring_site: int = Field(ge=0, le=1_000_000)
    panel_base: int = Field(ge=0, le=1_000_000)
    panel_extra: int = Field(ge=0, le=1_000_000)


class WorkerPaySettingsIn(BaseModel):
    """`start` = count work from this day; `rates` apply to work done from `rates_from`."""
    start: IsoDay
    rates_from: IsoDay
    rates: RatesIn
    base: Optional[str] = Field(default=None, max_length=40)


class OpeningIn(BaseModel):
    """What was still owed to a worker on the start date (below zero = an advance)."""
    amount: int = Field(ge=-10_000_000, le=10_000_000)
    base: int = 0


class GattuIn(BaseModel):
    count: int = Field(ge=1, le=MAX_GATTU)
    base: Optional[int] = None
