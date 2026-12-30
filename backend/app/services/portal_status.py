"""
Portal status sync: the Portal page's upload (the MIS export and/or the
application list, joined by subsidy_check.combine) brings every customer's
portal status into the app (models/portal_stage.py).

`sync(lines, customers, now)` is pure: it matches each line to a customer
(services/subsidy_check.match: consumer-number digits, then the portal
application number) and works out, per customer,

  • the new `portal` sub-document (the line's details merged over the stored
    one, portal_mis.merge_portal; the list's status + sub-status over the MIS
    status, `mis_status` = what the MIS said), `loan` (everything the portal has
    on the loan, None without one; only from the MIS: a list-only upload keeps
    the stored loan and portal dates), `portal_found` and `portal_stage`;
  • only the customers where one of those changed are written (`updates`);
  • customers the file doesn't list become not found / not on portal.

and what the Status tab shows:

  counts   customers per stage after this file
  moves    stage changes against what was stored, grouped from → to
  todo     "Do on portal": the stages whose next move is ours, each customer
           with what is already done here (panels in, net meter in…)
  look     needs a person: a step done here that the portal is behind on, a
           return (inspection / subsidy sent back), portal lines no customer
           matches, the MIS behind the list (its dates aren't in yet), the
           list's Reverification / Duplicate flags

`sync` only works things out: nothing is written until the admin approves
(routers/subsidy_check.py `apply-status`). `missing` = customers that were on
the portal and are in neither file now (with what is already done here);
`missing_caution` = why that list may be wrong ("mis_only": no application list
in the upload, and the MIS lags; "many": too many at once, likely a part of the
list), so the page doesn't tick them by itself.

`match` accounts for every line and every customer, so nothing is left out
silently:  file lines = matched + second lines + not in the app;
customers = matched + missing now + marked missing before + never on the portal.

Only the portal fields above are written; customer details and checklist steps
are never touched (Subsidy Received is ticked only by the Subsidy tab's Mark).
routers/subsidy_check.py writes `updates`.
"""
from collections import defaultdict

from ..models.portal_stage import (
    NOT_ON_PORTAL, OUR_STAGES, STAGE_DATE, STAGE_KEYS, STAGE_LABEL, STAGE_ORDER, customer_stage, stage_of,
)
from ..models.work_rules import Work
from . import portal_mis

# Customer fields the sync reads (beside subsidy_check.CUSTOMER_FIELDS).
SYNC_FIELDS = {"portal": 1, "loan": 1, "portal_found": 1, "portal_stage": 1}
# Keys of `portal` that change on every write and say nothing about the portal.
_VOLATILE = ("synced_at", "batch", "source")
# This many missing at once, and this share of those on the portal, is more
# likely a part of the list than removals.
MANY_MISSING = 20
MANY_MISSING_SHARE = 0.1


def _list_part(ln: dict) -> dict:
    """What the application list sets on `portal`."""
    lst = ln["list"]
    return {"status": lst["status"], "sub_status": lst["sub_status"], "app_no": lst["app_no"],
            "circle": lst["circle"], "division": lst["division"], "sub_division": lst["sub_division"],
            "reverification": lst["reverification"], "duplicate": lst["duplicate"]}


def new_portal(stored, ln: dict, now: str) -> dict:
    """The customer's `portal` after this line."""
    if ln.get("mis") is not None:
        portal = portal_from_line(ln["mis"], now)
        if ln.get("list"):
            portal.update(_list_part(ln), mis_status=portal["status"], source="list+mis")
        else:   # the MIS alone has no sub-status: an older list's would contradict it
            portal.update(sub_status=None, mis_status=portal["status"])
    else:
        portal = {**_list_part(ln), "synced_at": now, "source": "list"}
    return portal_mis.merge_portal(stored, portal)


def portal_from_line(mis: dict, now: str) -> dict:
    """The `portal` sub-document from one MIS line (the import's, without a batch)."""
    t = portal_mis.text
    return {
        "status": t(mis.get("status")), "app_no": t(mis.get("app_no")), "circle": t(mis.get("circle")),
        "division": t(mis.get("division")), "sub_division": t(mis.get("sub_division")),
        **portal_mis.portal_doc(mis),
        "synced_at": now, "source": "mis",
    }


def _same_portal(a, b) -> bool:
    strip = lambda d: {k: v for k, v in (d or {}).items() if k not in _VOLATILE}  # noqa: E731
    return strip(a) == strip(b)


def _person(c: dict) -> dict:
    hold = c.get("on_hold")
    return {
        "customer_id": str(c["_id"]),
        "name": c.get("CONSUMER_NAME"),
        "consumer_no": c.get("CONSUMER_NO"),
        "subsidy_app_no": c.get("SUBSIDY_APP_NO"),
        "dealer": c.get("DEALER_NAME"),
        "city": c.get("INSTALLATION_CITY"),
        "on_hold": bool(hold),
    }


def _here(work: Work) -> list[str]:
    """What is already done here, for a "Do on portal" row."""
    out = []
    if work.reached("panels"):
        out.append(f"Panels in {_dmy(work.date('panels'))}".strip())
    if work.reached("net_meter"):
        out.append(f"Net meter in {_dmy(work.date('net_meter'))}".strip())
    return out


def _norm(value) -> str:
    return " ".join(str(value or "").lower().split())


def _status_text(portal: dict) -> str | None:
    """"Subsidy Request (Return)"; the MIS alone: "Subsidy Request"."""
    status, sub = portal.get("status"), portal.get("sub_status")
    return f"{status} ({sub})" if status and sub else status


def _dmy(iso) -> str:
    return f"{iso[8:10]}-{iso[5:7]}-{iso[:4]}" if iso and len(iso) >= 10 else ""


def sync(lines: list[dict], customers: list[dict], now: str) -> dict:
    from .subsidy_check import match_all  # (subsidy_check imports nothing from here)

    updates: list[tuple] = []          # (customer _id, {field: value})
    counts = dict.fromkeys(STAGE_KEYS, 0)
    moves = defaultdict(list)
    todo = {k: [] for k in OUR_STAGES}
    look = []
    missing = []                       # were on the portal, in neither file now
    matched = set()
    by_app_no, second, before_missing, never = [], [], [], []
    has_list = any(ln.get("list") for ln in lines)
    in_file = {"both": 0, "list_only": 0, "mis_only": 0}

    for ln, c, how in match_all(lines, customers):
        mis = ln.get("mis")
        in_file["mis_only" if not ln.get("list") else "both" if mis is not None else "list_only"] += 1
        on_file = {"portal_name": ln["name"], "portal_consumer_no": ln["consumer_no"], "portal_app_no": ln["app_no"]}
        if how == "second":
            second.append({**_person(c), **on_file, "status": ln["status"]})
            continue
        if how == "app_no":
            by_app_no.append({**_person(c), **on_file})
        if c is None:
            look.append({"kind": "not_in_app", "customer_id": None, "name": ln["name"],
                         "portal_consumer_no": ln["consumer_no"], "portal_app_no": ln["app_no"],
                         "status": ln["status"]})
            continue
        matched.add(c["_id"])
        portal = new_portal(c.get("portal"), ln, now)
        loan = portal_mis.loan_doc(mis) if mis is not None else c.get("loan")
        stage = stage_of(portal)
        before = customer_stage(c)
        counts[stage] += 1

        if (not _same_portal(portal, c.get("portal")) or loan != c.get("loan")
                or c.get("portal_found") is not True or c.get("portal_stage") != stage):
            updates.append((c["_id"], {"portal": portal, "loan": loan, "portal_found": True,
                                       "portal_stage": stage, "portal_checked_at": now}))

        person = {**_person(c), "status": _status_text(portal)}
        if before != stage:
            moves[(before, stage)].append({**person, "date": portal.get(STAGE_DATE.get(stage, ""))})

        work = Work(c.get("installation_steps"))
        here = _here(work)
        if stage in todo:
            row = {**person, "here": here,
                   "since": portal.get(STAGE_DATE.get(stage, "")) or portal.get("submitted_on")}
            if stage == "subsidy_returned":
                row["comment"] = portal.get("subsidy_return_comment") or portal.get("last_comment")
            todo[stage].append(row)
        # A step done here the portal hasn't caught up with.
        if stage in ("agreement", "installation") and work.reached("panels"):
            look.append({"kind": "installed_here", **person, "our_date": work.date("panels")})
        elif stage == "inspection" and work.reached("net_meter"):
            look.append({"kind": "net_meter_here", **person, "our_date": work.date("net_meter")})
        if portal.get("inspection_returned_on"):
            look.append({"kind": "inspection_returned", **person, "date": portal["inspection_returned_on"],
                         "comment": portal.get("inspection_return_comment")})
        if portal.get("subsidy_returned_on") and stage != "subsidy_returned":
            look.append({"kind": "subsidy_returned", **person, "date": portal["subsidy_returned_on"],
                         "comment": portal.get("subsidy_return_comment"),
                         "returned_to": portal.get("subsidy_returned_to")})

        if ln.get("list") and mis is not None and _norm(ln.get("mis_status")) != _norm(portal.get("status")):
            look.append({"kind": "mis_behind", **person, "mis_status": ln.get("mis_status")})
        if has_list and not ln.get("list"):     # the MIS lags: maybe removed from the portal already
            look.append({"kind": "not_in_list", **person})
        if portal.get("reverification") and ln.get("list"):
            look.append({"kind": "reverification", **person})
        if portal.get("duplicate") and ln.get("list"):
            look.append({"kind": "duplicate", **person})

    for c in customers:
        if c["_id"] in matched:
            continue
        counts[NOT_ON_PORTAL] += 1
        before = customer_stage(c)
        if before != NOT_ON_PORTAL or c.get("portal_found") is True:
            missing.append({**_person(c), "last_stage": before, "here": _here(Work(c.get("installation_steps"))),
                            "last_stage_label": STAGE_LABEL[before] if before != NOT_ON_PORTAL else "On the portal"})
        elif (c.get("portal") or {}).get("status"):     # the portal's record from when it had them
            before_missing.append({**_person(c), "status": _status_text(c["portal"])})
        else:
            never.append(_person(c))
        if c.get("portal_found") is not False or c.get("portal_stage") != NOT_ON_PORTAL:
            updates.append((c["_id"], {"portal_found": False, "portal_stage": NOT_ON_PORTAL,
                                       "portal_checked_at": now}))

    was_on = len(matched) + len(missing)
    caution = None
    if missing and not has_list:
        caution = "mis_only"
    elif len(missing) >= MANY_MISSING and len(missing) >= MANY_MISSING_SHARE * was_on:
        caution = "many"
    by_name = lambda rows: sorted(rows, key=lambda r: r["name"] or "")  # noqa: E731

    for rows in todo.values():   # waiting longest first
        rows.sort(key=lambda r: (r["since"] or "9999", r["name"] or ""))

    def backwards(a, b) -> bool:
        """Off the portal list, or to an earlier stage (sent back)."""
        return b == NOT_ON_PORTAL or STAGE_ORDER.get(b, 99) < STAGE_ORDER.get(a, -1)

    def move_rank(key):   # forward moves first, along the road; then the backward ones
        a, b = key
        return (backwards(a, b), STAGE_ORDER.get(b, 99), STAGE_ORDER.get(a, 99))

    move_list = [{"from": a, "to": b, "from_label": STAGE_LABEL[a], "to_label": STAGE_LABEL[b],
                  "back": backwards(a, b),
                  "people": sorted(people, key=lambda r: r["name"] or "")}
                 for (a, b), people in sorted(moves.items(), key=lambda kv: move_rank(kv[0]))]
    return {
        "updates": updates,
        "counts": counts,
        "moves": move_list,
        "todo": todo,
        "look": look,
        "missing": by_name(missing),
        "missing_caution": caution,
        "match": {
            "lines": len(lines), **in_file,
            "matched": len(matched), "by_consumer_no": len(matched) - len(by_app_no), "by_app_no": len(by_app_no),
            "second": len(second), "not_in_app": len(lines) - len(matched) - len(second),
            "customers": len(customers), "missing": len(missing),
            "before_missing": len(before_missing), "never": len(never),
        },
        "match_lists": {"by_app_no": by_name(by_app_no), "second": by_name(second),
                        "before_missing": by_name(before_missing), "never": by_name(never)},
        "summary": {"moved": sum(len(m["people"]) for m in move_list), "missing": len(missing),
                    "todo": sum(len(v) for v in todo.values()),
                    "look": len(look), "updated": len(updates)},
    }
