# Installation steps: one checklist, one way to change it, one set of rules

**Read this before writing any code that ticks, un-ticks or reads installation
steps:** Installations → Manage, the Today page, site-work links, signing, DCR
upload, a new automatic tick, a new report, anything.

## What went wrong (December 2026)

Staff ticked most steps in **Installations → Manage**, and some from the
**Today** page. Two things went wrong.

1. **Today showed customers as pending for work Manage showed done.** The ticks
   were saved correctly. The data was right, and Manage was right. But every
   page worked out "what's next" with its own rules:
   - Today put a customer on the **Structure** list only, whenever Solar
     Structure wasn't ticked, even with wiring, inverter and panels ticked.
   - Today kept the customer on the **Wiring** list until all 5 wiring parts
     were ticked, while Manage showed "3/5 done".
   - Request payments counted "structure *or* wiring", and Inventory counted
     "structure" only.

   Each page was a little different, so they disagreed with each other and
   with Manage.

2. **A Manage tick could be un-ticked from the Today page.** Today showed an
   old copy of the board. Someone pressed **Mark done** on a step already
   ticked in Manage:
   - the server replaced Manage's "Done by" with the Today worker;
   - the **Undo** in the toast then set the step back to *pending*, which
     removed the Manage tick.

   The wiring Undo did the same to wiring parts ticked in between.

There were also 6 different pieces of code writing the checklist (Manage
step, Manage group, Today, site link, site reset, auto-tick), each with its
own idea of dates, "Done by" and "already done".

## The design now

```
         WRITE (only here)                     READ (only through here)
  ┌───────────────────────────────┐     ┌──────────────────────────────────┐
  │ services/work_steps.py        │     │ models/work_rules.py  (Work)     │
  │  tick / untick /              │     │  done · reached · date ·         │
  │  auto_tick / set_step /       │     │  not_ticked · job_finished ·     │
  │  set_group                    │     │  wiring_left                     │
  └──────────────┬────────────────┘     └───────────────▲──────────────────┘
                 │ one conditional write                │
                 ▼                                      │
        customer.installation_steps  ───────────────────┘
        (the ONE shared field: what Manage shows)
```

### 1. One field

`customers.installation_steps` is the single truth. Each step stores:

| field | meaning |
|---|---|
| `key`, `status` (`pending`/`done`), `completed_date`, `performed_by` | the tick, exactly as Manage shows it |
| `tick_id` | random id of the save that last changed this step |
| `source` | `manage` · `today` · `site` · `signing` · `dcr` · `release_order` · `portal` · `portal_check` · `system` |
| `ticked_at`, `ticked_by` | when, and which user or link |

There is no second copy anywhere: no "progress" field, and no Today-only
flags. `INSTALLATION_DATE` is derived from the steps in the same write.

### 2. One way to change it: `services/work_steps.py`

| Who | Call |
|---|---|
| Installations → Manage, one step | `set_step(..., base=step as shown)` via `PUT /installations/{id}/steps/{key}` |
| Installations → Manage, wiring group | `set_group(..., base={key: step as shown})` via `PUT /installations/{id}/groups/{key}` |
| Site-work links (structure, grouting, wiring, inverter, panels, …) | `site_tick(keys, worker=worker, day=<day the photos were taken>)` |
| Site Work review: the office types the inverter serial | `tick(keys, source="site", performed_by=worker, by_if_allowed=True)` |
| Site reset (admin) | `untick(keys, source="site")` |
| Customer signed → Documents Ready | `auto_tick("document_upload", source="signing")` |
| DCR uploaded → DCR Ready | `auto_tick("dcr_ready", source="dcr")` |
| Release order message sent → RTS Upload | `auto_tick("rts_upload", source="release_order")` |
| Subsidy check (portal MIS) → Subsidy Received | `tick(["subsidy_received"], source="portal", completed_date=<portal date>, fixed_by="Portal MIS")` |
| Portal page: subsidy came, date not known yet | the same with `source="portal_check"`, today's date, `fixed_by="Portal"` |
| A later portal MIS has that date | `portal_date(key, day=<portal date>, by="Portal MIS")`: only while the source is still `portal_check` |
| **Anything new** | `tick` / `auto_tick` with a new `source` added to `SOURCES` |

The rules it enforces, so no caller has to:

- **Tick = "mark done if still pending".** A step already done is left
  exactly as it is: date, "Done by", everything. The answer lists it in
  `already` (who and when). The first tick wins. A stale page, a double tap
  or two automatic ticks can never overwrite a tick.
- **The one exception: a site-link send (`site_tick`).** Its photos are the
  proof, so it overrides a tick made by hand in Manage: the steps become done
  with `source: "site"`, the day the photos were taken (`work_day` in
  `services/site_capture.py`) and the worker as "Done by" (when the Workers
  list allows them). The site is replacing manual ticks step by step; Manage
  still ticks for now.
- **A step whose site photos came in can't be un-ticked in Manage**
  (`site_locks`: `site.<part>.sent_at` exists). `set_step` / `set_group` answer
  409 and Manage greys out the tick (`site_lock` on each step). Its date and
  "Done by" can still be corrected. Site work → Reset removes the photos and
  the tick together (it calls `untick`).
- **Manage edits are checked against what the window showed (`base`).** If
  someone else changed that step meanwhile, the save is refused (409
  `{conflict: "steps", steps}`). The window then shows the step as it is now
  and keeps other unsaved edits. A save that wants exactly what is already
  stored is not a conflict. The 409's steps carry `tick_id`, so saving again
  from what the window now shows goes through.
- **After every save the window re-reads all rows, not only the saved one**
  (`adoptSteps` in `frontend/src/utils/stepEdits.js`). A row with no unsaved
  edits shows the server's step; a row with unsaved edits keeps them, unless
  someone else changed that step, in which case their change shows and a toast
  names the row. Otherwise that row's old edit would be saved with the fresh
  step as `base` and undo the other person's tick.
- **Group members share one date and "Done by".** A wiring part ticked later
  takes the group's existing date and worker.
- **The inverter serial is optional for the step**, like the panel serials:
  the step is ticked when the inverter is up and the serial is typed later. **Dates** are
  checked: not in the future, not before 2020. **"Done by"** must be on the
  Workers list.
- **One conditional write, no locks.** Read → change → write *only if the
  checklist is still what was read*. Otherwise the change is worked out again
  on the fresh checklist (up to 5 tries). MongoDB updates one document
  atomically, which is all the locking needed.
- **Same write:** `INSTALLATION_DATE` is re-derived, and the **Today
  assignment of a job that is now finished is removed** (`today_assign.<job>`).
- **Every change goes to the activity log** with its `source`.

### 3. One set of rules: `models/work_rules.py`

```python
work = Work(steps)
work.is_done("structure")    # ticked: what Manage shows
work.reached("structure")    # ticked, or a later tick proves it
work.not_ticked()            # reached but not ticked → shown as "Not ticked in Manage: …"
work.job_finished("wiring")  # all of the job's steps reached
work.wiring_left()
work.date("structure")       # its date, or the earliest proving date
```

**"Reached"** (`IMPLIED_BY`) is limited to what is physically true:
- Anything on the roof, the net meter or the subsidy proves the **structure**.
- The net meter or subsidy proves **wiring, inverter and panels**.
- The subsidy proves the **office papers** and the **net meter**.
- Office papers prove nothing: documents can be signed, and a DCR uploaded,
  before anything is fitted.
- Colour and grouting are never implied.

Who uses it:

- **Today** (`routers/today.py`): a job is open while its step isn't
  *reached*. A reached-but-unticked step shows a **"Not ticked in Manage: …"**
  chip on the row instead of putting the customer back on that list. Wiring
  shows "3 of 5 done — left: …". Today has no tick buttons (see below).
- **Request payments** (`routers/payments.py`, `payment_due`): the stage comes
  from *reached* panels / structure.
- **Inventory & Orders** (`routers/inventory.py`): demand = structure
  *reached*, panels / inverter not *reached*.
- Manage and the Installations circles show the raw ticks (`done`): that is
  the checklist itself.

### 4. Pages stay fresh

The Today page reloads its board when it comes back on screen, and every
2 minutes while it is open. That's for convenience only: correctness never
depends on it, because the server refuses to let a stale screen overwrite or
undo a tick.

## Rules for everyone (do / don't)

- ✅ To tick from new code (the new signing / site links, a future
  automation), call `work_steps.tick(...)` or `work_steps.auto_tick(...)` with
  a `source`. Add the source to `SOURCES`.
- ✅ To decide "what's next", "is X done", "what's left", use
  `Work(steps)`. If a rule is missing, add it to `work_rules.py` so every page
  gets it.
- ❌ Never write `installation_steps` with `$set` / `$push` / positional `$`
  anywhere else. `tests/test_work_steps.py` (`OneWritePathTest`) fails the
  build if you do. Only `routers/customers.py` may create the default
  all-pending list for a new customer.
- ❌ Never test `status == "done"` in a page's own code to decide progress
  (Today / Payments / Inventory are checked by the same test).
- ❌ Never "fix" a step by ticking it again from a page. A tick never
  overwrites (a site send is the only exception); change it in Manage, where
  the edit is checked against `base`.
- Bulk scripts (`scripts/import_portal.py`, `scripts/customer_data.py`) write
  whole checklists offline after a `db_backup`. They are not request paths.
  Any new script that changes a live customer's steps must call
  `work_steps`.

## Where things are planned to go

- **Site / signing links will tick every site step** (structure, grouting,
  colour, wiring, inverter, panels). They already go through
  `work_steps.site_tick`. Keep it that way.
- **Documents Ready** and **DCR Ready** are ticked automatically
  (`source="signing"` / `"dcr"`), and **RTS Upload** when the release order is sent (`"release_order"`).
- **Mark done on the Today page was removed** (with `POST /installations/{id}/tick`
  / `untick` and `work_steps.undo`). Today assigns and sends; steps are ticked
  by site links, signing and the DCR upload, and corrected in Manage. Older
  ticks may still carry `source: "today"`.

## Tests

`backend/tests/test_work_steps.py`:
- a late automatic tick changes nothing (a site send overrides a Manage tick:
  `tests/test_site_capture.py`, which also checks the untick lock);
- a Manage edit from a stale view is refused;
- wiring ticks only the missing parts;
- a finished job's assignment is cleared;
- Today agrees with Manage for structure-unticked, wiring 3/5 and
  net-meter-done customers;
- nothing but `work_steps.py` writes the checklist, and no page decides
  progress from raw ticks.
