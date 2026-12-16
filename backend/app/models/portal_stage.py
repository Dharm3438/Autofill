"""
Portal stage: where each customer's application stands on the government
portal (PM Surya Ghar). It replaced the "Inspection Done" tick box: nobody sets
it by hand. The Portal page's MIS upload (routers/subsidy_check.py →
services/portal_status.py) stores it as `portal_stage` on every customer;
customers the file doesn't list get "not_on_portal".

The portal has five statuses ("Current Status of Application"); its dates split
two of them, so a stage also says whose move it is:

  agreement          Upload Agreement                         ours: upload the agreement
  installation       Installation                             ours: submit the installation
  inspection         Inspection                               DISCOM: inspection pending
  subsidy_request    Subsidy Request, no redeem date          ours: raise the subsidy request
  subsidy_requested  Subsidy Request, redeem date set         portal: verification pending
  subsidy_verified   Subsidy Disbursal, no disbursed date     portal: money not sent yet
  subsidy_received   Subsidy Disbursal, disbursed date set    done
  other              any status the portal adds later
  not_on_portal      not in the last MIS file (or never synced)

The browser has a copy of the labels and colours (frontend/src/utils/portalStage.js).
"""

# key, label, whose move it is (ours / discom / portal / done / none)
STAGES = (
    ("agreement", "Upload agreement", "ours"),
    ("installation", "Submit installation", "ours"),
    ("inspection", "Inspection pending", "discom"),
    ("subsidy_request", "Request subsidy", "ours"),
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
# Order along the application's road (other / not on portal outside it).
STAGE_ORDER = {k: i for i, k in enumerate(STAGE_KEYS[:7])}

# The portal date that marks reaching each stage (shown beside a move).
STAGE_DATE = {
    "installation": "agreement_uploaded_on",
    "inspection": "installed_on",
    "subsidy_request": "inspected_on",
    "subsidy_requested": "subsidy_redeemed_on",
    "subsidy_verified": "subsidy_verified_on",
    "subsidy_received": "subsidy_disbursed_on",
}


def stage_of(portal) -> str:
    """The stage from a customer's `portal` sub-document (status + dates)."""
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
    if status == "subsidy request":
        return "subsidy_requested" if portal.get("subsidy_redeemed_on") else "subsidy_request"
    if status == "subsidy disbursal":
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
