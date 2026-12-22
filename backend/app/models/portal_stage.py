"""
Portal stage: where each customer's application stands on the government
portal (PM Surya Ghar). It replaced the "Inspection Done" tick box: nobody sets
it by hand. The Portal page's upload (routers/subsidy_check.py →
services/portal_status.py) stores it as `portal_stage` on every customer;
customers the file doesn't list get "not_on_portal".

The portal has five statuses. The application list (My_Applications_List.xlsx,
"Status") is up to date and adds a sub-status in brackets: "Subsidy Request
(Return)", "Subsidy Disbursal (Disbursed)". The MIS export ("Current Status of
Application") lags behind and has no sub-status, only dates. `portal.status` +
`portal.sub_status` come from the list when one was uploaded; without a
sub-status the MIS dates split the two subsidy statuses. A stage also says whose
move it is:

  agreement          Upload Agreement                         ours: upload the agreement
  installation       Installation                             ours: submit the installation
  inspection         Inspection                               DISCOM: inspection pending
  subsidy_request    Subsidy Request (Not Redeemed) / no redeem date    ours: raise the subsidy request
  subsidy_returned   Subsidy Request (Return) / a return date           ours: fix and send it again
  subsidy_requested  Subsidy Request (Redeemed) / redeem date set       portal: verification pending
  subsidy_verified   Subsidy Disbursal (Pending) / no disbursed date    portal: money not sent yet
  subsidy_received   Subsidy Disbursal (Disbursed) / disbursed date     done
  other              any status the portal adds later
  not_on_portal      not in the last MIS file (or never synced)

The browser has a copy of the labels and colours (frontend/src/utils/portalStage.js).
"""
import re

# key, label, whose move it is (ours / discom / portal / done / none)
STAGES = (
    ("agreement", "Upload agreement", "ours"),
    ("installation", "Submit installation", "ours"),
    ("inspection", "Inspection pending", "discom"),
    ("subsidy_request", "Request subsidy", "ours"),
    ("subsidy_returned", "Subsidy returned", "ours"),
    ("subsidy_requested", "Subsidy requested", "portal"),
    ("subsidy_verified", "Subsidy verified", "portal"),
    ("subsidy_received", "Subsidy received", "done"),
    ("other", "Other portal status", "none"),
    ("not_on_portal", "Not on portal", "none"),
)
STAGE_KEYS = tuple(k for k, _, _ in STAGES)
STAGE_LABEL = {k: label for k, label, _ in STAGES}
STAGE_OWNER = {k: owner for k, _, owner in STAGES}
NOT_ON_PORTAL = "not_on_portal"
# The steps whose next move is ours on the portal ("Do on portal").
OUR_STAGES = tuple(k for k, _, owner in STAGES if owner == "ours")
# The Installations filter's combined choice, and its default: both uploads we
# still owe the portal.
TO_SUBMIT = "agreement_installation"
TO_SUBMIT_STAGES = ("agreement", "installation")
# Order along the application's road (other / not on portal outside it).
STAGE_ORDER = {k: i for i, k in enumerate(STAGE_KEYS[:8])}

# The portal date that marks reaching each stage (shown beside a move).
STAGE_DATE = {
    "installation": "agreement_uploaded_on",
    "inspection": "installed_on",
    "subsidy_request": "inspected_on",
    "subsidy_returned": "subsidy_returned_on",
    "subsidy_requested": "subsidy_redeemed_on",
    "subsidy_verified": "subsidy_verified_on",
    "subsidy_received": "subsidy_disbursed_on",
}


def split_status(value) -> tuple[str | None, str | None]:
    """The list's "Subsidy Request (Return)" → ("Subsidy Request", "Return");
    a status without brackets → (status, None)."""
    t = " ".join(str(value or "").split())
    if not t:
        return None, None
    m = re.match(r"^(.*?)\s*\(([^()]*)\)\s*$", t)
    if not m:
        return t, None
    return (m.group(1).strip() or None), (m.group(2).strip() or None)


def _norm(value) -> str:
    return " ".join(str(value or "").lower().split())


def stage_of(portal) -> str:
    """The stage from a customer's `portal` sub-document (status, the list's
    sub-status, else the MIS dates)."""
    if not isinstance(portal, dict):
        return NOT_ON_PORTAL
    status = " ".join(str(portal.get("status") or "").lower().split())
    if not status:
        return NOT_ON_PORTAL
    if status == "upload agreement":
        return "agreement"
    if status == "installation":
        return "installation"
    if status == "inspection":
        return "inspection"
    sub = _norm(portal.get("sub_status"))
    if status == "subsidy request":
        if sub:
            if "return" in sub:
                return "subsidy_returned"
            if sub == "redeemed":
                return "subsidy_requested"
            return "subsidy_request"          # Not Redeemed
        if portal.get("subsidy_returned_on") and portal["subsidy_returned_on"] >= (portal.get("subsidy_redeemed_on") or ""):
            return "subsidy_returned"
        return "subsidy_requested" if portal.get("subsidy_redeemed_on") else "subsidy_request"
    if status == "subsidy disbursal":
        if sub:
            return "subsidy_received" if sub == "disbursed" else "subsidy_verified"
        return "subsidy_received" if portal.get("subsidy_disbursed_on") else "subsidy_verified"
    return "other"


def customer_stage(customer: dict) -> str:
    """The stored stage; one missing (or unknown) reads as not on portal."""
    stage = customer.get("portal_stage")
    return stage if stage in STAGE_KEYS else NOT_ON_PORTAL


def stage_query(stage: str) -> dict:
    """MongoDB filter for one stage (`not_on_portal` also takes a missing field)."""
    if stage == NOT_ON_PORTAL:
        return {"portal_stage": {"$nin": [k for k in STAGE_KEYS if k != NOT_ON_PORTAL]}}
    return {"portal_stage": stage}
