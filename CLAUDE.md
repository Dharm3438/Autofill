# CLAUDE.md — Solar Document Automation Platform

## Project Overview

A full-stack web application to manage solar installation customers, auto-generate regulatory documents (DOCX + PDF), and collect customer signatures/photos through a dedicated signing portal.

---

## Git workflow (always follow)

- Never commit or push to `main`.
- For every feature or fix: `git checkout main && git pull origin main`, then
  `git checkout -b <short-feature-name>` from that fresh main.
- Commit on the branch, push it, and open a PR into `main` with `gh pr create`,
  filling in `.github/pull_request_template.md`.
- If the session starts on `main` with uncommitted changes, move them to a new
  branch before committing.

---

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 18 + Vite + Tailwind CSS |
| Backend | FastAPI (Python 3.11+) |
| Database | MongoDB Atlas (cloud, free tier) |
| Auth | JWT (python-jose + bcrypt) |
| Doc Generation | Prebuilt PDF templates filled with PyMuPDF (`DOCGEN_ENGINE=pdf`); the DOCX + LibreOffice pipeline is kept in the code but off |
| Email (codes, signing links) | Brevo transactional API (`services/mailer.py`) |
| File Storage | Cloudflare R2 (10 GB free, S3-compatible) |
| Signing Page | Existing HTML page (UI/signing-page.html) integrated into frontend routing |

---

## Project Structure

```
/
├── frontend/               # React + Vite app
│   ├── src/
│   │   ├── pages/          # Login, Dashboard, CustomerList, SigningPage
│   │   ├── components/     # Layout + Sidebar, CustomerModal, CustomerTable, etc.
│   │   ├── api/            # Axios client and API calls
│   │   ├── context/        # Auth context
│   │   └── utils/
│   └── index.html
│
├── backend/                # FastAPI app
│   ├── app/
│   │   ├── main.py
│   │   ├── core/           # config, security, database connection
│   │   ├── routers/        # auth, customers, documents, signing
│   │   ├── models/         # Pydantic models + MongoDB schemas
│   │   └── services/       # doc_generation, otp, email, pdf_annotate
│   ├── DOCS/               # DOCX templates (moved from root)
│   ├── generated_docs/     # Output folder (gitignored)
│   └── requirements.txt
│
├── UI/                     # Existing signing page HTML
│   └── signing-page.html
│
└── CLAUDE.md
```

---

## Database Models

### User
```
_id, email (lower-case, unique), username (lower-case, unique; a-z 0-9 . _ -, 3-30, starts
with a letter, never contains "@"), password_hash, name,
roles[] (admin/data_entry/installation/documents/dealer), is_active, email_verified, email_verified_at,
token_version (int; in every JWT as "ver"), password_changed_at, created_at, updated_at
```

### Authentication (`routers/auth.py`)
- **No account exists until its email is proven.** `POST /auth/register` stores a pending
  sign-up in `auth_codes` and emails a 6-digit code; `POST /auth/register/verify` creates the
  user only if the code is right. Forgot password and email change use the same code mechanism.
- `auth_codes`: one live code per (purpose, subject), only an HMAC of the code is stored,
  10-minute code, 5 wrong guesses then it's discarded, 60s resend cool-down, TTL-indexed.
- Login takes `identifier` (email or username; anything containing "@" is an email).
- `auth_attempts` (TTL-indexed) holds rate-limit counters (`core/rate_limit.py`): 20 failed
  logins per account / 15 min (no per-IP login limit — shared IPs locked everyone out), 5 code emails per address / hour, 20 per IP.
  A 429 says the real time left ("Please wait 7 minutes") and sends `Retry-After`.
  Client IP: the browser calls Render directly and Render's side appends 2 X-Forwarded-For entries
  (its Cloudflare edge, its load balancer), so the client is `TRUSTED_PROXY_HOPS` (default 2, env
  override) entries from the right. Failed logins log `ip=`/`xff=` plus `auth login failed: wrong password` / `no account with that email|username`.
- **Sign-in is a Bearer token, not a cookie.** Login, `register/verify` and `change-password`
  return `access_token` in the response body; the frontend keeps it in `localStorage`
  (`api/token.js`) and `api/client.js` sends `Authorization: Bearer <token>` on every request
  (and saves any `access_token` in a response). `core/deps.get_current_user` reads only that
  header. No cookies: the frontend (Cloudflare Pages) and the API (Render) are different sites,
  and Safari / incognito / Brave drop cross-site cookies, which caused a login loop. Logout just
  forgets the token on this device; "log out everywhere" bumps `token_version`. A 401 clears the
  stored token. Without a stored token the app doesn't call `/auth/me` at all.
- Bumping `token_version` signs out every device (password reset/change, "log out everywhere").
  `get_current_user` rejects tokens whose `ver` doesn't match.
- bcrypt always runs off the event loop (`hash_password_async` / `verify_password_async`), and
  unknown users are checked against a dummy hash so timing doesn't reveal accounts.
- Forgot password answers the same whether or not the account exists.
- Accounts from before usernames existed must pick one (blocking screen); unverified emails get
  a banner linking to `/account`. Startup lower-cases stored emails (`_migrate_user_emails`).
- Emergency reset on the server: `python scripts/reset_password.py <email-or-username> [--make-admin]`.
- Without `BREVO_API_KEY` and with a localhost `FRONTEND_URL`, emails (with codes) are printed
  to the console instead of sent. `EMAIL_DNS_CHECK=false` disables the domain check.
- Every rejected `/api/auth/*` request logs its reason (`auth POST … -> 400: <message>`), and a
  failed email logs Brevo's own error text. Check email setup with
  `python scripts/send_test_email.py you@example.com` (prints Brevo's error if it fails).
- Auth tests: `backend/tests/test_auth.py`.

### Changing a person's name (keep the data consistent)
- A user's display name is **copied** into other records when they are written, so never change `users.name`
  with a plain `$set`. Everything goes through `rename_user` (`services/user_rename.py`), which sets the name and
  updates every copy **by the person's id** (never by the old name: two people can share a name): `activity_log.user_name`
  (+ `detail.target` / deleted-customer `detail.record`), `customers.created_by_name`, `customer_saved.by_name`,
  `payments_saved.by_name`, `on_hold.by_name`, `today_assign.<job>.by_name`, `invoice.created_by_name /
  updated_by_name`, `quotations.created_by_name`, `worker_payments.created_by_name / updated_by_name`. It is idempotent (run it again to repair a record written mid-rename)
  and has a `dry_run` that only counts.
- Three entry points, one function: admin Users page → Edit → Name (`PUT /api/users/{id}` `{name}`, confirm popup),
  Account page → Name (`PUT /api/auth/me/name`), and the server script
  `python scripts/rename_user.py <email-or-username> "New Name" [--dry-run] [--no-backup]` (takes a `db_backup` first).
- Invoices now store `created_by` / `updated_by` ids; older ones carry only a name and are matched through the
  activity log (`invoice_saved`); any it cannot tie to the person are counted as `invoices_unresolved` and left alone.
- **Any new field that stores a person's name must carry their id next to it and be added to `rename_user`**;
  `tests/test_user_rename.py` (`NothingLeftBehindTest`) fails if a new `…by_name` field is written but not renamed.
  A username is not copied anywhere (records keep the name), so a username change needs nothing else.

### Super admin, activity log & daily digest
- **Activity log** (`services/activity.py`, collection `activity_log`) = the app's history, **kept
  for good** (no TTL; startup drops the TTL index an early version had). Indexed by `(day, at)` (India's
  day, newest first — all the Activity page and digest read). Each record: `at`, `day`, `action`, `user_id/name`,
  `customer_id/name`, `detail`. `activity.record(...)` runs after every write except logout,
  sign-up/forgot-password requests, OTP steps and the digest itself. Edits keep
  **old → new values** (`field_changes`: customer edits, serials, quotation edits, dropdown option
  changes, user access, username/email, stock); steps keep each changed step's status/date/done-by
  before and after (`step_changes`, date-only edits too); payments keep the entries added/removed
  (`payment_changes`); a deleted customer's full record is kept in `detail.record`. Never stores
  passwords or codes. Best-effort: it never fails the request. Add a `record` call (and an
  `ACTIONS` entry) to any new write endpoint. `db_backup.py backup` includes it; `restore` leaves it
  alone unless named with `--collections`.
- **Super admin** = `is_super_admin: true` on a user. Set only on the server:
  `python scripts/super_admin.py grant|revoke <email-or-username>` / `list`; the API can't set it.
- **Daily digest** (`services/daily_digest.py`): one email per day to every active super admin —
  tiles (customers added, steps done, payments ₹, quotations, new accounts, people working), a
  per-person table with "No entries today" for idle staff, details, new accounts, 7-day trend.
  `POST /api/digest/daily[?date=&force=true]` with header `X-Digest-Key: $DIGEST_KEY` (Render env;
  unset = 503) sends it once per day (`digest_runs`). Called at 21:07 IST by
  `.github/workflows/daily-digest.yml` (repository secret `DIGEST_KEY`; Render's sleep rules out an
  in-app timer). Preview: `python scripts/super_admin.py digest [--date D]` writes
  `backups/digest_<D>.html`; `--send [--force]` emails it. Tests: `backend/tests/test_daily_digest.py`.

- **Activity page** (`/activity`, admin only — `activity:view`; `pages/ActivityPage.jsx`,
  `GET /api/activity?date=YYYY-MM-DD` in `routers/activity.py`, default India's today). Reads the same
  `activity_log` (nothing new is logged for it): `services/activity_feed.py` (`build_feed`, pure) turns a
  day's records into entries — who, verb, customer/subject, a kind (`CATEGORIES`: New registrations,
  Customer edits, Installation steps, Payments, Documents & signing, Quotations, Users & settings,
  Sign-ins) and every change as old → new, formatted (₹, kW, DD-MM-YYYY; Aadhaar shown as "xxxx xxxx 1234";
  derived fields such as REGISTERED_DATE left out) — plus tiles and a card per person (every active user
  with a role, "No entries today" for idle ones). The whole day comes back at once (capped at 2,000
  records); the page filters by person, kind and search in the browser, has Timeline / By customer views,
  hides sign-ins unless ticked, and opens a customer in Installations → Manage. `?person=<user id>` opens it
  filtered to one person (the Users page's details panel links there: click a user for roles, name / email /
  username, enable / disable). A new action needs an
  `ACTION_CATEGORY` + `VERBS` entry and, if its `detail` has changes, a branch in `describe`.
  Tests: `backend/tests/test_activity_feed.py`.

### Roles & access (RBAC)
- Defined in `backend/app/core/permissions.py`: roles map to permissions; a user's permissions are the union of their roles. No roles = pending (welcome page only).
- **admin**: everything + Users page + "Dropdown Lists" screen (`catalog:manage`) + the Today page's Inventory & Orders tab (`inventory:manage`) + the Installations Print report (`installations:print`, documents too; the server refuses `all=true` without it) + the Sales page (`sales:view`) + payments (`payments:manage`: the Request payments page, the Dashboard Payment Receipt window, ₹ circle, (the payment line/filter and "money received" sort on Installations need `payments:list`: admin + documents), payment fields in customer answers, and **removing** a saved payment; the server refuses the payment filter / money sort for everyone else, and a payment save that drops a saved entry with a 403) + On hold (`customers:hold`, see below) + the Today page (`today:view`) + everyone's quotations, view only (`quotations:all`) + the Activity page (`activity:view`) + tax invoices (`invoices:manage`, see Tax invoices). **Every role** has the Quotations page for its own quotations (`quotations:manage`). **dealer**: their own customers, view only (`customers:read_dealer` + `customers:create` + `installations:read` + `payments:view` + quotations). The admin links the account to one `dealer` catalog item on the Users page (`PUT /api/users/{id}` `{dealer_id}`, "" unlinks; stored as `dealer_id` + `dealer_name` on the user, sent by `/auth/me`; a dealer rename updates `dealer_name` in `catalog_usage.rename_customers`). They see customers whose DEALER_NAME is that dealer (case ignored) plus any they added (`dealer_scope`; no dealer linked = only their own adds) on Customers, Installations (list + Manage, which opens read-only: `readOnly` on `InstallationModal` / `PaymentCard`, a `<fieldset disabled>`; Customers rows get **View**) and the Payment card (`payments:view`: payments shown, nothing added / sent / removed). They can add a customer — filed under their dealer by the server (`create_customer`) and pre-filled in the form — but never edit, delete, tick steps or record payments. `/api/catalog` gives them the form's lists minus workers, minus other dealers, with no phone numbers (`is_dealer_scoped`). A staff role on the same account widens this (installation/documents/admin see everyone; data_entry adds editing); the Users page warns. Tests: `backend/tests/test_dealer_access.py`. **data_entry**: create customers, list/view/edit only ones they created (`created_by`), and print their Customer Details sheet (the one Customers-page print button they get; `GET /api/customers/{id}/details-sheet` needs only customer read access and follows `customer_scope`; Generate / NP Agreement print / uploads / signing stay with **documents**); with the **installation** role too they list/view/edit every customer (they already see everyone on Installations; `customer_scope`: `installations:write` = everyone). **installation**: installations page, steps + serials, and the Payment card in Installations → Manage (`payments:record`: see / add / edit payments, send / print receipts; never remove a saved payment — the bin shows only on unsaved rows; no ₹ on the list, no Request payments, no inventory, no Print). `payments:record` gates `GET /api/installations/{id}`'s payment fields + `receipt_customer` and the payment / receipt endpoints; admin has it too. **documents**: all customers, edit, generate/print/upload/send/download; plus Installations **view only** for every customer (`installations:read` + `installations:print` + `payments:view` + `payments:list`): **View** opens Manage with `readOnly`, amounts show on the list, in the Payment card and in both prints (Print list + 45-day plan), the payment filter and money sort work; no step ticks, payments, receipts, On hold or invoices, and the read-only Payment card has no Bank loan Edit (they edit customers on the Customers page only).
- Every endpoint uses `Depends(require(P.SOMETHING))`. `backend/tests/test_permissions.py` fails if any `/api` route lacks one (except the public allowlist). Run: `python -m unittest discover -s tests` from `backend/`.
- Customer visibility is enforced in the Mongo query via `customer_scope()` — on Customers **and** Installations (overview + `GET /api/installations/{id}`); out-of-scope ids return 404. Responses are trimmed per role (`customer_to_out`).
- **App layout** (`components/Layout.jsx` + `components/Sidebar.jsx`): a side menu instead of a top bar, its
  links grouped (Overview / Customers / Money / Admin) and each shown only with that page's permission. On a
  computer it shows **icons only by default**; the Expand / Collapse button at its foot is remembered per device
  (`localStorage` `sidebar.expanded`). Phones get a thin top bar whose menu button slides the sidebar in.
  Pages use the full width (no `max-w-7xl` box) and carry their own header; the sidebar is `z-40`, so popups
  (`z-50`) cover it. Add a new page to `GROUPS` in `Sidebar.jsx`.
- **Dashboard** (`pages/DashboardPage.jsx`, admin): header buttons Payment receipt / New quotation / Add customer
  (`/customers?add=1` opens the add form), each shown only with that permission; a This month / Quarter / This FY
  switch; tiles (registered, sale value, collected — `GET /api/sales/summary`; in progress, completed — the
  installations overview with `rows=false`); progress by step (`per_step_pending`); Needs attention (counts from
  `rows=false, meta=false` overview calls: `missing=any`, `payment=no_cost`, `category=on_hold`, plus not started
  and balance due); registrations by month (the FY summary); money and work stage for the period; today's
  activity (`GET /api/activity`, sign-ins left out). Only small aggregations: never fetch customer rows here.
- **Customers page**: New / Old / On hold / All are tabs with counts (one `limit=1` list request per tab, again
  after an add or delete); search, portal dates and sort sit beside them; rows per page 10/20/50, 20 by default
  (`localStorage` `customers.limit`). The table never scrolls sideways: `table-fixed`, System drops out
  below `xl` and Dealer below 1360 px, phones/tablets (< `lg`) get cards. The inverter serial (`INVERTER_SR_NO`), when set, shows as "Inv SR: …"
  under System, on the cards and in the details panel. Clicking a row (or its name) opens the details panel on the
  right (every field + the same actions); Esc closes it. **Payment Receipt** (`payments:manage`) opens
  `components/PaymentReceiptModal.jsx` on the Dashboard: search + filters (All / Balance due / Receipt not
  sent / Fully paid, with counts) over `GET /api/payments/receipts?search=&filter=` (`routers/payments.py`:
  new customers not on hold, latest payment first, no payment last, max 100; a search looks at everyone and
  marks Old / On hold), and the picked customer's Payment card. The Payment card
  (`components/PaymentCard.jsx`: payments, receipts, send/print) is the same component Installations →
  Manage uses — change it in one place. Its Total (SYSTEM_COST) has an Edit button for admins only
  (`payments:manage`): old → new confirmation, saved with `PUT /api/customers/{id}` `{SYSTEM_COST}`.
  Above the Total it shows the customer's **Dealer** (`DEALER_NAME`, sent by `GET /api/installations/{id}`)
  with a call link from the dealer list's mobile ("Not set" in amber when blank); admins (`payments:manage`)
  get Edit / Set: a dealer pick-box (`ComboBox`, active dealers only), old → new confirmation, saved with
  `PUT /api/customers/{id}` `{DEALER_NAME}`.
  Under it, **Bank loan** (`BANK_LOAN`, also sent by `GET /api/installations/{id}`; "No bank loan" when
  null): users with `customers:update` (the customer edit's own permission; installation-only staff just see it)
  get Set / Edit: a bank pick-box (clearing it = no loan), old → new confirmation, `PUT /api/customers/{id}` `{BANK_LOAN}`.
- Frontend reads `permissions` from `/auth/me` (`utils/access.js`) only to show/hide UI. Pending users get a standalone `/welcome` page with no Layout/sidebar.
- **The browser calls the backend on Render directly** (`VITE_API_URL`, required for production
  builds — `vite.config.js` fails the build without it; in dev it's unset and Vite proxies `/api`).
  There is no proxy: an earlier Cloudflare Pages Function proxy broke waking — Render's edge
  answered requests from Cloudflare's servers with a bare 429 and never started the sleeping
  backend. Render's free plan sleeps after ~15 idle minutes; a direct request from a browser is
  held by Render while it starts and then answered, so nothing is retried or re-sent (and writes
  carry no Idempotency-Key). A request pending over 5s shows a "Waiting for the server…" banner
  (`api/slowRequests.js`, `components/ServerStatus.jsx`); the signing page shows a similar notice.
  Render's health check calls `/health`.
- **No blank screens** (`utils/chunkReload.js`, `components/ErrorBoundary.jsx`, `components/PageLoading.jsx`): after a deploy an
  open tab's lazily loaded page (Quotations, Site work, the site link) asks for code files that no longer exist; the import
  fails and used to leave a blank (black in night mode) page. `lazyPage()` and the `vite:preloadError` listener reload the
  page once (at most once per 30 s, `sessionStorage`); any other crash shows "Something went wrong · Reload" inside the
  layout (the side menu stays), cleared on the next page. Loading spinners use `PageLoading` (visible in night mode).
  Lazy pages use `lazyPage`, never bare `React.lazy`.
- Only a 401 from `/auth/me` signs someone out (`AuthContext`); any other failure shows a "Can't
  reach the server — Try again" screen, which also re-checks by itself every 5 s (`ServerUnreachable`). Never add a code path that treats "no response" as
  "signed out" or "wrong password".
- CORS + cross-site guard: the API answers only `settings.allowed_origins` (CORS, no credentials), and `main.py` also rejects POST/PUT/PATCH/DELETE whose `Origin` isn't in that list. Add any new frontend domain to `FRONTEND_URL`/`allowed_origins` or its requests will fail.
- User search text is `re.escape`d before Mongo `$regex`.

### CatalogItem (`catalog_items` — customer-form dropdowns)
```
_id, type (dealer/district/city/bank/inverter_make/inverter_capacity/panel_company/panel_watt/worker), value,
key (lower-cased value; unique per type), warranty (makes only, e.g. "10 YEAR"),
phone (dealers and workers: 10-digit mobile; Request payments WhatsApps the dealer, Today WhatsApps the worker),
parent (cities only: the district's text), tasks (workers only: office tasks they do, `WORKER_TASKS` keys
documents / dcr_rts; none = site worker), active, added_from_customer_form?, created_by, created_at, updated_at
```
- `worker` = the task workers. **Who does what is data, never code** (no worker names or mobiles in the code):
  the Workers list's **Does** column (`tasks`): Site work (none) = offered for every site job and the net meter;
  Documents ready / DCR & RTS (`WORKER_TASKS` in `models/catalog.py`) = offered only for that office task ("Done by"
  and Today's Assign; see "Done by" below). Their mobile is used to WhatsApp them. Adding, hiding or changing one
  takes effect at once. Nothing is seeded: the admin adds every worker.
- Seeded on startup when a list is empty (`seed_catalog` in `core/database.py`; defaults in `models/catalog.py`:
  the 5 districts and their talukas as cities, ~67 banks).
- To change a seeded spelling, add old → new to `RENAMED_VALUES` (`models/catalog.py`): on startup
  `rename_catalog_values` renames the list item, the cities under a renamed district, and customers using it.
  District names are written in full ("Chhatrapati Sambhajinagar", not "CH. Sambhaji Nagar").
- **Only an admin adds options** (Dropdown Lists screen, `catalog:manage`; `components/CatalogModal.jsx`: a fixed-height
  window, the lists in a left column grouped Customer / Equipment / Team (`LIST_GROUPS`; a picker on phones), the
  search-or-add box on top, and the list below as the only part that scrolls — never sideways). The customer form can only
  pick an active option: dealer, district, city and bank use a search-and-pick box
  (`components/ComboBox.jsx`: typing filters; text that isn't an option goes back to the last value),
  the rest are selects. The server refuses anything else with a 422 (`check_choices`).
- The form offers only the chosen district's cities; picking a city with no district fills the district.
- Customers store a make/dealer's *text* (and capacity/watt as numbers matched through the item's text), so
  changing an option touches customers too (`services/catalog_usage.py`; every change asks first in a
  `useConfirm` popup that shows old → new and how many customers it touches, from
  `GET /api/catalog/{id}/usage`):
  - **Rename** (`PUT /api/catalog/{id}` `{value}`; pencil on the row): text lists only (`RENAME_FIELDS`: dealer,
    district, city, bank, inverter make, panel company). The item and every customer carrying the old text
    (case ignored) change together; a district also moves its cities' `parent`. Refused (409) onto another
    option's text (merging duplicates is not built yet), and (400) for capacities, watts and workers (numbers /
    names saved on steps — add the right one and hide this one). Activity `catalog_renamed` keeps the
    customer ids. Already-made documents show the old text until made again (the popup says how many).
  - **Delete** (`DELETE /api/catalog/{id}`; bin on the row): only while nothing uses it — no customer (workers:
    no step "Done by" and no Today assignment), no city under a district, not the last option of a list;
    otherwise 409 and the popup offers Hide instead. Activity `catalog_deleted` keeps the record.
  - **Warranty**: a new warranty is copied onto every customer with that make as INVERTER_/PANEL_GUARANTEE.
  - **Hide / Show, district, mobile** also confirm first. The form always keeps a customer's current value as an option.
- The server checks every choice field against active items (`services/catalog_rules.py`); a customer may keep its current value unchanged — one later hidden, or one that was never in the list (old data) — since the edit form sends every field back.
- Values are normalised (`"7 kW"`, `"550"`) because Inventory & Orders groups panels / inverters by exact text.
- Frontend reads them via `useCatalog()` (`context/CatalogContext.jsx`); there are no hard-coded option lists.

### Installation steps — READ `docs/INSTALLATION_STEPS.md` FIRST
- One field: `installation_steps` on the customer (what Manage shows; each step stamped with
  `tick_id`, `source`, `ticked_at`, `ticked_by`). **Only `services/work_steps.py` writes it**
  (`tick` / `site_tick` / `untick` / `auto_tick` / `set_step` / `set_group`): tick = "done if still
  pending" (never overwrites), except a site-link send (`site_tick`), whose photos override a Manage tick
  (done on the day the photos were taken, "Done by" = the worker). Manage edits carry `base` and
  get a 409 `{conflict: "steps", steps}` if someone else changed the step; Manage can't untick a step
  whose site photos came in (409, `site_locks`; steps carry `site_lock` = the worker, the tick is greyed out;
  date / Done by stay editable; Site work → Reset unticks it with the photos). **Only
  `models/work_rules.py` (`Work`) decides progress** (`done`, `reached` = ticked or proven by a later
  tick, `not_ticked`, `job_finished`) — Today, Request payments and Inventory use it. New
  automatic ticks (site/signing links, uploads) call `work_steps.tick`/`auto_tick` with a `source`.
- **Who ticks**: site steps — the worker's site link (`source="site"`); Documents Ready — the customer signing;
  DCR Ready — the DCR upload; RTS Upload — sending the release order; everything (and every correction) — Installations → Manage. The Today page has
  **no tick buttons** (it assigns and sends; `POST /installations/{id}/tick` / `untick` were removed).
  `tests/test_work_steps.py` fails on any other write or on a page testing `status == "done"` itself.

### Customer (typed fields + metadata)
Defined in `backend/app/models/customer.py` — every value is stored with a real type so
MongoDB can sort, filter and calculate on it. Never store numbers or dates as free text.
```
_id, CONSUMER_NAME, CONSUMER_ADDRESS, CONSUMER_EMAIL (valid email), PIN_CODE (6 digits, required),
CONSUMER_PHONE (10 digits),
NOTES (optional free text ≤ 2000 chars, the form's last "Notes" box; never printed), CONSUMER_AADHAR (12 digits, stored without spaces; the form, the customer
  detail view and the Customer Details sheet show it as "xxxx  xxxx  xxxx" — two spaces, `AADHAAR_GAP`),
CONSUMER_NO (12 digits) — digits only, nothing else, checked on the server and in the form
  (`FIELD_RULES` in `utils/customerFields.js`).
UNIQUE: CONSUMER_NO, CONSUMER_PHONE, CONSUMER_AADHAR **within a type** (`PER_TYPE_FIELDS`): the same person may be a
  customer once as Residential and once as Commercial, never twice in one type; a blank INSTALLATION_TYPE counts as
  Residential (`customer_type`), and changing the type checks the stored numbers again. CONSUMER_APP_NO and SUBSIDY_APP_NO:
  unique across all customers. Such pairs carry a **Commercial** badge beside the name (`components/CommercialBadge.jsx`);
  a portal line whose consumer no is on both goes to the one with its application no, else the Residential one
  (`pick_customer` in `services/subsidy_check.py`), so a Commercial one is matched only by its own SUBSIDY_APP_NO.
  (`UNIQUE_FIELDS` + `_duplicate_fields` in `routers/customers.py`: ONE `$or` query over all of
  them; a clash is a 409 whose body has `detail` + `fields`; partial unique indexes (number + INSTALLATION_TYPE for the
  first three) in `core/database.py` catch simultaneous saves). The form checks formats locally, asks
  `GET /api/customers/check-unique?field=&value=&installation_type=` on blur (and again when the type changes) only for a new value (cached; skipped for
  the customer's own saved value), and saves with a single request, marking the 409's `fields`.
ZONE (optional) — the consumer no's DISCOM zone ("U", "R1", "R2", …): free text beside Consumer No on the
  form, stored upper-case (≤ 20 chars, `_zone`). The box suggests `GET /api/customers/zones` = U, R1, R2 + every
  zone already saved on a customer (`distinct`, indexed), so a newly typed zone is offered from then on.
  The Customer Details sheet splits the Consumer No row: number on the left, "Zone: R1" on the right.
INVERTER_MAKE, PANEL_COMPANY                   — active catalog item (exact text)
DEALER_NAME, INSTALLATION_DISTRICT, INSTALLATION_CITY, BANK_LOAN — active catalog items (only an admin
  adds options). BANK_LOAN = the bank the solar loan is from; null = no bank loan
  (no amount is tracked)
NAME_CHANGE (bool, false by default)           — tick box: the consumer's name has changed
portal_stage                                   — where the application stands on the government portal; **no tick box,
  nobody sets it by hand** (the old INSPECTION_DONE tick box is gone; old records may still carry it, nothing reads
  it). Stages (`models/portal_stage.py`, JS copy `utils/portalStage.js`: change both), from the application list's
  "Status" + sub-status in brackets (`portal.status` / `portal.sub_status`, `split_status`), else the MIS "Current Status"
  + its dates: agreement (Upload Agreement — ours), installation (ours: submit the installation), inspection (DISCOM),
  subsidy_request (ours: raise it; Not Redeemed / no redeem date), subsidy_returned (ours: the portal sent it back —
  "(Return)", or an MIS return date after the redeem date), subsidy_requested (Redeemed), subsidy_verified (Pending),
  subsidy_received (Disbursed / disbursed date), other, not_on_portal (missing = not on portal). Set by every upload on the
  Portal page (see Portal page); startup
  `fill_portal_stage` fills customers without one from the stored `portal`; `import_portal.py` sets it too. Customer
  answers and overview rows carry it; Installations rows show `PortalStageBadge` (amber ours, blue DISCOM, violet
  portal, green done; hidden when not on portal — "Portal missing" says it), the Filters menu's **Portal stage** box
  (`portal_stage=<key>|ours|agreement_installation`, `portal_stage_filter`; indexed. The page **starts on "Upload
  agreement + Submit installation"** (`DEFAULT_STAGE_FILTER`); like the customer tabs, that default is ignored while
  searching, and Clear / the chip's × shows every stage) and `/installations?portal_stage=` opens on one stage
  (every customer type); Print list (+ its Excel "Portal stage" column) and the 45-day plan tag each customer.
INSTALLATION_TYPE ("Residential" / "Commercial"), PHASE ("Single Phase" / "Three Phase") — fixed lists (same
  wording as Quotations; `INSTALLATION_TYPES` / `PHASES` in `models/customer.py`, `options` on the form field),
  any other text is a 422. **Required** (REQUIRED_CUSTOMER_FIELDS; older customers may have null until edited);
  the Add form starts on Residential + Single Phase (`NEW_DEFAULTS` in `utils/customerFields.js`). Shown in the
  form's Solar System section and the customer detail view; printed only on the Customer Details sheet, top
  right ("Residential - Single Phase", opposite "Attended By:"); not on documents.
INSTALLATION_DISTRICT, INSTALLATION_CITY, DISCOM_REGISTERED_OFFICE — **required** too (form + server).
SYSTEM_COST, AGREEMENT_SYSTEM_COST             — whole rupees (int)
SOLAR_CAPACITY, SANCTIONED_CAPACITY, INVERTER_CAPACITY — kW (float); inverter capacity must be in the catalog
PANEL_WATT (int, must be in the catalog), NO_OF_PANEL (int)
CONSUMER_APP_DATE, SUBSIDY_APP_DATE            — "YYYY-MM-DD", validated
CONSUMER_APP_NO (the DISCOM's application no: 8 digits), SUBSIDY_APP_NO (subsidy portal application,
  "NP-MHSED26-…", stored upper-case; only on the Customer
  Details sheet — documents use CONSUMER_APP_NO/DATE), DISCOM_REGISTERED_OFFICE — text
PIN_CODE, ZONE, BANK_LOAN and NAME_CHANGE print only on the Customer Details sheet (a tick for NAME_CHANGE);
  DEALER_NAME prints there as "Attended By:".
INVERTER_SR_NO                                 — comma-separated text ("A1, A2, A3"); set on the customer
  form (Solar System), the Installations page (a box under the ticked Inverter Installation step) or the
  inverter's site link. **Optional for the Inverter step**, like the panel serials: the step is ticked when
  the inverter is up (site link: the two inverter photos, the serial scanned or not; Manage: anyone, box empty) and the serial is
  typed afterwards (Manage's box, or Site work review, where a missing one shows under "Needs a look"). When
  both change, Manage saves `/serials` first, then the step. Panel serial numbers are no longer collected
  (old customers may still carry PANEL_SR_NO; nothing reads it).
Derived by the server on every save (never sent by the client):
  TOTAL_PANEL_CAPACITY (W = watt × panels), INVERTER_GUARANTEE / PANEL_GUARANTEE (years, from the make's catalog warranty),
  INSTALLATION_DATE (from the Inverter / Solar Panel checklist steps),
  REGISTERED_DATE (see "Registered date" below)
installation_steps[], received_payments[] (each {amount: int rupees, date: "YYYY-MM-DD",
  mode: cash|online|cheque|null (null = saved before modes; the form demands a mode for new
  entries), date (a new row starts blank and must be filled; the server answers 422 for a new
  payment without one or a saved one losing its date — `missing_dates` in `services/receipts.py`;
  only old entries saved without a date may stay so), cheque_no, cheque_bank (required for cheque, cleared otherwise), receipt_no,
  receipt_sent_at (both server-owned, see Payment receipts); payments brought in from Tally also carry
  source "tally", tally_ref, tally {...} and may be negative — see Tally payments}; admin only),
doc_status (none/generating/complete), signing_status (none/sent/finalizing/signed/incomplete — see "Signed
status"), signing_problem (why incomplete), signed_docs_at,
signing_token, signing_token_expiry, r2_prefix, created_by, created_at, updated_at
```
- `customer_category`: every customer has one. "new" = registered on or after `NEW_FROM` = 1 April 2026
  (REGISTERED_DATE, i.e. the portal date), created in the app, or already in the app when the portal list was
  imported; "old" = added by the import and registered before 1 April 2026. Missing would count as new
  (`category_query` in `models/customer.py`). Finishing (or un-ticking) work steps never changes it. Startup
  `sync_new_from_date` (`core/database.py`) turns any "old" customer registered from 1 April 2026 "new"; a
  customer edit and the portal import do the same. Customers and Installations take `?category=new|old|on_hold` and both pages
  default to New (not on hold); a search ignores the category and looks at everyone (`search_query`: name, phone,
  consumer no, subsidy portal no, app no, and the site's city, district and DISCOM office (`PLACE_FIELDS`:
  "Chalisgaon" lists everyone whose city or DISCOM office carries it); split into words, each word must appear in one of those
  fields in any order — "Ravindra Chavan" finds "Ravindra Govind Chavan"; a number typed with
  spaces/dashes is joined into one run of digits, `search_words`; **fuzzy names**, see below). Both also take `date_from`/`date_to` on the portal
  application date (SUBSIDY_APP_DATE, indexed) and sort `registered_desc|asc` (and the older
  `portal_date_desc|asc`, no longer offered in the UI). On Installations the Progress and Money-received
  sorts break ties latest-first on the registered date (`_date_sort`), then name.
- **Days since the portal date** (`utils/portalDays.js`, `components/PortalDays.jsx`): Customers (Portal date column),
  Installations (Portal date line) and Today (the big number on every row, the portal date under it) show today −
  SUBSIDY_APP_DATE in days: green ≤ 30, amber 31–45, red > 45 (target 45 days); no portal date = "Not on portal". The
  counter never stops yet. Today no longer shows the per-stage waits ("since structure", `LATE_DAYS` red) or "Day N of
  30" (the server still sends `wait` / `late` / `day`).
- **Fuzzy search** (every search box): a misspelt name still finds the customer. Server: `search_plan` /
  `search_filter` in `services/fuzzy_search.py` (Customers, Installations, Payment Receipt window, Quotations, Today
  lookup); browser: `searchPlan` / `matchesWords` / `filterBySearch` / `fuzzyMatches` in `utils/search.js` (Today,
  Request payments, Activity, Users, Dropdown Lists, pick-boxes) — a copy: change both. **Every** letter word is matched
  both as typed (contains) and by spelling against names and places (`FUZZY_FIELDS`: name, city, district, DISCOM
  office), even when someone has it exactly ("Chaudhary" lists Chaudhari / Choudhari / Chowdhary too). Spelling =
  `normalize` (y/i, au/ou/ow/o, ai/ei/e, ksh/x, dny/gy, an "h" after a consonant, sh/s, w/v, z/j, ph/f, q/k, long
  vowels, doubled letters, a vowel at the end), endings `SUFFIXES` (-bai, -tai, -rao, -bhau, -bhai, -ben, -saheb)
  also compared on their own ("Vimbai" finds "Vimalbai"), `ALIASES` (Mohd/Md → Mohammad, Syed → Sayyad, Sk → Shaikh),
  then `allowed_edits` wrong letters on the spelling (0 up to 3, 1 for 4-6, 2 for 7+; a swap is 1) with the **first
  letter equal** (Chavan never finds Pavan; Santosh ≠ Sandesh). Words with digits are never fuzzy. The server reads the
  distinct names / places once (one `$group` aggregation within the caller's scope, kept `VOCAB_TTL` = 30 s),
  compares each distinct word once (rapidfuzz OSA, `word_matches` cached) and sends the hits back as `$in` lists, so
  filters, sorts, paging and counts are unchanged. **Exact matches come first on every page**, then those found only
  by a similar spelling, tagged "Similar spelling" (`components/SimilarBadge.jsx`; `similar` prop or `customer.similar`).
  `SearchPlan.exact` = the exact-only filter (None when spelling added nobody). Server: Customers pages through exact
  then similar (`_page_parts`, each part in the chosen sort), Installations sorts on `_similar` first, Quotations and
  Today's lookup use `page_exact_first`, Payment Receipt and Site work (sorted in Python) use `similar_ids` +
  `similar_last`; rows carry `similar: true`. Browser: `onlySimilar(text, values)` / `exactFirst(rows, isSimilar)` in
  `utils/search.js` — Today (every table, Done tables, off-list note), Request payments (cards and dealer lists),
  Users; `filterBySearch` itself returns exact rows first (Users, Dropdown Lists, Inventory & Orders, all tagged).
  Activity is a timeline: kept in time order, similar entries only tagged. Pick-boxes (`ComboBox.jsx`) list the
  options containing the text, then similar spellings under a "Similar spelling" heading ("Did you mean" when
  nothing contains it). A new search box uses these, never its own matching.
  Shared cases: `backend/tests/fuzzy_search_cases.json` (`tests/test_fuzzy_search.py`; `node
  frontend/scripts/check-search.mjs` for the JS copy) — add real misspellings there.
- **Serial number search** (`services/serial_search.py`; Customers + Installations search boxes only, users with
  `documents:manage`): `search_plan(..., serials=True)` also looks in INVERTER_SR_NO and the panel serials (`dcr.serials`,
  `site_panel_serials`, `portal.panel_serials`; not the DCR's `returned`). Any part of a serial with a digit, 5+ characters
  (6+ when digits only); O = 0, I = 1, spaces / dashes ignored; otherwise never fuzzy. Rows found so carry `serial_matches`
  [{kind, serial, source}], shown by `components/SerialMatch.jsx`. Typing a serial already on another customer is not
  warned about, by choice. Tests: `backend/tests/test_serial_search.py`.
- **Registered date** (`REGISTERED_DATE`, `registered_date()` in `models/customer.py`) = the one date every
  page sorts and counts by: SUBSIDY_APP_DATE (portal), else CONSUMER_APP_DATE, else the India day the
  customer was added (`created_day(created_at)`). Both app dates are optional on the form, so a customer
  added by hand usually shows as added today and moves to its portal date once that is typed or
  imported; imported customers always have the portal date (their created_at is only the import day).
  Stored (derived on every save, indexed with created_at) so MongoDB can sort on it — mongomock can't
  parse dates in a pipeline. Startup `sync_registered_dates` (`core/database.py`) fixes any that are
  missing or stale after writes that bypass the API. Customers and Installations default sort = `portal_date_desc` (latest
  SUBSIDY_APP_DATE first; `portal_date_asc` = oldest; customers without one last both ways — Customers' ascending one pages
  the dated ones then the blank ones, `_portal_date_asc_page`; `customers.sort.v3` / `installations.sort.v3` in localStorage); Today's "registered", Sales' sale day
  (`SALE_DATE`) and Installations' `_date_sort` all use it. Tests: `backend/tests/test_registered_date.py`. Installations also takes `missing=any|<FIELD>` (customers with
  that customer detail blank: the "Missing details" filter and the Dashboard's count); the fields checked are
  `EXPECTED_CUSTOMER_FIELDS` in `models/customer.py` (not email, bank loan, name change, inverter serial,
  agreement cost or derived ones). There is no per-row "N missing" badge and no Missing sort any more (a
  sent `missing_desc` is answered as `registered_desc`, `RETIRED_SORTS`). Rows also carry `BANK_LOAN` / `NAME_CHANGE` and show a
  "Bank loan" (bank in the tooltip) / "Name change" badge beside the name; `flag=bank_loan|name_change`
  (`FLAG_QUERIES` in `routers/installations.py`; the Filters menu's Name change box) lists only those customers. The menu's
  **Bank loan** box lists every bank with its number of customers ("State Bank of India (20)", most first) + Any bank / No bank
  loan: `bank=any|none|<bank name>` (case ignored); `banks=true` adds the counts (`banks: {none, list}`), which follow every
  other filter, status too, so a bank's count = the rows picking it shows. Sales, Request payments and the Dashboard look
  only at "new" customers not on hold (the Dashboard asks the overview for `category=new`) (`NEW_NOT_ON_HOLD` in `models/customer.py`): every "old" one, imported
  or turned old by finishing the work, is left out.
- **Installations page layout** (`pages/InstallationsPage.jsx`): New / Old / On hold / All tabs, search, a
  **Filters** menu (dealer, step still pending, payment, missing details, portal dates; its button shows how many
  are in use) and Sort on one bar; under it a status strip (All / Not started / In progress / RTS & subsidy / Completed with
  counts; RTS & subsidy = RTS upload or net meter ticked but not everything done (`RTS_STATUS_STEPS` /
  `compute_overall_status`, the pipeline's `_status`), so In progress holds only work still up to RTS. Sort "Money
  received" = ₹ received, most first — steps never move it; the retired `money_ahead` is answered with it) and the
  menu's filters as removable chips. One short row per customer, in columns that line up
  (fixed widths for the progress and Manage): name + Old/On hold + "N missing" (opens the customer form),
  phone · consumer no, an equipment line ("Inverter UTL 3 kW | Panels WAAREE 6 × 550 W", `EquipmentLine`; "not set"
  when blank), then one small box per step under them (`StepChips`: checklist order, the step's short
  code, green = done, amber = pending but assigned to a worker — the step's Today job has a
  `today_assign` worker, rows' pending steps carry `assigned_to` (`_row_steps`) — red = pending, hover = name / date / who
  / assigned to; the 45-day plan's step boxes use the same three colours); Dealer · site (city, portal date; from xl, below
  that on the name's second line; the name wraps, never cut off); "done/total done" + "Next: <first pending step>"
  under it (the column is 150 px); payment (received / total, bar, due) for
  `payments:list`. Rows per page 10/20/50, 20 by default (`installations.limit`). On phones each row is a card.
- **Manage window** (`components/InstallationModal.jsx`, opened from Installations, Today, Request payments,
  Activity and the Payment Receipt window): fixed height; header = progress ring, name, call link, consumer no,
  city, dealer, equipment (from the row that opened it, else `receipt_customer`), installation date. Left: the
  checklist in stages (`STAGES`: Site work, Office, Net meter & subsidy; an unknown step lands in Other), one
  compact row per step with date / Done by / Save on the same line; right: the Payment card and On hold. Each
  side scrolls on its own; on phones they are two tabs. The footer names the steps not saved yet. A step the app
  ticked carries a badge under its name, like "From Tally" on payments (`SourceBadge`, from the step's `source`):
  **From site link** / **From signing** / **From DCR upload** / **From release order** / **From portal MIS** / **From portal · date awaited** (hover: when, and why); unticking one asks first
  (`okToUntick`, danger popup naming the step and who did it). Manage's own ticks have no badge.
- **Both Installations prints are pages of their own** (`/print/installations`, `/print/45-day-plan`; `installations:print`, no
  Layout; `pages/InstallationPrintPage.jsx`, addresses in `utils/printLinks.js`): the buttons are links that open a new tab
  (`rel="noopener"`), and that tab loads its own data, then writes the report over its whole page (so no app styles or night mode).
  Never draw a report with live controls into a blank window from another tab: its event handlers die when the opener is
  reloaded or closed (the plan's filters did). The list's filters travel after the `#` (never sent to a server: a search can be a
  name or phone). Toolbar: "Updated <time>" + **Refresh** (loads the latest data); a refresh keeps the plan's filters, Dealer and Type
  too (`sessionStorage` `plan45.tab`, this tab only). After a sign-out the tab goes to the login page.
- `GET /api/installations/overview` answers summary, total and rows from ONE aggregation (`$facet`;
  Print's `all=true` rows run separately to stay under the 16 MB document limit). The summary counts
  follow every filter except `status` (the status strip splits the filtered list by status; clicking one
  sets the status filter). `summary=false` /
  `meta=false` leave out the counts / the step list + missing-field options: the page asks for the
  counts only when a filter other than status changes or a change was saved, and for the step
  list once; Print (`utils/printInstallations.js`) has a City column and, beside its Print button, **Download Excel**: the same rows as a real .xlsx built in the browser (`utils/xlsx.js`, a small one-sheet writer on fflate, loaded on demand; money as numbers with Indian grouping, header frozen with filter arrows, totals row); `rows=false` = counts only (Dashboard). **45-day plan** (the only other button beside Print, same
  `installations:print`; `utils/printFortyFiveDayPlan.js`; Pending by dealer, the 45-day list, 45-day plan by dealer and
  the Portal missing plan were folded into it): one call `all=true&category=new` (+ `category=on_hold`
  for admins), then its tab shows a **filter bar** that redraws
  the report in the browser, no new request (`planItems` → `filterPlan` → `planReportHtml`; `planChoices` counts each
  picker's options under the other filters): **Portal** On portal (default, `portal_found`) / Portal missing / On hold / All
  (each customer is one `kindOf`: found / missing / hold; with All the portal-missing customers follow in a "Portal missing"
  table and the on-hold ones last in an "On hold" table, a sub-heading per group; on-hold customers, on the portal or not,
  are never counted in the 45-day numbers, tiles or totals — a separate "not counted" line); **Dealer** All / one
  (starts on the page's Dealer filter; "Dealer not set" = `NO_DEALER`); **Bank loan** All / any bank / no bank loan /
  one bank (`BANK_LOAN`, case ignored); **Type** All / Residential / Commercial (`INSTALLATION_TYPE`, `typeOf`: blank
  counts as Residential, also in the row's R/C tag; never remembered, always opens on All); **Portal stage** Upload agreement + Submit installation (the default; with any Portal
  choice but On portal it switches to All, `stageForPortal`) / All / Our move on the portal (any) / one stage
  (`portal_stage`, `stageMatch`; only the stages someone is at are offered, each counted); **View** Groups (default) / List (one table, most days first) /
  **Priority (30+ days)** (the priority sheet: only customers more than `PRIORITY_DAYS` days past the portal date (30 by default; the **Priority days** box in the filter bar, shown with the Priority / Collect views, sets any 1–200 and is remembered with the other filters as `priorityDays`),
  never on hold or without a portal date; laid out like Groups — page 1 one line per group, then a table per group, most
  days first, with a Dealer column, an empty "Action / remarks" column, a total row and a "Portal missing" tag under All; with
  the **Each dealer on own pages** tick, page 1 is one line per dealer (mobile, 30+, past 45, 31–45, most days, money) and each
  dealer gets own pages, one table with a sub-heading per group; dealers ordered by most past 45 days, then most 30+
  (`priorityByDealer`); shared layout `sheetSummaryRows` / `sheetSections`; Portal = On hold shows a note; with money, a row still under ₹1 lakh paid
  carries an "Under ₹1L paid" badge) / **Collect payment (15+ days)** (only for `payments:list`, `MONEY_VIEWS`: the same
  layout over customers more than `COLLECT_DAYS` = 15 days past the portal date who have received less than
  `COLLECT_TARGET` = ₹1,00,000, or less than SYSTEM_COST when it is smaller (`collectTarget` / `toCollect`; no cost = ₹1 lakh and
  a "Cost not set" badge), never on hold or without a portal date; a "To collect" column and a "Collected / remarks" column;
  with the tick, dealers ordered by most to collect (`collectByDealer`); a customer also past 30 days stays on both sheets, marked
  "Also 30+ (priority)") / **Work plan (by payment)** (`payments:list` too: what can be done today with the money in;
  `WORK_JOBS` Structure (structure not up) from ₹25,000 received, Wiring & inverter (structure up, either not done) from
  ₹50,000, Panels (structure up, panels not in) from ₹75,000, each bar capped at the **own share** = SYSTEM_COST − subsidy
  (`ownShare` / `jobBar` / `needMore`; the subsidy comes after the work; overview rows carry `subsidy` + `subsidy_source`
  from `customer_subsidy_info` for payments users, the projection reads `portal.subsidy_amount`); a customer is on every
  list whose job is open (`workPlan`); ready rows "Own share paid" first, then most days; under each list "Waiting for
  money" with "Needs ₹X more"; same rows as the plan + an Own share column (subsidy portal / est. by kW / commercial) and
  an empty "Assigned to / date" column; page 1 one line per job; never on hold);
  **Each dealer on own pages** (tick): page 1 = one line per dealer (customers per group, past 45 / 39–45 / under 39
  days, Portal missing / On hold with All, money for `payments:list`), then each dealer on pages of their own
  (`<section class="dealer" data-dealer>`, mobile from the dealer list, tiles, only the groups they have, no Dealer
  column). Title follows the filters ("45-day plan · Portal missing · Om Traders · Bank loan: SBI · Commercial"). Portal,
  Bank loan, Portal stage, View and the tick are remembered per device (`localStorage` `plan45.filters`). Who is listed: new customers only (old never,
  on hold too), work up to the net meter not finished and Subsidy Received not ticked (subsidy in = off), in 5 groups (`planGroupId`: any paperwork step ticked (`PAPER_JOBS`: Docs, DCR, RTS, net meter),
  whatever the site work, or panels **and** inverter done = 1 Documents started, or panels & inverter done; only one of
  them done = 2 One site job left, whatever wiring / structure say, since papers can start then; neither = by how many of
  Structure / Wiring / Inverter / Panels (`SITE_JOBS`) are left, none done = Not started last; "Left:" always names what is
  pending), each most days since the portal date first
  (target 45, green/amber/red like `portalDays.js`); no portal date = no day count, last, oldest `REGISTERED_DATE`
  first, "Registered <date>". Page 1 (not split): counts per group (+ a No portal date column unless On portal;
  money for `payments:list`) and panels / inverters still to install per make + size over what is shown
  (`stillToInstall`: structure up vs all listed). Rows: name, name change, On hold (who / when / why), inspection,
  phone · consumer no · NP application no (`SUBSIDY_APP_NO`), city - DISCOM office, "Bank loan: <bank>", one box per step, "Left:" line;
  inverter "UTL 3 kW" / panels "Waaree 550×6" each To install / ✓ Installed; dealer, kW + R/C (`INSTALLATION_TYPE`),
  portal date + due date, days, Total / Received / Subsidy left / Balance (`payments:list`;
  `moneyLeft`: Balance = total − received − subsidy, in rows, tiles and summaries). The plan's subsidy (`subsidyOf`, Work plan
  too) = the portal's amount, else ₹0 Commercial, else its own kW rule `subsidyByKw`: ₹30,000/kW up to 2 kW, flat ₹60,000 from
  2 to under 3 kW, ₹78,000 from 3 kW — on purpose not `subsidy_for_kw`.
  Each group's table (and the List / Portal missing / On hold tables) ends in a total row (`totalRow`: customers, inverters, panels, kW, the
  four money columns); page 1 has the same money totals per group. Row `steps` carry only
  key/status/date/who — labels come from the step list. The window has a phone viewport (filter bar wraps and isn't
  pinned there; each section scrolls sideways). `node frontend/scripts/check-plan-filters.mjs` checks the filters and
  every combination's customers. Overview rows carry `SOLAR_CAPACITY` and `REGISTERED_DATE` for it. Customer endpoints read only the fields they use (projections;
  the Customers list leaves out portal/loan/history, steps and payments). Tests:
  `test_installations_overview.py`, `test_projections.py`.
- **In portal / Portal missing** (`portal_found`, bool): is the customer on the government portal's application list?
  Set for every customer by each MIS upload on the Portal page (matched by consumer no, then portal app no), or by
  `python scripts/mark_portal_found.py --file <list.xlsx|MIS.csv> [--dry-run]` (consumer-number digits only; takes a
  `db_backup` first, asks for MARK). Missing field = missing (`PORTAL_QUERIES` in
  `models/customer.py`). Customers and Installations take `?portal=found|missing` and show a badge on every row
  (`components/PortalBadge.jsx`, labels in `utils/portal.js`). The Today page gets `portal_found` per customer
  (`person` in `routers/today.py`), shows the badge on every row and filters in the browser (a "Portal" box beside
  District / Dealer; off while searching, like them). Tests: `backend/tests/test_portal_found.py`.
- **On hold** (admin only — `customers:hold`): the last section of Manage, and the Hold button on
  the Today page's worker lists. "Put on hold…" → optional reason → Confirm sets
  `on_hold: {since, by, by_name, reason}`; allowed at any stage. "Take off hold" (Manage only)
  removes the field.
  A separate field, not a `customer_category` value, because ticking steps rewrites the category.
  On the Installations overview `category=new|old` leaves on-hold customers out, `category=on_hold`
  lists them (403 for non-admins), All/search show everyone with an "On hold" badge (who/why only
  for admins). Every Installations row also shows "Dealer: … | Type: New / Old / On hold"
  (`TypeTag`; rows carry `customer_category`, missing = new). On-hold customers don't count on Inventory & Orders. The Customers page follows the
  same rule as Installations (`GET /api/customers?category=new|old|on_hold`: New / Old leave them out,
  On hold is admin-only, All/search show them with an "On hold" badge; list rows carry `on_hold` (bool) and,
  for admins, `hold`). Sales and Request payments leave on-hold customers out. `PUT /api/installations/{id}/hold` `{on_hold, reason?}`. Tests: `backend/tests/test_on_hold.py`.
- **"Done by" per task** (Installations → Manage): no worker categories — anyone may do any site job.
  Everything comes from the Workers dropdown list (`services/workers.worker_roster` → `roster_from` → a
  `Roster`: `site` names + `office` step → names, A–Z). Site work (`SITE_WORK_STEPS` in `models/installation.py`:
  structure, colour, grouting, the Wiring & Electrical group, inverter, panels, net meter) offers every active
  worker without office tasks. An office step (Documents Ready (`document_upload`, before DCR and RTS in the
  checklist); DCR Ready and RTS Upload) offers only the workers whose `tasks` cover it, and those workers stay off
  the site lists. Steps carry `workers` (`merge_steps(stored, roster)`; only the answers that show the checklist
  pass it). A step with nobody (Subsidy Received, or an office step no worker is set to do) has no "Done by": the
  form hides it and sends none. The server answers 422 for a name not on
  the list (`check_performed_by`), except the name already saved (kept from before).
  Tests: `backend/tests/test_installation_groups.py`.
  The Workers list is kept in memory for 60 s (`services/workers.py`, `forget_workers()` on every catalog
  add/change), so step saves and Manage / Today loads don't re-read it.
- **Work and payment dates** (step / group completed dates, payment dates): not in the future (India's
  today) and not before `EARLIEST_WORK_DAY` = 2020-01-01 (`check_work_day` in `models/installation.py`,
  `bad_payment_date` in `services/receipts.py`; 422 otherwise). A date unchanged from the saved one may
  stay, so old records can be re-saved. The browser uses the same rule (`utils/workDay.js`: min/max on the
  date boxes, checked before Save). Tests: `backend/tests/test_work_dates.py`.
- Portal import (`backend/scripts/import_portal.py run --file ... --as <admin> [--dry-run]`, `undo --batch`):
  reads either portal file, told apart by its columns: the application list (`My_Applications_List.xlsx`,
  real mobiles) or the MIS export (`Vendor_My_Applications_List_*.csv`, `app/services/portal_mis.py`, re-exported as `scripts/portal_mis.py`; mobile/email
  masked, never read). Matches by consumer-number digits (stored numbers may carry a suffix like "-U2"),
  portal application no (SUBSIDY_APP_NO) or mobile; only fills empty fields on matches (the MIS adds
  address, SANCTIONED_CAPACITY = proposed kW, panel make/watt/count, inverter make/kW, BANK_LOAN for active
  loans only; never SOLAR_CAPACITY on a match), gives done-but-undated steps the portal's date (Inverter +
  Panels ← installation date, Net Meter ← inspection date, Subsidy Received ← disbursed date; never ticks or
  un-ticks a step), adds missing makes/watts/kW to the dropdowns (makes with 30/10 YEAR warranty), takes a
  full `db_backup` first, and writes a report to `backups/` (Data problems sheet = fix by hand). Imported
  customers carry `import_batch`; every portal customer carries `portal` (MIS: every portal date, status,
  registration no, installed/existing kW, `subsidy_amount`, `panel_lines`, `panel_serials`) and `loan` (all
  loan fields; loan money is never added to received_payments). `portal`, `loan`, `import_history` are
  never sent to the browser. The edit form lets an imported customer keep required fields it never had; any other customer may keep only a blank Aadhaar (`EDIT_MAY_STAY_BLANK`; every other required field must be filled on edit; a new customer needs them all)
  (`missing_required_fields(..., current=)`). Old customers get the first 14 steps done; Subsidy
  Received only when the portal says Disbursed. Tests: `backend/tests/test_import_portal.py`,
  `backend/tests/test_import_mis.py`.
- Blank values are stored as `null`, never `""`.
- Meter details (testing date, receipt no., generation meter make/no.) are no longer collected —
  the Meter Testing Letter was retired. Old customers may still carry those keys; nothing reads them.
- **Inventory & Orders** tab on the Today page (admin, `inventory:manage`;
  `components/today/InventoryOrdersTab.jsx`, `GET /api/inventory/orders` → `build_orders` in
  `routers/inventory.py`; `models/inventory.py`). **No stock is kept** (no stock entry, no in-stock or
  to-order numbers; the old `inventory` collection and `PUT /inventory/stock` are gone/unused). It lists
  only what is **required**: panels / inverters for customers (not on hold) whose **structure is done**
  and whose panels / inverter step isn't — payments play no part. Marking the step done (Today or
  Installations) takes the customer and their units off. Shows figures (panels required, inverters
  required, customers waiting, make not set), Required now per make/size in a side panel (tap a line to
  filter; "Copy order list" copies it as text), and Who needs what (longest waiting first; search, line,
  7+/14+ days and "Make not set" filters, all in the browser; a name opens Manage). For `payments:manage` users
  (`show_money`) each customer also carries `pay` (`money()`: total, received, balance, subsidy, `own_due` = own
  share − received) shown as a Payment column, with an "Own share due" filter; it never changes who is listed. `DEMAND_QUERY` does that filtering in MongoDB (not on hold,
  structure done, panels or inverter not done), so only the waiting customers are read (~35, not ~780);
  `build_orders` still makes the final call. Tests: `backend/tests/test_inventory_orders.py`.
- **Portal page** (`/portal`, admin only — `subsidy:check`; Money group; `pages/PortalPage.jsx`; `/subsidy-check` redirects to
  its Subsidy tab; server `routers/subsidy_check.py`, still `/api/subsidy-check`). The admin uploads **both portal files in
  one upload** (`files`, either order, told apart by their columns, `read_portal_file`): the **application list**
  (`My_Applications_List.xlsx`, `read_list`: its Status is up to date and says Return / Redeemed / Disbursed; the MIS lags
  for customers who just moved and hides subsidy returns) and the **MIS export** (.csv: dates, subsidy amounts, loans).
  `combine` joins them per application: status + sub-status from the list (`portal.mis_status` = the MIS's), everything
  else from the MIS. Either alone works: the list alone updates stages, keeps the stored dates / loan and checks no
  subsidy (`subsidy_checked: false`, the Subsidy tab asks for the MIS); the MIS alone clears `sub_status` and works as
  before (the page tags "MIS only" / "List only"). One upload feeds both tabs (remembered per device, `localStorage` `portal.tab`; `?tab=`) and is one record in
  `subsidy_checks` (Past uploads, `GET /api/subsidy-check`, 30). Lines are matched like the portal import (`match` in
  `services/subsidy_check.py`: consumer-number digits, then SUBSIDY_APP_NO; a second line for a customer is left out).
  **Approval first**: an upload saves **nothing** on customers. `sync` works the changes out and the check keeps them as
  `pending` (+ `applied` ids). The Status tab lists the stage moves and **Missing on portal** (`status.missing`: on the portal
  before, neither consumer no nor application no in either file now), each row ticked by default; **Approve and save N**
  (`POST /api/subsidy-check/{id}/apply-status {customer_ids, details}`) writes only the ticked ones (+ the plain date / loan
  refreshes that move nobody, one checkbox). Only the newest upload can be approved (409); a missing customer becomes not
  found / not on portal; no dates or badges for removals. Activity `portal_status_applied`.
  Approving with missing customers ticked always asks first, naming them (`MissingConfirmBody`). `status.missing_caution` =
  why that list may be wrong, its rows then start unticked: `mis_only` (no application list; the MIS lags) or `many`
  (≥ `MANY_MISSING` = 20 and ≥ 10% of those on the portal: likely a filtered export). An application still in the MIS but not in
  the list is "Needs a look" (`not_in_list`), not missing. **How the file matched** (`components/portal/MatchSummary.jsx`;
  `status.match` counts + `match_lists`, from `match_all`): file lines = matched (by consumer no / by application no only) +
  second application of the same customer + not in the app; customers = matched + missing now + marked missing before + never on
  the portal. Every line and customer is in exactly one.
  **Status tab** (`components/portal/PortalStatusTab.jsx`; `services/portal_status.py`, pure `sync`): once approved it writes on
  each ticked customer, **only where something changed** (one `bulk_write`), `portal` (the line merged over the stored one,
  `portal_mis.merge_portal`), `loan` (`portal_mis.loan_doc`), `portal_found` and `portal_stage`; customers the file doesn't
  list become not found / not on portal. Nothing else (no customer detail, no step). Saved on the check as `status`:
  `counts` per stage (tiles link to Installations), `moves` (stage changes against what was stored, grouped from → to,
  forward first, `back` = earlier stage or off the list, each with the stage's portal date), `todo` ("Do on the portal":
  agreement / installation / subsidy_request, waiting longest first, with what is done here — "Panels in …"), `look`
  (`installed_here`: panels in but the portal before installation; `net_meter_here`: net meter in, portal still at
  inspection; inspection / subsidy returned; portal lines not in the app; `mis_behind`: the MIS status ≠ the list's, its
  dates aren't in yet; the list's `reverification` / `duplicate` flags), `summary`. "Do on the portal" also has Subsidy
  returned (with the portal's comment). **Subsidy tab** (`components/portal/SubsidyTab.jsx`), the
  daily check in three lists; `compare` sorts each line: **1 new** (the MIS has a Subsidy Disbursed Date, Subsidy Received
  not ticked here; grouped by that date, newest first), **2 awaited** (the application list says "(Disbursed)" but the MIS,
  which lags some days, has no date yet), **3 coming** ("Subsidy Disbursal" / verified, no money yet: looked up on the portal
  by hand, longest waiting first, **Came** / **Not yet**), plus **already** (counted) and **look** (`not_in_app`,
  `not_disbursed` = ticked here but no portal disbursal, `date_differs`, `date_overdue`). **Mark**
  (`POST /api/subsidy-check/{id}/mark` `{customer_ids}`, only ids on that check's lists) ticks Subsidy Received through
  `work_steps.tick`, never over a done step: list 1 with the portal's date, `source: "portal"` (Manage badge "From portal
  MIS"), "Done by" = `PORTAL_MIS_BY` "Portal MIS" (`fixed_by`, not checked against Workers), and sets `portal.subsidy_amount` /
  `portal.subsidy_disbursed_on` (Request payments reads the amount); lists 2 and 3 (newest upload only, 409) with today's
  date, "Done by" "Portal", `source: "portal_check"` (= `AWAITED_SOURCE`, badge "From portal · date awaited"). **The next
  upload whose MIS has the date fills it in by itself** (`_fill_dates` → `work_steps.portal_date`; the check's `dated`), the
  one thing an upload writes on customers; a date corrected in Manage meanwhile is kept. No date `DATE_OVERDUE_DAYS` = 10 days
  after the tick = `date_overdue`. **Not yet** (`POST .../not-yet` `{customer_id, on}`) stores `subsidy_not_yet` {at, by (id)} on
  the customer (internal), so "Checked today" outlives a new upload; activity `subsidy_not_yet`. `ticked` on the lists follows
  the step as it is now. **Share day-wise sheet** (`components/portal/SubsidySheetModal.jsx`, `utils/subsidySheet.js`; needs
  `payments:manage` too): `GET /api/subsidy-check/received?date_from&date_to&by=portal|ticked` = whose subsidy came in, grouped
  by the subsidy's date, with the portal's amount (never an estimate: "Not known") and the balance they owe us
  (`payment_info`; "Cost not set"), day and period totals. Periods: Ticked today (default; by `ticked_at`, India's day, which a
  later date fill-in keeps, since the portal runs days behind), Today, Last 7 days, Custom (≤ 1 year), and a dealer filter in
  the browser. Drawn in the browser as one JPG (up to `IMAGE_MAX_ROWS` = 60 customers) or an A4 PDF of the same drawing;
  phones open the share menu, computers copy / save. On-hold customers start unticked. The page opens on the latest upload. Activity
  `subsidy_check_uploaded` (with the status summary), `subsidy_check_marked`. Tests: `backend/tests/test_subsidy_check.py`,
  `backend/tests/test_portal_status.py`.
- **Request payments page** (`/payments`, admin only — `payments:manage`; `pages/PaymentsPage.jsx`,
  `GET /api/payments/due` in `routers/payments.py`). `payment_due()` in `models/installation.py` puts each
  customer in one stage: **before_panels** (Solar Structure done, or Solar Wiring if structure was never ticked; panels not) and **installed** (panels done) owe
  their own share `SYSTEM_COST − subsidy − received`; **balance** (Subsidy Received done, or panels done with
  the own share fully paid — `subsidy_pending: true`, the subsidy part is still owed even though nobody ticked
  Subsidy Received) owes `SYSTEM_COST − received`. Subsidy = `customer_subsidy()` (`customer_subsidy_info()` also says where it came from:
  `subsidy_source` portal / kw / commercial, shown on the page and the printout): the portal's `portal.subsidy_amount`
  (MIS import) when present, else ₹0 for a Commercial `INSTALLATION_TYPE`, else `subsidy_for_kw(SOLAR_CAPACITY)`
  (every caller reads `INSTALLATION_TYPE` with it; a re-import whose file leaves the amount blank keeps the stored one,
  `merge_portal` / `KEEP_WHEN_BLANK` in `scripts/import_portal.py`) = ₹30,000/kW up to 2 kW
  + ₹18,000/kW from 2 to 3 kW, max ₹78,000 (1 kW 30k, 2 kW 60k, 3 kW+ 78k). The Today page uses it too. Left out:
  customers on hold and every "old" customer (`NEW_NOT_ON_HOLD`, same rule as Sales). **Every** other customer is
  returned (`payment_row` in `routers/payments.py`), started or not, each in exactly one of five cards
  (`PAYMENT_CARDS`, the row's `stage`), so a month's cards add up to its registrations: **not_started** (no
  structure / wiring / panels / subsidy ticked; advance payments show), the three money stages above, and
  **paid_up** (work started, `payment_due` is None: fully paid, or own share paid before the panels). Rows carry
  `work` (not_started/structure/panels/subsidy), `cost_set`, `total`, `received`, `balance` (total − received,
  null without a cost), `due` (0 outside stages 1–3). A customer without SYSTEM_COST sits in the card of their
  work (not_started, or the stage that work reaches) with nothing due. **All** = all five cards, with a summary
  line (customers, sale value, received, balance, due now) over what is shown. Each row carries `registered`; the page filters by
  registered month (April 2026 → the current month, with counts = registrations; a remembered month before April 2026 is dropped) or a custom date range in the browser (remembered in `localStorage`
  `payments.period`), and the cards / dealers follow it. **Cost not set** (a red card, not one of the five) lists every
  customer of the period with `cost_set: false`, started or not, with a dealer pick-box (`ComboBox`, active dealers only) + a ₹ box + Save
  (`PUT /api/customers/{id}` with whichever of `DEALER_NAME` / `SYSTEM_COST` was filled in; either alone is fine).
  Once the cost is saved they leave that list. The dealer message and the dealer's stage / due columns count only
  customers who owe now (stages 1–3); `dealers` lists every dealer with a customer (zeros when nobody owes). A **search box** (header) filters in the browser with the
  Today page's rules (`utils/search.js`) over name, phone, consumer no, `subsidy_app_no`, `app_no` (rows carry
  them) and dealer; while searching the month filter is off (search looks at every month), stage cards, dealer
  totals and the dealer message follow the matches, every matching dealer opens, and an empty stage offers
  "Found in: <other stages>". The page shows stage totals, a dealer-wise list (per-stage amounts,
  total, customers with call / open installation) and builds one WhatsApp message per dealer (all stages or
  one) sent to the dealer's mobile from the dealer list. **Print** (header; `utils/printRequestPayments.js`) prints
  exactly what is shown (period or search, card, dealer): `GET /api/payments/due?details=true` adds per row the city,
  inverter / panels and every payment (`payment_details`: date, mode, cheque, receipt no, Tally voucher; by date).
  Page 1 = tiles, one line per card and per dealer; then each dealer on pages of their own (most due first): customer,
  system, stage + since + subsidy (portal / by kW / commercial), payments by date, Total / Received / Balance / Due now,
  a blank Collected / remarks box and signature lines; the window's Show picker prints one dealer.
  Tests: `backend/tests/test_payment_due.py`.
- **Dealer WhatsApp** (`/dealer-updates`, admin only — `dealer_updates:manage`; Money group; `pages/DealerUpdatesPage.jsx`,
  `routers/dealer_updates.py`): every morning each dealer gets **one WhatsApp message** (MSG91 template, Marathi,
  `services/whatsapp.py`) with a PDF of their customers. Who is on it (`services/dealer_update.py`, pure): new customers
  not on hold **and on the portal** (`portal_found`; `LISTED` in `dealer_update_send.py`, both reports) with a dealer, panels not reached and Subsidy Received not done, in two sections —
  **Panels pending** (structure reached, i.e. structure / wiring / later ticked) then **Not started** — each oldest
  portal date first (no portal date last). Columns: customer · village · mobile (tags Inverter done/pending, Bank loan), system, days since the portal date (red > 30, amber 15-30), received, subsidy pending
  (`customer_subsidy`, like the 45-day plan's Subsidy left), **to collect = own share
  (SYSTEM_COST − `customer_subsidy`) − received** ("Cost not set" without a cost). The PDF (`dealer_update_pdf.py`,
  PyMuPDF Story, English, "Rs.", A4; pages are packed by `_pages`, not by Story, which cut rows in half: each list
  is measured as one table (`element_positions`), split only between rows, its title kept with the header and first
  row, and "(continued)" + the column header repeated on the next page) goes to R2 `whatsapp/dealer-updates/<day>/` and is sent as a
  7-day link. Template variables (`message_values`): dealer, DD-MM-YYYY, panels count, panels amount, not-started count,
  not-started amount, count over 30 days. Settings in `app_meta` `dealer_updates` {paused (new setups start paused),
  template (default `dealer_daily_update`), language `mr`}. **Once a day per dealer**: the morning send claims
  `dealer_update_sends.daily_key` = "<day>:<dealer>" (unique) before sending; a failed one (or a "sending" older than
  15 min) can be tried again; dealers without a 10-digit mobile in the Dealer list are skipped and listed. Morning timer:
  `.github/workflows/dealer-updates.yml` (9:15 IST) → `POST /api/dealer-updates/daily` with `X-Digest-Key` (DIGEST_KEY;
  does nothing while paused). The page: per dealer counts / amounts / last send + PDF (preview link), Test (to the
  typed test number, remembered `dealerUpdates.testTo`), Send; Send to all now (= the morning run, ignores pause);
  Pause / Start; template name; Delivery status (MSG91 report → sent / delivered / read / failed). Activity
  `dealer_update_sent`, `dealer_updates_sent`, `dealer_update_settings`. Sample PDF for the template (made-up data):
  `python scripts/dealer_update_sample.py --out sample.pdf`; MSG91 check / trial send: `scripts/whatsapp_test.py`.
  Env `MSG91_AUTHKEY`, `MSG91_WHATSAPP_NUMBER`. Tests: `backend/tests/test_dealer_updates.py`, `test_whatsapp.py`.
  **Two reports** (`REPORTS` in `dealer_update_send.py`; `report` = payment | agreement on every call, default payment; the
  page switches with tabs, remembered `dealerUpdates.report`), each with its own template, pause switch (`app_meta`
  `dealer_updates` / `dealer_updates_agreement`), daily key (`<day>:<dealer>` / `<day>:agreement:<dealer>`) and run
  record; send records carry `report` (missing = payment); `/daily` runs every report not paused. **Agreement pending**
  (`services/dealer_agreement.py`, pure; PDF `agreement_pdf`): new customers not on hold at `portal_stage` "agreement"
  (the new portal rule removes applications whose agreement isn't uploaded in time), no minimum days, one list (what a
  dealer already sent is not tracked: they confirm with the office; a customer leaves once the portal stage moves on),
  in two sections — **1. Work started** (any site step done, or the structure proven by a later step; "Done: Structure,
  Inverter" under the name: signatures needed today) then **2. Work not started** — each most days since the portal date first (red > 30, amber 15-30); a red box tells the dealer what to do (Aadhaar copy
  front + back, signature on white paper, send to the office, follow up until uploaded) and an empty "Sent on (date)" column. Template `dealer_agreement_pending`, 5 variables: dealer, date, customers pending,
  of them work started, work not started. A dealer with nobody on the list gets no message (`wanted`). Sample:
  `python scripts/dealer_update_sample.py --report agreement --out sample.pdf`.
- **Today page** (`/today`, admin only — `today:view`; give it to another role in `permissions.py` to open it up; `pages/TodayPage.jsx`, `GET /api/today` in
  `routers/today.py`, pure logic in `build_today`). Every customer not on hold, not one the portal import
  added as already installed (`TODAY_QUERY`: `import_batch` + net meter done by "Portal import") and without
  Subsidy Received lands on each job list it can be worked on now: Structure (nothing
  done) → Cement grouting / Colour / Wiring & inverter (one list; all once the structure is up; no stock is
  checked) → Panels (structure
  up; wiring/inverter not needed first) → Office (panels done; one button each for Documents ready, DCR ready, RTS uploaded, in any order;
  the row stays until all three are done) → Net meter (all three office steps done;
  wiring team or anyone) → Subsidy follow-up (net meter done). Grouting/colour/wiring/inverter never block panels, only warn.
  Panels has its own list: everyone with the structure up and panels not in; ready once their own share
  (SYSTEM_COST − subsidy) is fully received — otherwise "Not ready" with what is missing. Not-ready rows
  are never locked: they can still be assigned. Waits turn red after `LATE_DAYS` (7 site/office, 14 net meter, 60 subsidy); Stuck =
  work started, no step done in more than `STUCK_DAYS` = 10 days, net meter not in; "Day N of 30" counts
  from the structure (`TARGET_DAYS`). (No Order today / Collect before panels cards any more: ordering is
  the Inventory & Orders tab, collecting is Request payments.) Without
  `payments:manage` no amounts are sent ("Waiting for office to clear payment"). Each customer carries
  `left` (`work_left`: the work still to do before the subsidy, wiring group as one), shown as a "Left:"
  line on every row (from `work_rules`: proven-but-unticked steps show "Not ticked in Manage: …"). **No Mark
  done**: a row leaves its list once the step is ticked (site link, signing, DCR upload, or Manage). The board
  reloads when the page comes back on screen and every 2 min. After a hold or an edit only that
  customer is refreshed: `GET /api/today/customer/{id}` (`customer_slice`) returns their rows with
  their position in each list and the page splices them in (`applySlice` in `TodayPage.jsx`).
  Manage reloads the whole board. Tests: `backend/tests/test_today.py`.
- **Today page layout**: two tabs, Today and Inventory & Orders (the second only with `inventory:manage`;
  remembered per device in `localStorage` `today.view`). The old Plan / Team's day / How it went tabs, their
  `/api/today/plan*` + `/review` endpoints and `models/work_plan.py` were removed; old `plan_items`
  documents are left in the database, unused); no town grouping. Jobs with workers (`JOB_WORKER_STEP` in `routers/today.py`:
  structure, grouting, colour, **Wiring & inverter** (job `wiring`: one list, one assignment for the wiring group and the
  inverter, kept until both are done; Manage's inverter step uses the same box — `STEP_JOB`; old `today_assign.inverter`
  values are folded into it at startup, `merge_inverter_assignments`), panels, net meter (every worker), and two on Office papers:
  `office` = Documents ready and `dcr_rts` = DCR ready + RTS upload together, each offered to the workers set to do
  that task (a task nobody does is left out of `workers`: no Assign box). An Office papers
  row has an Assign box + Send for each part (`ASSIGN_JOBS` in `TodayPage.jsx`) and stays one flat list with no Hold) — the site jobs
  (and net meter) are split into **Assigned** (on top, open at first: rows with a worker assigned for that
  job, grouped by worker; assigning moves a row there at once, un-assigning moves it back, ticking the step
  takes it off), **Payment received** (any
  payment > ₹0, most received first, ties newest registered first) and **No payment** (newest
  registered first; registered = the registered date, see above); the last two start folded (`splitByPayment` in `TodayPage.jsx`).
  Screen: one filter bar (search, District, Dealer, Sort select; a filter in use is tinted amber, Clear resets
  them), the lists on the left (grouped Site work / After installation / Needs attention; number = ready now,
  amber "+N" = not ready; a sideways strip of pills on phones, kept scrolled to the chosen one), the chosen list
  on the right (rule line, a "Send each worker their list" strip, foldable tables). Rows: name (opens Manage) ·
  kW · dealer, phone · consumer no · equipment, then chips and "Left:"; days waited; actions Assign box, Mark
  done, and icon buttons Send (WhatsApp) / Hold / Edit / Open. **Edit** (pencil, `customers:update`, on every row and
  Done row) loads the full record (`GET /api/customers/{id}`) and opens the same customer form as the Customers page
  (`CustomerModal`); after a save only that customer is refreshed (`refreshCustomer`; one on no list: the whole
  board). **Rows line up**: every row of a list (and of its Done
  table) gets the same fixed-width action slots (`rowSlots` / `Slot` / `SLOT_W` in `TodayPage.jsx`), empty where
  that row has nothing (no Hold for a paid customer, no Assign once Documents is done…), so the days column,
  Assign box, buttons and icons stay in straight columns whatever the worker name or label. From `xl` the actions
  are a third column; below that, and always on Office papers (three buttons, each in its own place: Docs ready /
  DCR ready / RTS uploaded), they get their own line, right-aligned.
  **Sort by** (the Sort select in the filter bar, in the browser, `SORTS` / `sortRows`; remembered in `localStorage` `today.sort`):
  Portal date (latest) — the default — / Portal date (oldest) (`portal_date` per customer; no date last), Money
  received (most ₹ first, then most days; only with `payments:manage`, the only users sent `received`). A chosen
  sort applies inside every table (Assigned keeps its by-worker grouping) and the WhatsApp lists.
  Not-ready rows stay in their table. Each row: Assign (site workers for site jobs and net meter, the workers set to do Documents ready / DCR & RTS
  for those — `job_workers`; `PUT /api/today/assign` `{customer_id, job, worker}`
  stored as `today_assign.<job>` on the customer, activity `worker_assigned`), Send (WhatsApp to the
  assigned worker; mobile from the Workers dropdown list; for a site job — structure, grouting, colour, wiring, inverter,
  panels — the tap also makes or renews that worker's **site link** for the customer (`POST /api/site-links`, see Site
  work) and puts it in the message; the blank WhatsApp window is opened on the tap so no popup blocker stops it,
  `openWhatsAppWhenReady` in `utils/share.js`). Each site row shows the link's status chip ("Link not sent" / "Link sent
  12 Dec · opened | not opened yet" / "Photos sent"; tap copies the link; `links` + `site_sent` per customer). Changing
  the worker after their link went out asks first; the part moves to the new worker's link at once,
  Hold (customers with no payment only, so the No payment table and those rows in Assigned; a `useConfirm` popup asks first (danger tone, Cancel focused), no reason asked; once confirmed the row leaves every list at once
  and the save runs behind it — no reload, nothing reorders; Undo in the toast). The list header has
  one WhatsApp button per assigned worker with all their customers on that list. Messages carry
  name, phone, address, panels, inverter and dealer (no kW, map link or consumer no). `/api/today` adds
  `workers`, `worker_phones` and per customer `address`, `pin`, `registered`, `paid`, `assigned`
  (`received` and `balance` = SYSTEM_COST − received, null without a cost, only with `payments:manage`;
  rows show "₹X received" and "₹X balance" / "Fully paid").
  **Search box** (Today tab header): filters the list on screen in the browser — no request — with
  the same rules as the Customers/Installations search (`utils/search.js`, a copy of `search_words` /
  `search_query`: change both together) over name, phone, consumer no, `subsidy_app_no`, `app_no`
  (sent per customer for this). The counts on every list follow it, as they do District/Dealer; while
  searching both folded tables open, and an empty list offers "Found in: <other lists>". **A search ignores
  District / Dealer** (a note says so).
  **Done table** (every list but Stuck, at the bottom, folded): customers who finished that list's step,
  latest first, each "Done DD-MM-YYYY by <Done by>" (Office papers: Documents / DCR / RTS each, done once all
  three are) + "Now on: <lists>"; only Open (undo stays in Manage). Each customer carries `done`
  (`done_record` in `routers/today.py`: `DONE_STEPS` name → `[date]` / `[date, by]`, wiring group as one; JS
  `JOB_DONE` maps lists to it). Without a search: the last `DONE_DAYS` = 30 days within the filters; with
  one: every match, any date. Customers whose subsidy came in within 30 days stay in `customers` with no
  rows and `off` (Subsidy's Done table). **Customers on no list** (on hold, imported as installed, subsidy
  received): while searching the page also calls `GET /api/today/lookup?search=` (`OFF_TODAY_QUERY` +
  `search_filter`, fuzzy like Installations, at most `LOOKUP_LIMIT` = 20, `more`), same record + `off`
  {kind: on_hold|imported|finished, …}, merged into the Done tables, where their row shows the reason
  (`offText`). No separate card: only a match with no step done at all (in no Done table) gets a one-line
  note under the Done table (`offNowhere`).
- **Work from any page** (admin only — `canWorkAnywhere` in `utils/access.js`: `today:view` + `installations:write`
  + `customers:update`): every Customers row has **Manage** (the same `InstallationModal`) next to Edit, and every
  Installations row has **Edit** (the customer form, icon beside Manage). Inside Manage each pending job with workers
  (site jobs, Documents ready, DCR & RTS — one box for both — and the net meter) has an **Assign to…** box + WhatsApp
  Send, with the Today page's rules: `PUT /api/today/assign` (same `today_assign`, so both pages always agree), the
  reassign-after-link-sent confirm, and Send making the worker's site link (`sendSiteLinks`) for site jobs. The message
  helpers (`customerLines`, `linkStatus`, `SITE_LINK_JOBS`, …) live in `components/today/shared.js` for both.
  `GET /api/installations/{id}` adds `assign` (`assign_info` in `routers/today.py`: `step_job` = `STEP_JOB`, `workers`,
  `person` = the Today record, `phones`) only for those users. Ticking an assigned step fills "Done by" with that
  worker; unticking a step saved as pending clears what ticking filled in. Tests: `backend/tests/test_manage_assign.py`.
- **Saving at the same time** (two people, two tabs): no save may silently undo someone else's. Rule for any new
  write: change one field directly (`$set` / positional `$`), or read → change → write back **only if what was read
  is unchanged** (the read value in the update's filter), else re-read / refuse. Tests:
  `backend/tests/test_concurrent_saves.py`.
  - **Customer form** (`PUT /api/customers/{id}`): the edit form sends only the fields it changed plus `base` = what
    they were when it opened (`CustomerModal.jsx`, `editPayload`). A field someone else changed meanwhile (stored ≠
    base, and ≠ the new value) → 409 `{conflict: "customer", changes: [{field, label, was, theirs, yours}],
    customer}`; the popup offers **Use mine** (resend with `force: true`) / **Keep theirs** (their values go into the
    form, other edits kept). Edits to different fields never clash. The write's filter holds the read values of the
    sent fields and `DERIVED_INPUTS`, so derived values (total panel capacity, registered date, guarantees) always
    use both edits; a miss re-reads (`SAVE_TRIES`). `customer_saved {at, by, by_name}` names who saved last. Without
    `base` (other callers) nothing is compared. The Payment card's Total / Dealer edits send `base` too.
  - **Installation steps**: `services/work_steps.py` re-reads and re-applies the change when the stored checklist
    changed between read and write (`STEP_SAVE_TRIES`), so ticks on different steps both stay. The same step: a
    tick never overwrites a done step, and a Manage edit whose `base` no
    longer matches is refused (see docs/INSTALLATION_STEPS.md). The 409 carries each step's `tick_id`, so
    saving again from what it shows goes through. After any save or 409, Manage takes the server's checklist
    through `adoptSteps` (`utils/stepEdits.js`, `node frontend/scripts/check-step-edits.mjs`): rows without
    unsaved edits show the server's step, a row with edits keeps them unless someone else changed that step
    (then their change shows and a toast names the row), so a later Save never sends a fresh `base` over an
    old edit.
  - **Payments**: the card sends `base_payments` (the entries it shows); if the stored ones differ (form fields only —
    `payments_changed`; receipt sent / printed marks don't count) → 409 `{conflict: "payments", ...payment_info}`,
    the card shows the saved list again and keeps the rows typed there. The write is also guarded on the list as
    read (only a receipt mark changing in between retries, `PAYMENT_SAVE_TRIES`). `payments_saved {at, by, by_name}`. Receipt sent / printed marks update one entry in place (`_mark_receipt`).
  - **Document generation**: `services/doc_status.py`: `claim_generation` sets `doc_status: generating` +
    `doc_started_at` only if none is running (one step), so double clicks / the send-link retry start one. A
    generation older than `GENERATION_STALE_MINUTES` (10; the server stopped midway) counts as failed
    (`effective_doc_status`: answers, the signing download) and can be started again.
  - **Signing submit**: `_claim_submit` takes the link (`submitting_at`) in one step; a double tap gets 409; the claim
    is released on error and expires after 5 minutes.
- **Confirmation popups** (`components/ConfirmDialog.jsx` + `utils/useConfirm.jsx`: `const [confirm, dialog] =
  useConfirm()`, `await confirm({title, body, tone, confirmLabel, requireText?})`). Use it, never `window.confirm`,
  for anything important that can't be done by mistake; show what changes as old → new (`<Change>`). `tone="danger"`
  focuses Cancel (Enter never confirms). Payment card (`PaymentCard.jsx`): every Save lists payments added / edited
  (old → new) / removed and Received/Balance before → after; the bin on a saved row strikes it through with Undo until
  Save. The Installation window and the Dashboard's Payment Receipts window ask before closing (or switching customer)
  with unsaved edits. Server: `PUT /installations/{id}/payment` answers 409 if the save drops saved payments
  (`removed_payments` in `services/receipts.py`) unless `confirm_removals: true`. Tests: `test_receipts.py`.
- **Payment receipts** (header = the quotation's Chalisgaon header, `COMPANY` in `utils/quotationPdf.js`; admin and installation staff — `payments:record`, like the Payment card): each saved payment row on the
  Installations Payment card has a Receipt button and a "✓ Receipt sent dd-mm-yyyy" mark; after saving a new
  payment a bar offers "Send receipt". One receipt per payment, drawn **in the browser** as a JPG
  (`utils/receiptImage.js`, canvas; ₹ and Marathi names draw with the system font) — no server bandwidth. Its
  "Payments so far" list and Total / Received so far / Balance count the payments up to and including that
  one (by date, then entry order), so resending an old receipt shows the old totals. Total = SYSTEM_COST
  (no total/balance lines without one). The receipt window (`components/ReceiptModal.jsx`) sends it in two
  WhatsApp steps like Quotations (`utils/share.js`): 1 opens wa.me/<CONSUMER_PHONE> with the message, 2 shares
  the image (download elsewhere). Numbers `RA/26-27/0001`: per financial year of the payment date, from
  `counters` (`receipt:<fy>`, `services/receipts.py`), never reused (a deleted payment's number is skipped).
  The payment form sends rows back with their `receipt_no`; the server keeps a number only if this customer's
  stored entry had it (once), gives others the next one, and always copies `receipt_sent_at` from the stored
  entry. `POST /api/installations/{id}/receipts` numbers payments saved before receipts (on opening one);
  `PUT /api/installations/{id}/receipts/sent` `{receipt_no}` sets the sent time (either WhatsApp step).
  `GET /api/installations/{id}` adds `receipt_customer` (name, phone, consumer no, address, kW) for payments
  users. **Print** (receipt window, and "Print receipt" in the bar after saving a payment): a customer copy and
  an office copy on one A4 (`drawPrintReceipt` in `utils/receiptImage.js`: a landscape half-page layout, ink-light,
  last 4 payments + "Earlier payments (n)", "Authorised signatory" on both, "Customer's signature" on the office
  copy). A receipt printed before this window opened prints "DUPLICATE". `PUT /api/installations/{id}/receipts/printed`
  `{receipt_no}` sets `receipt_printed_at` (server-owned like `receipt_sent_at`; activity `receipt_printed`); the row
  shows "✓ Printed dd-mm-yyyy". Tests: `backend/tests/test_receipts.py`.
- **Tally payments** (old customers' payments from the Tally accounts; `scripts/import_tally_payments.py`):
  a payment brought in from Tally carries `source: "tally"`, `tally_ref` (the Tally voucher's GUID) and server-owned
  `tally` {voucher (Receipt/Journal/Payment), no, ledger, against, narration, batch, imported_at}. It gets **no RA
  receipt number** (Tally has the voucher; no Receipt button, not counted as "Receipt not sent", skipped by
  `POST .../receipts`) and may be **negative** (refunds, cheque bounces, journals moving money off the account) —
  any other payment below ₹0 is a 422 (`negative_payment`). Not locked: the Payment card edits it like any row and
  shows a "From Tally · Journal 264 · against Naval" line. The card sends `tally_ref` back; `attach_tally` keeps it
  only if the stored entry has it and copies `source` / `tally` from there (never from the client). Saved entries are
  matched across saves by `entry_key` (receipt number, else Tally ref) in `removed_payments` / `missing_dates` /
  `bad_payment_date`. Received totals everywhere include negatives. The import applies a hand-checked JSON plan
  (in `backups/`): dry run, then a verified full `db_backup` (`backups/before-tally-<time>/`) and IMPORT; a customer
  whose app payments changed since the plan is skipped; each write is guarded on the list as read; activity
  `payments_imported` (left out of the digest's "payments entered"); `undo --report` takes a batch back out.
  Tests: `backend/tests/test_tally_payments.py`.
- **Site work** (`docs/site-capture-architecture.md`): **one link per worker** per customer, `/site/<token>` (30 days,
  renewed on every Send, no login, `pages/SitePage.jsx`, `routers/site.py`, checks in `services/site_capture.py`). A link is
  made **only when an admin taps Send on the Today page** for a site job (`issue_link`; `POST /api/site-links` `{worker,
  customer_ids}`): one per worker and customer (`site.links[]` {token, worker, scoped: true, jobs, issued_at, sent_at, sends,
  opened_at, expires_at, cancelled_at}); Send again reuses and renews it; a worker's older unscoped link (made from the
  retired Manage → Site link window) is cancelled then. Nothing is made for a worker with no site job assigned there,
  or for a job already ticked (`job` in the request = the one Send was tapped on): Send then shows an error and opens no
  WhatsApp (a list sent from Today leaves those customers out and names them). Ticked steps have no Send on purpose.
  **The page shows only that worker's jobs, one to one with Today** (`link_view` → `scope` + `locked`; `LINK_JOBS` /
  `PART_JOB` in `routers/site.py`): Structure, Cement grouting, Colour and Panels are one to one (the job assigned to them
  now; they send it). **Wiring & inverter is one job** (both sections on the link; sending either ticks only its own
  steps; it stays assigned, so both stay on the link, until both are done). **The panels worker's link shows Wiring &
  inverter too** (while panels are assigned to them, and after the panels are done if their link was sent for panels —
  the link's `jobs`): they may send a section nobody has sent yet, even when Wiring & inverter is assigned to someone else.
  A section sent by someone else is `locked` ("Sent by …", look only) on every other link. **A job the link was sent
  for stays on it after it is ticked in Manage** (done, given to nobody else): with no photos yet it can still be sent,
  and the send takes over the Manage tick. **A worker can always correct what they sent**: their own sent part stays open on
  their link (a resend replaces it, `send_count` + 1) while the link is live; only parts sent by someone else are locked. Nothing
  else: a part given to someone else, or un-ticked (Site work → Reset) after they sent it, leaves the link (assign it
  again and it is theirs to send again). Sending a locked or unlisted part is a 403 ("X was already sent by Y" / "X was given to Y.
  Ask the office."). Reassigning on Today moves the job to the new worker's link; an empty scope
  shows "Nothing to send here right now". Six parts in page order: **Structure** (2 required photos: whole structure,
  base / legs), **Cement grouting** (1), **Colour** (1) — each + up to 2 optional photos (`PHOTO_PARTS`, slots
  `photo_<n>` / `extra_<n>`, `clean_photo_part`), sending ticks the step (structure / cement_grouting /
  painting) — then Panels, Wiring, Inverter as below. Installations → Manage has no Site link button any more (it stays
  the override for every step). The page has the signing page's look (green header with progress dots for the parts in scope, serif titles, cards, pills; always light, even in night mode). The first version's shared link (`site.link`, the worker picked a name) no longer opens (410 "ask the
  office for your own link"); parts sent from it stay and belong to their worker. Two cards: **Panels** (one serial per `NO_OF_PANEL` slot, scanned — QR or
  barcode — or a photo of the label when it won't scan; **every scan also keeps the camera frame it read** (`snap()` from
  `BarcodeScanner.jsx`, the label around the guide frame, ~20-100 KB) as that panel's `label_<n>` photo, stored on the serial as
  `photo` so the office checks every serial against its label — + the required **geo-tagged** customer installation photo) and
  **Wiring & inverter**: section 1 **Inverter** (**two photos, both required** (`clean_inverter`): 1 the inverter's front (slot `inverter`), 2 its serial number sticker (slot `label`: scanning the barcode takes it — **the whole camera frame the code was read from**, `whole` on `BarcodeScanner` — or a photo when it won't scan; the page says to use the sticker on the inverter, not the box or warranty card). At Send the phone joins the two, badges on, into **one photo** (slot `joined`, `makeJoined` in `SitePage.jsx`, under 300 KB): Site work, the share list and downloads show only that one (`shownPhotos` in `utils/siteShare.js`, `photo_count`), the two singles stay behind it; older parts without one show their two photos. Filled
  when the inverter is up) and section 2 **Wiring** (optional for now: generation meter, ACDB + DCDB in one photo, earthing,
  2 other), with **one Send** for both (`WiSendBar` / `wiPlan` in `SitePage.jsx`): it sends each section that has
  something new on the phone and is complete — the inverter once it has both photos (until
  then it stays on the phone and the bar says so while the wiring goes), the wiring once it has at least one photo (internally still the
  parts `inverter` and `wiring`, sent one after the other). The worker who sends a part owns it
  (`owner`): only their link may change it (403 for anyone else; from any phone); the admin's "Let someone else send" clears
  it. **No approval**: a send saves at once — panel serials (`site.panels`, flat copy `site_panel_serials`, unique across
  customers by index; a serial on another customer's site list or DCR is refused, 409), the inverter serial into
  INVERTER_SR_NO (never over a different saved one: `conflict`), the installation photo as the installation photo document
  (not over an office upload: `photo_waiting`, "Use this one instead"), and the part's steps ticked done (Panels → panels,
  Wiring → the wiring group, Inverter → inverter, with or without a serial; `work_steps.site_tick`: Done by = the worker,
  **date = the day the photos were taken**, over a Manage tick too). **Capture date**: the page records each photo's
  `taken_at` / `taken_how` (camera = now; gallery = the EXIF date, else the file's date, a guess) and the inverter scan's
  time, sent as `taken` {slot: {at, how}}; `sc.work_day` takes the latest India day among them (future or pre-2020 times
  dropped; none = the send day), stored as the part's `work_day` + `day_notes` ("Needs a look": different days, guessed,
  impossible, unknown) and per photo `taken_at`; a resend keeps a same-size photo's stored time. If that moves
  INSTALLATION_DATE on a customer whose documents were already made (`doc_started_at`), `install_date_changed`
  {from, to, at} → "Needs a look: make the documents again" until they are made again. A send is written only if the part's `sent_at` is still what was read. **Geo-tag** (`utils/geoStamp.js`):
  the installation photo and both inverter photos (inverter, serial label incl. the scanner's frame) — `GEO_SLOTS` in
  `site_capture.py` and `SitePage.jsx`: change both — are taken with the camera only, **location compulsory**: no gallery;
  GPS runs while the section is open so its photos share one reading (`useGeoPhotos`); a photo without one stays on the
  phone, `LocationCard` says in one line that photos need location, and the browser's first question comes on the tap on Camera / Scan, which then opens by itself (`allow`; no button of its own, and nothing on the page may start GPS before that) and asks again (Try again; a stored No is never asked again by the browser, so it shows the steps to allow it and carries on by itself once allowed; retake after 10 min) and Send waits; the server refuses a new one without
  location (422, `geo_missing`). **The badge** (the standard for every photo; like a GPS camera app's) is added
  **below** the photo, never over it: place + flag, plus code + address (no PIN code: the map's is often a neighbouring one; it stays in `geo.postcode`), lat / long, day and time IST, "Note : <customer name>", tab
  "Rajlaxmi Agency" (never another app's name). The address comes from OpenStreetMap's Nominatim (`placeOf`: free, no key, credited on
  the badge; only coordinates are sent, one request per spot); taken without signal, `raw` stays on the phone and the badge is made again with the address when the photo
  uploads. Place, time, phone model (when known) and our software name are also written in the JPEG's EXIF (`utils/exifWrite.js`). **Only a
  location a phone measured is ever printed or written, never a typed or copied one.** The other parts (structure, grouting, colour,
  wiring) get the same badge: a photo taken there needs the location too (`wantsGeo`), a gallery photo is still accepted and gets the badge only from its own
  EXIF GPS; the server doesn't refuse those without one. Panels' `label_<n>` pictures get none (only for reading serials). `geo` {lat, lng, accuracy, taken_at, place, address, postcode, badge: true, source
  camera|camera_app, fresh} is stored on `site.panels` (older ones also place / address / postcode, or gallery / `missing`)
  and per photo of the other parts on `site.<part>.photos.<slot>.geo` (kept on a same-size resend; answers: `geos`). "Needs a look"
  (`geo_warnings`, installation photo): rough (> 200 m), maybe an old photo, and for older photos no GPS / another PIN.
  Some older inverter photos carry a thin strip from `scripts/stamp_inverter_photos.py` (location copied from the
  installation photo, `source: "site"`): retired, don't run it again (`undo` puts the originals back); those photos never count on Inverter photos.
  **Site location** (`services/site_location.py`): every customer keeps one `site_location` {lat, lng, accuracy, at, part,
  source}, written by each site-link send — read it from here, never off a photo. The installation photo's wins, then the
  inverter photos', then the phone's location while the wiring photos were taken (sent as `location`, optional, nothing
  stamped); a rough one (> 200 m) never replaces a good one. Reset falls back to the next best. Startup fills it once from
  photos already sent (`fill_locations`). Internal (not in customer answers); the Site work review shows it as a map link. The phone keeps
  everything in IndexedDB (`utils/siteStore.js`) and retries until sent. **Speed**: a photo is shrunk when taken and starts
  uploading in the background ~1 s later (one `upload-urls` call for all new slots, links cached for the link's life, 4 PUTs at a
  time; `putPhoto` / `uploadSlots` in `SitePage.jsx`, drafts changed only through `commit()` so a finishing upload never undoes an
  edit; a retaken photo is uploaded again), so Send is mostly one JSON request; the server checks the photos with one LIST of the
  part's folder (not a HEAD each) and makes the installation photo document after answering (`_later`). Photos go straight to R2 with presigned PUT links
  (`storage.presigned_put_url`; R2 CORS needs PUT for the frontend's origin: `scripts/configure_r2_cors.py --origin
  https://<frontend>`), the send is JSON and the server checks each photo is in R2 and ≤ 400 KB. Scanning:
  `BarcodeDetector` (Android) or zxing-wasm (iPhone, loaded on demand, `utils/barcodeScan.js`). **The label photo is sharp**
  (`BarcodeScanner.jsx`): each frame is copied and the copy is read, so the picture kept is the frame the code came from;
  after the first read it keeps reading for `BURST_MS` and keeps the sharpest frame with the same code (`sharpness`,
  Laplacian variance); under `MIN_SHARPNESS` it says "Hold steady" (for `GIVE_UP_MS` at most); on Android an
  `ImageCapture` still photo replaces it when that photo reads the same code and is at least as sharp. **Previews show
  the whole photo** (`Thumb` in `SitePage.jsx`: never cut to fill its box; a tap opens it full screen, `PhotoViewer`
  `simple`). An inverter QR code is
  refused unless it fits the make's learned shape (UTL's QR codes are the WiFi codes). No per-make rules yet:
  `serial_shape` learns the usual length + the **longest common start** (letters or digits, up to 8 characters, shared by 80% of the make's earlier serials, so one odd stored serial can't spoil it) (warnings only). Within one customer, `odd_serials` (4+ panels, clear majority) lists panels whose length or start differs from the rest and `needs_attention` shows them under "Needs a look". **"Needs a look" is not forever**: the "Site says N panels" note is compared with the record's NO_OF_PANEL every time (fix the record and it is gone); the installation-photo notes (gallery, GPS, PIN) and the odd-serial note go away once the office opens the installation photo or the panel labels in the review panel (`POST /api/site-work/{id}/panels/looked` → `site.panels.looked.sig` = `look_sig`, a hash of the photo's geo + the serials, so a new photo or a corrected serial is flagged again if it still needs it; activity `site_look_done`). **Opened / not opened** (Came back): each user's own mark, `site.opened.<user id>` {at, seen: {part: sent_at}}, saved
  when they open the review panel (`PUT /api/site-work/{id}/opened`, from whichever tab). Rows show **New** (never opened, bold), **New: Wiring** (sent or
  sent again since) or "✓ You opened 14 Dec" (grey); the "Not opened" pill filters (`unopened=true`, `counts.unopened`); the panel's
  "Mark not opened" (`DELETE`) puts it back. Not logged in the activity log (it changes only that person's list). Review: `/site-work` (`pages/SiteWorkPage.jsx`, paged on the server — `GET /api/site-work?view=back|waiting&search&worker&job&look&sort&page&limit`, only one page goes to the browser; tabs: **Day by day** (third, after Waiting; `components/site/DayByDayView.jsx`, `GET /api/site-work/days`, `_day_jobs`) = what was done on each day, one row per customer, day and worker: a part sent from a site link on its `work_day` (else the first send's day; sent on a later day = "photos sent …"), and a site step ticked in Manage with nothing sent, on its completed date (else the day it was ticked), marked "Ticked in Manage · no photos" (wiring ticked over several days names its steps); a part that was sent counts once, on the link's day, like Team summary. Today & yesterday / Last 7 days / One day / Dates (at most `DAYS_MAX` = 92), search, worker, job; the job counts beside each day filter too; **Came back** = one row per customer something was sent from: name + Needs a look badge, consumer no, NP no (`SUBSIDY_APP_NO`), dealer, kW / inverter / panels, a box per job (`CHIP_PARTS` in `utils/siteWork.js`: photos back / ticked in Manage / link out / assigned, link not sent / not given; hover = who, when, step done by), DCR and RTS marks (rows `dcr` / `rts`: "✓ DCR <day>" / "✓ RTS <day>" once DCR Ready / RTS Upload is ticked — DCR upload or Manage — else "DCR pending" / "RTS pending"; hover = date, who), the last job back; the "Needs a look" pill filters; **Waiting** = one row per job out on an open link with nothing back (wiring + inverter on one link = one "Wiring & inverter" row; a job ticked in Manage after its link went out stays, tagged "Ticked in Manage" (`ticked`), under the worker whose link it was sent on, until photos come, the link ends or someone else gets the job — `_ticked_link_worker`; assigned with no link sent is on neither tab), with Copy / Cancel link and days waiting; **Team summary** = `GET /api/site-work/team?date_from&date_to`: per worker, jobs that came back in the period by part, counted on the part's `work_day` (else the send day), panels in units (serials sent), inverters, plus waiting now and needs a look; This week / This month / Last month / This FY / Custom. Search, worker, job, sort, rows 10/20/50 (`siteWork.limit`); the list reads only the `site` fields it needs (`_LIST_READ`, never the panel label photos). The side menu's Site work link shows the needs-a-look count (`GET /api/site-work/summary`, at most every 2 min, `utils/siteWorkBadge.js`; a dot when the menu is collapsed). A row opens the review panel `components/site/SiteReviewPanel.jsx`: customer basics, Needs a look, a line per job, each worker's open link with Copy / Cancel)
  (`pages/SiteWorkPage.jsx`), grouped by worker, "Needs a look" (`needs_attention`); a photo opens big on the page
  (`components/site/PhotoViewer.jsx`: zoom / pinch / drag / rotate, ← →; **a rotation is saved per photo** — `PUT /api/site-work/{id}/{part}/rotate` `{slot, degrees}` 0/90/180/270, stored as `site.<part>.photos.<slot>.rotate`, sent back as the part's `rotations`, ~0.6 s after the last click; thumbnails show it too; the file in R2 is untouched; a resend keeps it only for a photo of the same size, a retaken one starts upright; activity `site_photo_rotated`) with the serial box under every panel photo ("Check panel
  photos": label photos to type, scanned ones to check / correct; Enter = next, Save serials). **Serials being typed are never wiped by a background answer**:
  every fresh copy goes through `keepTyped` (`utils/serialEdits.js`, `node frontend/scripts/check-serial-edits.mjs`). The confirm popup
  (`ConfirmDialog`) is drawn on `document.body`, so it shows above that viewer; correct, **Copy serials for portal**, DCR comparison, the
  photo's location with an Open map link. **Upload DCR** (panel header) opens the upload window with only the DCR slot; once
  the DCR is uploaded it shows **Share on WhatsApp: DCR done** (only here: `dcrMessage` on `UploadsModal`): a text message,
  no file (`dcrDoneMessage`: name, consumer no, city, dealer; blanks left out), the chat picked in WhatsApp. **Reset** (bottom of the review: Reset panels only / Reset wiring & inverter only /
  Reset everything; `components/site/ResetSiteModal.jsx`, type DELETE): `GET /api/site-work/{id}/reset` lists what would go,
  `POST` deletes the part records + their R2 photos (`customers/<id>/site/<part>/`), `site_panel_serials`, INVERTER_SR_NO only
  while it is still the site's (`applied`), the installation photo document only while it is the site's (`photo_applied`; any
  other `store_installation_photo` sets it False), and unticks the steps the admin keeps checked from those the site ticked
  (each send records them in `site.<part>.ticked`; parts sent before that carry `ticks_unknown` and the popup offers every done
  step of the part, pre-checked when "Done by" is the worker). A step the office ticked again in Manage since (its `source`
  is no longer "site") is neither offered nor unticked. An admin typing the inverter serial in review ticks the step
  with the worker as "Done by" and the admin as `ticked_by`. "Everything" also cancels every link. Guarded on each part's
  `sent_at`; later steps (Documents ready … Subsidy) are never touched, only warned about. `site` is internal (never in
  customer answers). Activity: `site_link_sent` (detail.worker), `site_part_sent`, `site_serials_edited`, `site_photo_used`,
  `site_owner_cleared`, `site_reset` (what was deleted).
  **Share on WhatsApp** (site page, once anything is sent; `ShareCard` in `SitePage.jsx`, `utils/siteShare.js`): one
  button opens the phone's share menu with every photo sent from that link (panels' per-serial `label_<n>` snaps left
  out) and one message — the Today message's customer lines (name, phone, address + PIN, panels, inverter, dealer;
  `pin` / `dealer` in the link's `customer`), the work done (part · date · worker), panel serials and the inverter
  serial; the worker picks the group or chat. Photos are fetched from R2 only on the tap; if that outlasts the
  browser's share window the button becomes "Share now". Photos are fetched with `cache: 'no-store'` (the copy the
  page's <img> cached has no CORS header, so fetch would fail) and marked image/jpeg; at most 10 per share (Chrome's
  limit: "Share next photos", message with the first batch); on iPhone the photos go alone and "Now send the message"
  follows (WhatsApp keeps only the text there otherwise). The message is also copied; a fetch or share failure shows
  its reason in red (never falls back to a message-only share).
  Tests: `backend/tests/test_site_capture.py`.
- **Inverter photos** (`/inverter-photos`, admin, `site:review`; `pages/InverterPhotosPage.jsx`, `components/site/InverterPhotoModal.jsx`,
  `routers/inverter_photos.py`, pure rules in `services/inverter_photo.py`): the PM Surya Ghar portal wants a photo of every installed
  inverter with its **serial number readable** by 15-01-2027 (MNRE order of 21-12-2026; it doesn't mention a geo-tag). Each customer gets
  one link, `/photo/<token>` (`pages/CustomerPhotoPage.jsx`: public, all Marathi, always light, **never expires**, closes once the photos are
  accepted): **two photos**, 1 the inverter's front, 2 its serial number sticker, each with a sample drawing and one button (the phone's own
  camera app; the first is kept on the phone if the page is closed). **The phone** adds the site link's badge to each and joins them side by
  side into the one file the portal takes (`joinPhotos`, `uploadInverterPhotos`; under 300 KB, checked by the server; the server does no picture work). Location is asked after the first photo;
  refused, the page explains and asks once more, then they may send without it (no badge, "No location", retake reason `location`). A photo not taken just now never gets the phone's present location
  (its EXIF GPS is used if there is one). Stored as `inverter_photo` on the customer (internal, never in customer answers), files
  `customers/<id>/inverter_photo/<photo id>.jpg` (joined) + `_front.jpg` / `_serial.jpg` (as taken) in R2; **never touches `site`, steps or progress**. A worker's
  two site-link photos (inverter + label) count when the customer sent none, **only with the new badge** (`geo.badge`; the phone's `joined` one, else joined in the browser on Download); older worker photos and single photos
  from before don't count: they are shown (`older_photo`, only the inverter's own slots, never wiring) but can't be accepted; those customers are asked. States: not_sent → sent → opened → received → checked → uploaded, plus
  retake (a reason from `RETAKE_REASONS` / `RETAKE` in `utils/inverterPhoto.js`: change both); `checked` / `retake` carry the photo's id,
  so new photos are looked at again. Listed: **every customer** in one table (old and on hold too), tagged "Inverter ticked" (`Work.reached`) / "Inverter not ticked"
  (+ "wiring ticked"), with Inverter and Portal filters (`inverter=ticked|not_ticked`, `portal=found|missing`; the page starts on "On portal"); a bulk send or dealer list with
  un-ticked customers says how many first. **Collect again** (received / checked) = retake with reason `again`: the link opens again, the photos
  stay until new ones come. **Copy message** copies the whole WhatsApp text with the link (`copyTextWhenReady`, works on iPhone) and marks it sent (`via: copy`).
  Links go out by hand (wa.me, one tap each) or up to 50 at once with the MSG91 template `INVERTER_PHOTO_TEMPLATE` (default
  `inverter_photo_request`, `mr`, {{1}} name, {{2}} link; the text is `TEMPLATE_TEXT` in `utils/inverterPhoto.js`; not twice in 12 hours).
  "Copy list for <dealer>" copies that dealer's pending customers with their links. The office can add two photos received another way (badge only from the files' own GPS; no typed location),
  download (one or a zip; `inverterFile` makes any older one fit 300 KB) and mark uploaded. File name: "Ramdas Pawar install inverter photo.jpg"
  (`file_name`; the consumer no's last 4 digits after the name when another customer has the same name, `namesakes`); Site work's **Download photo** gives the same file. The joined photo also shows in Site work's review panel.
  Tests: `backend/tests/test_inverter_photos.py`.
- **iPhone location** (site link + customer photo link): Safari may keep saying `prompt` after Allow and after Don't Allow,
  so never wait for `granted` alone: `startLocating()`'s `answered()` / `refused()` decide (`allow` in `SitePage.jsx`). After a No, Safari
  asks again only after a reload: both pages then show iPhone steps + a Reload button (drafts stay on the phone).
- **The location is shown before sending** (both links): the photo appears with its strip and "Location added" / "Location जोडले", or why
  not (`GeoNote` in `SitePage.jsx`; `PlaceMark` / `NoPlace` in `CustomerPhotoPage.jsx`, where photo 1 is confirmed before photo 2).
- **Worker payments** (`models/worker_pay.py`, `services/worker_pay.py`, `routers/worker_payments.py`, `components/workerPay/`):
  what each worker earned, was given and is owed. **Not a page**: one self-contained `WorkerPayPanel` shown in the window the side
  menu's Money → Worker payments opens over any page (`WorkerPayProvider` in `Layout`; from any component
  `useWorkerPay()({workerId, pay})`), as Site work's **Payments** tab, and reached from the **Worker cost** card in Manage
  (`SiteWorkerPay`: who did what on that site, its amount, the gattu count). To put it elsewhere, render the panel or call the hook.
  **The account is worked out, never stored** (`account_data`): opening + earned − given; below zero = an advance. Earned = every
  job a worker is "Done by" on (name matched to the Workers list, case ignored) dated on or after the start date
  (`DEFAULT_START` 2027-01-01, admin can change it; a tick without a date = India's day it was ticked), old and on-hold customers too; a deleted
  customer's work leaves the account. Rates (`DEFAULT_RATES`, same for everyone; `job_pay`, JS copy `sitePay` in `RatesForm.jsx`
  for "Try a site" only): structure ₹1,000 × SOLAR_CAPACITY, colour ₹800 per 3 kW by kW, gattu (cement grouting) ₹550 × the
  customer's `gattu_count` (4 when unset), wiring ₹3,000 per site once the whole wiring group is done, to the Solar Wiring worker
  (the inverter pays nothing extra), panels ₹1,000 up to 6 + ₹150 each above; net meter and office steps nothing. Rates are
  versions with a from-date in `app_meta` `worker_pay` {start, versions[], opening{worker id: ₹}}, so a new rate leaves earlier
  work alone. Work nobody can be paid for (no name, not on the Workers list, no kW / panels) is listed on top (`problems`).
  Payments are the `worker_payments` collection (worker, whole ₹, date, cash / online / cheque, note), **never split between sites**
  and never mixed with customers' `received_payments`; one dated before the start is shown, not counted. Same worker + amount +
  date asks first (409 `conflict: "duplicate"`), `client_key` stops a double send, edits carry `base` (`updated_at`).
  **Admin only for now** (first version). `worker_payments:record` sees accounts, enters and edits, sets gattu; `worker_payments:manage`
  deletes, sets rates, start date and opening balances, sees the totals. A worker with payments can only be hidden.
  Tests: `backend/tests/test_worker_payments.py`.
- **Tax invoices** (admin only — `invoices:manage`; `models/invoice.py`, `routers/invoices.py`,
  `services/invoice_no.py`, `components/InvoiceModal.jsx`, `utils/invoicePdf.js`): one per customer, stored on the customer as `invoice`
  {invoice_no, date, total, customer_gstin, lines[{key, description, details[], serials[], note, hsn, qty, unit, amount, gst_rate}],
  created/updated at+by, sent_at, printed_at}. Opened from an **Invoice** row at the top of the Payment card
  (so both Installations → Manage and the Dashboard's Payment Receipt window have it; `GET /api/installations/{id}`
  adds `invoice` = the short summary for invoice users). The admin picks the total (GST included; buttons for
  AGREEMENT_SYSTEM_COST / SYSTEM_COST, the draft starts from the agreement cost). **A new invoice has exactly two lines**
  (`DEFAULT_LINES`, keys `kit` / `install`, amounts never typed: `split_total` = 70% rounded half up / the rest, JS copy
  `splitTotal` in `InvoiceModal.jsx`: change both): **Solar Power Generation System** (70%, HSN 854143, 5%) carrying
  `details` — up to five rows: "UTL Inverter - 3.6 kW", the inverter's serial number(s) alone, no label (own row; a serial
  too long for the column is cut onto the next row, `breakLong`), "10 Years performance warranty", "WAAREE Panel -
  550 W x 6 Nos", "30 Years performance warranty" (`kit_details`: any part the customer lacks is simply left out; every row
  prints at one size, a row ending in "warranty" in grey) — and `serials` = the panel serial numbers, printed last as plain
  comma-separated text with no label. Everything about an item wraps inside the description
  column; the numbers sit on its first row only (picked by `pick_panel_serials`, the bank
  documents' own rule, see Bank documents; **none is fine** — the table and the details just don't
  print; editable in the form, max 40; the form shows the kit as five boxes, `kitRows`); **Solar Panel Installation** (30%, HSN 995461, 18%). HSN and GST % stay editable.
  Invoices saved before this (other lines / keys) still open and print: amounts editable, no auto split (`isStandard`).
  **Each line's amount includes its GST**;
  the tax is worked backwards in paise (`line_tax` / `invoice_totals`, JS copy `lineTax` / `invoiceTotals`:
  change both), so the lines always add up to the total (the server refuses a save that doesn't, 422). CGST + SGST
  only (intra-state, place of supply 27). **The invoice number is automatic** (`services/invoice_no.py`): `INV/<FY>/5000`,
  5001, … per financial year of the invoice date, from the `counters` doc `invoice:<fy>`, given on the **first save** and
  never changed after (a number typed in the request is ignored; the draft shows the next one as a preview, nothing used up).
  A save that fails after the number was taken leaves a gap (never reused). It skips a number an older hand-typed invoice
  already holds; unique across customers, case ignored (409; partial unique index on `invoice.invoice_no`). Invoice date: not in the future, not before
  2020 (`check_work_day`). A save sends `base_updated_at`; someone else's save in between → 409. The PDF is drawn
  in the browser (shared green letterhead `drawLetterhead(ops, t, head)` with the quotation's Chalisgaon header,
  `INVOICE_HEAD`; our GSTIN + state code under it; signed stamp; amounts as "Rs." since the standard fonts lack ₹); a small
  grey "Payment status: Received … · Balance …" line prints only when the invoice total = SYSTEM_COST. Terms + sign-off
  and the "Bank Details for Payment" box (`BANK` from `quotationPdf.js`) sit at the foot of the page (they follow the items
  only when those reach that far). No GST declaration line for now. Download / Print / WhatsApp (two steps like receipts) need the
  invoice saved; Print and WhatsApp set `printed_at` / `sent_at` (`PUT /api/invoices/{id}/mark`). `invoice` is a
  payment field in customer answers (`_PAYMENT_FIELDS`). Activity: `invoice_saved` (old → new date, total, GSTIN,
  each line's amount @ rate), `invoice_sent`, `invoice_printed`. Tests: `backend/tests/test_invoices.py`.
- **Quotations page** (`/quotations`, every role — `quotations:manage`; `pages/QuotationsPage.jsx`,
  `routers/quotations.py`, `models/quotation.py`, `quotations` collection). A price offer for a prospect
  (not a customer). Each user lists, edits and deletes only the quotations they made (`created_by`; someone
  else's id is a 404). An admin (`quotations:all`) lists everyone's with "By …" and a Made by filter
  (`?created_by=`, names from `GET /api/quotations/makers`); someone else's opens view only (fields locked,
  no Save/Delete; Download/WhatsApp still work and save nothing; the server answers 403). Rows carry `mine`.
  The header is our company (`DEFAULT_HEADER` in `models/quotation.py` and `utils/quotationPdf.js`); only its
  mobile can be changed (default 9975701977, the form's only header field, remembered per device in
  `localStorage` `quotation_header_mobile`). The server stores `FIXED_HEADER` (name, address, GSTIN) whatever
  is sent; long names shrink and addresses wrap to 2 lines in the PDF. Rules (form + server):
  customer and header mobiles 10 digits (required), system kW > 0 and ≤ 100 with ≤ 2 decimals, panels 1–99,
  units / total pay / subsidy whole numbers; panel type is one of `PANEL_TYPES` (default Mono Bifacial Topcon
  DCR). Type `installation_type` Residential (default) / Commercial and `phase` Single Phase (default) /
  Three Phase are picked on the form (subject line, inverter and generation meter rows; Commercial pre-fills
  subsidy 0). `cable_size` (DC / AC cable rows) is one of `CABLE_SIZES`; blank = `default_cable(system_kw)`:
  < 4 kW 2.5 sq mm, 4–6.5 kW 4 sq mm, to 10 kW 6 sq mm, above 4 core 10 sq mm aluminium (JS copy
  `defaultCable` in `utils/quotationPdf.js`; old quotations get the defaults in `quotation_out`). The PDF uses
  the same style as the bank letters (green band, dark table header, `utils/pdfOps.js`) and carries the signed stamp (`assets/vendor_stamp.png`, 80 pt) beside the terms. Under the terms and the stamp, a full-width "Bank Details for Payment" box prints our account (`BANK` in `utils/quotationPdf.js`: Rajlaxmi Agency, Kotak Mahindra Bank, Chalisgaon, current account; the one place to change it, also meant for the tax invoice). Fields refuse other characters as you type (`INPUT_FILTERS`). The user fills name, address, mobile, date, system kW, inverter make/kW/warranty, panel
  company/watt/count/type/warranty, units per month, total pay and subsidy (pre-filled from
  `subsidyForKw`, the JS copy of `subsidy_for_kw`); price after subsidy is derived. The one-page PDF is
  drawn **in the browser** with pdf-lib (`utils/quotationPdf.js`: company header, the fixed rows —
  structure, DCDB/ACDB, cables, earthing, meter — and the payment/cancellation terms live there), with a
  live preview. The page is laid out once as drawing operations (`layoutQuotation`) that are replayed
  into the PDF and onto a `<canvas>` for the preview (`drawQuotationPreview`; phones can't show a PDF in a
  page), so the preview builds no PDF and shows on every screen (beside the form on `lg`, under Price below
  it), 250 ms after the last change. pdf-lib is loaded on demand (dynamic import; the page itself is `lazy`
  in `App.jsx`) so it stays out of the main bundle. Download saves the quotation first. WhatsApp is two taps, because nothing
  free does it in one (a wa.me link opens the chat by number but can't carry a file; the share menu carries the
  file but can't pick the chat, and WhatsApp drops its text): 1 · Send message opens wa.me/<mobile> with the
  message (no saved contact needed); 2 · Send PDF opens the share menu with the file (`navigator.canShare`:
  phones, laptops with the WhatsApp app; the customer is then at the top of recent chats), else downloads it.
  Both save alongside (the share menu must open within seconds of the tap), and a second save joins one
  already running. The page has two tabs (remembered per device, `localStorage` `quotations.view`): **Make
  quotation** (the form in three numbered parts — Customer with the printed mobile, Solar system, Price — and,
  on wide screens, a sticky column with Download / Print / Save, the two WhatsApp steps and the preview) and
  **My / All quotations**: the saved ones, **10 a page** (`GET /api/quotations?page=&limit=`, newest first,
  answers `total`; `limit` at most 50), search name/mobile, Made by (admin), each row opens (edit, or view
  for someone else's), downloads its PDF (nothing saved) or deletes (own only, `useConfirm`). Standard PDF fonts: characters they
  can't draw (Devanagari, ₹) are dropped. Print (saves first, like Download) draws the preview canvas at ~250 dpi
  (`printQuotation`). Tests: `backend/tests/test_quotations.py`.
- **Release order** (Customers row, gauge icon; admin only — `release_orders:send`; `components/ReleaseOrderModal.jsx`,
  `routers/release_order.py`, `services/release_order.py`): sent by hand from the admin's WhatsApp to a number picked
  under **Send to**: the dealers in `RELEASE_ORDER_DEALERS` (mobiles from the Dealer list; none saved = type it), the office
  number, or a typed one (last pick remembered, `localStorage` `releaseOrder.to`). The message is a *RELEASE ORDER* heading and "*Label:* value" lines: consumer no, subdivision, name, address (pin code
  at the end dropped), CONSUMER_APP_NO, whole kW rounded down ("3 KW"); editable before sending, blank values are left out and
  named. Photo = one uploaded in the window (`uploads/release_order_meter.jpg`), else the site link's wiring `gen_meter`;
  without one, "Send without photo". It goes as **one message, the text as the photo's caption**: Android = the share menu with
  both (the admin picks the chat); computer = the photo is copied and the chat opened with the text typed, Ctrl+V adds it
  (`copyImage`; no clipboard = download); iPhone = photo, then message (WhatsApp keeps only one of the two there).
  Saved as `release_order` {photo_at, sent_at, sent_by (id), sent_to (mobile), photo_sent_at}, sent only to admins; the icon has a green dot
  once sent. **Sending the message ticks RTS Upload** (`mark_sent` → `auto_tick`, source `release_order`; with or without a
  photo, not for the photo alone; a done step is left as it is). Activity `release_order_photo`, `release_order_sent`. Tests: `backend/tests/test_release_order.py`.
- **Zone from the portal** (`services/zones.py`): `fill_zones` sets a **blank** ZONE from `portal.sub_division` ("Chalisgaon
  R-II" → R2, "Pachora 1" → 1; `SUBDIVISION_ZONES`), at startup (one-off job) and after a portal approval; a typed zone is
  never changed. `subdivision_text` = the message's "Chalisgaon-R2": the portal's subdivision, else city-zone, else city.
- **Bank documents** (`uploads:manage`): a Landmark button on the Customers row of every customer with a
  BANK_LOAN opens `components/BankLetterModal.jsx` (`kind`): BANK_LOAN containing "bajaj" → the work
  completion letter (`utils/bankLetterPdf.js`); any other bank → the **Guarantee Certificate**
  (`utils/guaranteeCertificatePdf.js`: 8-row table — agency, DISCOM, beneficiary, commissioning date =
  INSTALLATION_DATE, PV modules with the serials + the DCR's product / performance warranty years
  (`dcr.product_warranty_years` / `performance_warranty_years`, else PANEL_GUARANTEE), inverter, warranty
  contact + service centre (`WARRANTY_CONTACT`), signatory `SIGNATORY`, stamp). Both share the letterhead,
  stamp and PDF / preview / print helpers in `bankLetterPdf.js` (`drawLetterhead`, `buildLetterPdf`, …). The letter is drawn **in the
  browser** (`utils/bankLetterPdf.js` on `utils/pdfOps.js`: layout ops replayed into pdf-lib and the
  preview/print canvas) from `GET /api/bank-letter/{id}` (`routers/bank_letter.py`). Panel serial numbers:
  uploading the DCR reads them (`services/dcr_extract.py`, PyMuPDF text, every page, each serial once; panels under "Panel Sr Numbers Return" were sent back, so they go in `returned`, never in `serials`, and another customer may have them) into
  the customer's server-owned `dcr` {serials, certificate_no, app_no, quantity, kw, panel_wp,
  cell_technology, module_maker, …}; the upload answer and the window show warnings (count vs DCR quantity /
  NO_OF_PANEL, odd lengths, DCR application no ≠ SUBSIDY_APP_NO, watt mismatch). **Which list prints** (bank documents
  and tax invoice alike: `pick_panel_serials` in `services/panel_serials.py`, the only place that decides): typed by hand →
  DCR with every panel → site link with every panel read → DCR with some missing → portal import → a half-read site list.
  So with two full lists the DCR wins, and the window warns which serials differ (`serial_warnings`). Inverter: the saved
  INVERTER_SR_NO always prints; `inverter_note` says why it is blank or that the site sent another. `PUT
  /api/bank-letter/{id}/serials` types/corrects them (`edited_at`; kept if the DCR is removed, replaced by
  a new DCR upload). `dcr` is document-only
  (`_DOCUMENT_FIELDS`). Letterhead (Pachora address) is `LETTERHEAD` in `bankLetterPdf.js`; the signed stamp is `frontend/src/assets/vendor_stamp.png` (a copy of `backend/DOCS/vendor_stamp.png`: change both); the customer's
  own PIN_CODE prints in the site address. Laid out for up to `MAX_SERIALS` = 20 serials: `serialGrid` (`utils/pdfOps.js`, both documents)
  measures the widest serial and takes 3, 2 or 1 columns so none runs into the next, with a smaller font only when the page is
  short of rows (`node frontend/scripts/check-serial-grid.mjs`); the stamp is always `STAMP_PT` = 80 pt. Tests: `backend/tests/test_dcr_extract.py`, `test_panel_serials.py`.
- **Signed status** (`services/signed_docs.py`): "Signed" means the stored documents carry the customer's
  signature **and** both Aadhaar photos — never only "the page was submitted". The submit refuses (422) a request
  without all three readable images (a blank signature counts as missing) and sets `finalizing`; `make_documents`
  sets `signed` (+ `signed_docs_at`) only after `generate_for_customer(signed=True)` made every document with them.
  Strict mode raises `SignedDocsNotMade` **before R2 is touched** when an image can't be read (storage error), a
  document fails to fill or an image won't draw; images really not in R2 make the documents without them and the
  customer `incomplete`. Anything else that fails sets `incomplete` + `signing_problem` (missing details, a failed
  run), except a customer already `signed`, whose signed files stay (a failed run changed nothing). A `finalizing`
  whose generation stopped reads as `incomplete` (`effective_signing_status`, used by customer answers, the status
  poll and the customer's signed download, which needs `signed`). **Every generation goes through `make_documents`**
  (Generate, send-link refresh, signing submit), so a later Generate for a signed customer keeps the signature.
  Customers page badge: Not sent / Link sent / Finalizing… / Signed by customer / Signed by office / Signing incomplete (reason on hover and in
  the details panel). Activity `signing_incomplete`. Existing data: `python scripts/check_signed_docs.py list|fix`
  (fix: asks FIX, db_backup first, remakes each one). Tests: `backend/tests/test_signed_docs.py`.
- **Office steps ticked by the app** (`work_steps.auto_tick`, source `signing` / `dcr` / `release_order`): going `signed` ticks
  **Documents Ready**; a DCR upload ticks **DCR Ready**; sending the release order ticks **RTS Upload**. Date = India's today, "Done by" = the one worker the Workers
  list sets to do that task (blank when none or several — a name is never in the code). A done step is left alone,
  nothing is ever unticked (removing the DCR keeps the tick). Best effort: never fails the signing / upload.
- **Camera light / flash** (night work): every live camera — `FullScreenCamera.jsx` (site photos, installation photo,
  office uploads), `BarcodeScanner.jsx` and the signing page's signature / Aadhaar / installation cameras
  (`camTorchSetup` in `public/signing.html`) — shows a **Light** button that keeps the phone's light on where the
  browser can switch it (track `torch`: Android Chrome). Where it can't (iPhone), the rear camera shows **Flash**
  instead, which opens the phone's own camera app (its flash works there) through the existing capture input.
- **Phone Back button** (`utils/backClose.js`, `useBackClose(open, onClose)`): Back closes what is open on top — a camera
  (`FullScreenCamera`), the scanner, the photo viewer, a part of the site link (back to its list of parts) — instead of
  leaving the page (a worker who opened the link from WhatsApp landed back in WhatsApp). Each open layer pushes one
  history entry (same URL, router state kept); closing it on screen takes the entry back out. New full-screen layers
  on the site link use it.
- **Site / upload camera** (`FullScreenCamera.jsx`): the screen shows the **whole camera frame** (object-contain, black
  bars) and the whole frame is saved, so what is seen is what is kept. Zoom buttons on the rear camera: 1 · 2 · 3 · 4,
  plus **0.5** only where the browser reaches the wide lens (an ultra-wide camera listed by name, `ULTRA_WIDE_LABEL`, or a
  camera zoom range below 1). The camera's own `zoom` is used where it has one (most Android); elsewhere digital zoom
  (the picture scaled on screen, and exactly the part on screen saved, `shownFrame`). A "Too dark" note (average
  brightness < `DARK_LEVEL`) points to Light / Flash. No blur check, no grid, by choice: keep it simple for workers.
- **Upright photos** (`utils/upright.js`, `node frontend/scripts/check-upright.mjs`): a phone held sideways with auto-rotate
  off gave sideways photos; `FullScreenCamera` turns the shot upright from the phone's gravity sensor (Android; iPhones don't
  give it without asking) and every shot has a **Turn** button.
- **Printing** (`utils/print.js`, `printCanvases`): canvases → PNGs in a print-only block, `@media print` hides the
  rest, `window.print()`. Works on phones too (printing an iframe or a PDF blob doesn't). `@page` margin 0 keeps the
  browser's URL/date off the paper; sheets stay 296 mm tall so nothing spills onto a second page.
- AGREEMENT_SYSTEM_COST is documents/admin only and is the amount printed on documents;
  SYSTEM_COST is the real price for payments and must never appear in a template.
- Payment status / paid % are **not stored**: `payment_info()` (Python) and
  `PAYMENT_EXPRESSIONS` (MongoDB pipeline) in `models/installation.py` compute them from
  SYSTEM_COST + received_payments; a test checks the two agree.
- Validation errors come back as one readable sentence in `detail` (handler in `main.py`).
- **Number boxes never change by accident** (`utils/numberInputGuard.js`, installed once in `main.jsx`):
  one document-wide listener blurs a focused `<input type="number">` when the mouse wheel / trackpad
  scrolls over it (value kept, page scrolls) and ignores ↑/↓ in number boxes. It covers every page,
  modal and form, present and future — don't add per-field `onWheel` handlers.
- **Rupee boxes show Indian commas while typing** (`components/AmountInput.jsx`): customer form money fields
  (SYSTEM_COST, AGREEMENT_SYSTEM_COST), Payment card amounts + Total, Request payments' cost box, Quotations'
  total pay / subsidy. It shows "1,50,000" but its `onChange` gives the plain digits ("150000"; a leading "-"
  only with `allowNegative`, used for Tally rows), so state and saves are unchanged and the cursor stays put.
  Use it for any new amount box, not `<input type="number">`.

### SigningSubmission
```
_id, customer_id, token, otp, otp_verified, signature_image, photos[],
submitted_at, ip_address
```

---

## API Routes

### Auth
- `POST /api/auth/login`             — `{identifier, password}` (email or username)
- `POST /api/auth/logout`
- `POST /api/auth/logout-all`        — sign out every device
- `GET  /api/auth/me`                — includes username, email_verified, roles + permissions
- `POST /api/auth/register`          — step 1: emails a code; creates nothing
- `POST /api/auth/register/verify`   — step 2: `{email, code}` → creates the user (no roles)
- `POST /api/auth/forgot-password`   — `{identifier}`; always the same answer
- `POST /api/auth/reset-password`    — `{identifier, code, password}`
- `POST /api/auth/change-password`   — logged in; `{current_password, new_password}`
- `PUT  /api/auth/me/name`            — change your display name everywhere (`rename_user`)
- `PUT  /api/auth/me/username`
- `POST /api/auth/me/email`          — `{email, password}`: emails a code (new or current address)
- `POST /api/auth/me/email/confirm`  — `{code}`: sets the email + marks it verified

### Activity (admin only, `activity:view`)
- `GET /api/activity?date=YYYY-MM-DD` — one day of everyone's activity: entries, tiles, people

### Dealer WhatsApp (admin only, `dealer_updates:manage`)
- `GET /api/dealer-updates` · `POST .../preview|test|send` `{dealer[, to]}` · `POST .../run` · `PUT .../settings`
  `{paused?, template?, language?}` · `POST .../refresh` (delivery report) · `POST .../daily` (timer, `X-Digest-Key`)

### Sales (admin only, `sales:view`)
- `GET /api/sales/summary?period=month|quarter|fy|last_fy|all|custom[&from&to][&dealer][&district]` — `routers/sales.py`.
  Two MongoDB aggregations (a `$facet` over sales in the period + payments by payment date) return only
  totals, top-N lists and a monthly series (~4 KB before gzip, whatever the customer count). Never return
  customer documents from it; add a facet instead. The page (`pages/SalesPage.jsx`) keeps answers for the
  visit and draws its chart in plain SVG (no chart library).
- A sale counts on the registered date (portal date, else CONSUMER_APP_DATE, else the India day of `created_at`). Money is SYSTEM_COST.
  FY = 1 April–31 March; running periods compare with the same stretch of the previous period.
- Tests: `backend/tests/test_sales.py` (needs `pip install mongomock`; mongomock lacks `$substrCP` and
  `$dateToString` timezones, so the pipeline uses `$substr` and tests give every customer an app date).

### Invoices (admin only, `invoices:manage`)
- `GET /api/invoices/{customer_id}`       — customer details, received total, the saved invoice (+ `totals`) or a pre-filled `draft`
- `PUT /api/invoices/{customer_id}`       — save `{date, total, customer_gstin?, lines[], base_updated_at}`; a new invoice is numbered here (`INV/<FY>/5000…`)
- `PUT /api/invoices/{customer_id}/mark`  — `{what: sent|printed}`

### Worker payments (admin only for now; `worker_payments:record`, the last three `worker_payments:manage`)
- `GET /api/worker-payments` · `GET .../worker/{id}` · `GET .../customer/{id}` · `PUT .../customer/{id}/gattu` `{count, base}`
- `POST /api/worker-payments` · `PUT .../{id}` — `{worker_id, amount, date, mode, note, client_key?, confirm_duplicate?, base?}`
- `DELETE .../{id}` · `PUT .../settings` `{start, rates_from, rates, base}` · `PUT .../opening/{worker_id}` `{amount, base}`

### Users (admin only)
- `GET /api/users`                   — list users + available roles
- `PUT /api/users/{id}`              — set `roles[]`, `is_active`, `email` (→ unverified), `username`, `name` (renamed everywhere)

### Catalog (dealer & equipment dropdowns)
- `GET  /api/catalog`                — all lists (incl. hidden items, flagged); any customer-form/installations user
- `POST /api/catalog`                — add `{type, value, warranty?, parent?}` (admin; `parent` = a city's district)
- `PUT  /api/catalog/{id}`           — rename (`value`) / change `warranty` / `active` / `parent` / `phone` (admin)
- `GET  /api/catalog/{id}/usage`     — customers using it (+ with documents, sample names), cities, can rename / delete (admin)
- `DELETE /api/catalog/{id}`         — only while nothing uses it, else 409 (admin). Tests: `backend/tests/test_catalog_edit.py`

### Customers
- `GET    /api/customers`         — list with search + pagination + `sort`
  (registered_desc (default)/registered_asc/newest/oldest/name/app_date_desc/app_date_asc/cost_desc/cost_asc/capacity_desc/portal_date_desc/portal_date_asc)
- `POST   /api/customers`         — create new customer
- `GET    /api/customers/{id}`    — get one
- `PUT    /api/customers/{id}`    — update
- `DELETE /api/customers/{id}`    — delete

### Documents
- `POST /api/documents/generate/{customer_id}`  — trigger doc generation. **Each document waits only for its own blank
  details** (`documents_on_hold` in `doc_generation.py`; files delivered as one wait together, `DELIVERED_TOGETHER`: WCR +
  Aadhaar Declaration, NP Agreement + its first page): no application no / Aadhaar no / inverter serial = no WCR + Aadhaar,
  no email / installation date = no Annexure-1, the rest are made. The 422 missing-fields popup comes only when no
  document can be made (`generation_blocked`; any of its boxes may stay blank) or, for a signed customer (whole set or
  nothing), when anything but the `AFTER_INSTALLATION_FIELDS` is missing. The answer's `held_message` is shown as a toast;
  the run stores `docs_held` [{document, fields}] (cleared by a full run; badge "Partly made", listed in the details panel).
  `send-link` makes the documents itself when they were never made, failed, or a detail changed (409 `refreshing`), and refuses (400) while `docs_held` and the details are still blank, and remakes the documents first
  (409 `refreshing`) once they are filled in. Tests: `backend/tests/test_docs_held.py`.
- **Documents window** (Customers row → **Documents**, which replaced the Generate button; `components/DocumentsModal.jsx`,
  `routers/office_docs.py`, `services/office_docs.py`; `documents:manage`): the full signed set made in the office, beside the
  signing link. 1 Details (blank ones with the documents that need them; nothing filled in by itself but the agreement cost, a
  suggestion until saved), 2 Signature (the same
  `agreement_signature` the Agreement window saves), 3 Aadhaar front / back (`PUT /api/office-docs/{id}/aadhaar/{side}`, cropped
  in `SignaturePicker` with `kind={AADHAAR}`, `uploads/office_aadhar_<side>.jpg` + `office_aadhaar`), 4 Agreement (opens its
  window). **Build and download** (`POST .../build {agreed}`) needs every detail, the stamped page, the signature, both Aadhaar
  photos and, once per signature, the tick "The customer has agreed to use this signature on all documents"
  (`office_signing` {at, by, agreed…, images}); it goes through `make_documents`, sets `signed` + `signed_by: "office"` and ticks
  Documents Ready. **Only signed documents can be downloaded** (`require_signed` in `routers/documents.py`: `/links`, `/zip` and
  the old `np-agreement` routes answer 409 with the reason until `effective_signing_status` is `signed`, and while documents are
  being made; the row's Download is greyed out). Before signing only a BANK_LOAN customer's **Quotation** can be downloaded (its button in
  this window; `GET /api/documents/quotation/{id}`), page 1 for the stamp paper and the signed agreement (Agreement window). **The signing link wins**: a submit sets `signed_by: "customer"` +
  `link_signed_at`, its signature / Aadhaar are used on every document including the agreement (`link_signed`), and the office
  can't change them (409; send a new link). `docs_values` (internal) = the details printed;
  `docs_changed` in customer answers lists what changed since (badge "Build again"; none for documents made before this).
  An office build and a link submit never overlap (409). Shared window pieces: `components/DocumentWindow.jsx`. Tests:
  `backend/tests/test_office_docs.py`.
  **Commercial: the NP Agreement is optional** (`agreement_optional` / `agreement_wanted` / `required_fields_for` in
  `doc_generation.py`; JS `agreementOptional` in `utils/customerFields.js`): it is part of a Commercial customer's documents
  only once its stamped page 1 is uploaded. Until then both agreement files are left out (not "held") and nothing waits for the
  page, AGREEMENT_SYSTEM_COST or the "Stamp page pending" badge: Build, the signing link and Download go through. Adding or
  removing the page after a build lists "Agreement" in `docs_changed` ("Build again"). Residential or a blank type: always
  needed. Use `required_fields_for(customer)`, not `required_fields_by_document()`, for what a customer's documents need.
- **Agreement on its own** (Customers row → **Agreement**; `components/AgreementModal.jsx`, `routers/agreement.py`,
  `services/agreement.py`; `documents:manage`): the NP Agreement without Generate, the signing link or Aadhaar photos.
  Three steps: **1 Details** — `GET /api/agreement/{id}` lists `AGREEMENT_FIELDS` and the blank ones; **the user fills those
  in; the only suggestion is a blank AGREEMENT_SYSTEM_COST, whose box starts as SYSTEM_COST for a
  BANK_LOAN customer (blank without one), else ₹1,60,000 (`suggestedCost` in `DocumentWindow.jsx`, Documents window too) and is saved only by Save details** (`PUT /api/customers/{id}`; some may be saved now, the rest later).
  **2 Page 1 on stamp paper** — `POST .../pdf {part: "first_page"}` prints page 1 only and waits only for its own details
  (`first_page_fields`: name, consumer no, application date, DISCOM office; never the cost); the stamped page comes back in
  the same window through the usual `POST /api/uploads/{id}/np-stamp` (PDF, or a photo made into a one-page PDF;
  **only page 1 of a longer PDF is kept**, `first_page_only`, and every join uses only page 1 of older stored uploads).
  **3 Signature** — `PUT|DELETE .../signature`, the photo the customer sent on WhatsApp (cropped / turned / cleaned in the
  browser, `utils/signatureImage.js`, the signing page's ballpoint-blue clean-up, `SIG_INK`: change both; `components/SignaturePicker.jsx`: a photo of a whole page is zoomed —
  wheel, pinch, buttons, double tap — and moved under a frame whose edges pull in; what is inside the frame is used), stored as
  `uploads/agreement_signature.png` + `agreement_signature {at, by}`; a customer signed through the link uses that signature.
  Then **Download agreement** (`{part: "complete"}`): stamped page + the rest with the signature, made fresh each time;
  refused (400) until both are in. It never changes `signing_status`, and these files are never in the Download bundle.
  Printing stores `agreement_page {at, values}` and the stamped upload `np_stamp_page {at, values}` (both internal): a page 1
  detail changed since shows "Print page 1 again" (`changed_since_print`; a warning, nothing is blocked). Row badge
  (`agreementStatus` in `CustomerTable.jsx`; customer answers carry `agreement_missing`, `agreement_reprint`): Details missing / Print page 1 again / Stamp + sign
  pending / Stamp page pending / Signature pending / Agreement ready, only at portal stage "agreement" (or not on the
  portal but begun) and not once Signed. Activity `agreement_made` (`part`), `agreement_signature_saved|removed`.
  Tests: `backend/tests/test_agreement.py`.
- **Customer quotation** (bank loans; every customer): `/links` also answers `quotation` =
  `customer_quotation(customer)` (`models/quotation.py`): the Quotations page's fields from the record — name,
  address + PIN, mobile, SOLAR_CAPACITY, type, phase, inverter / panels + guarantees, **SYSTEM_COST** as the total
  (the one place the real price prints; documents templates still never carry it), subsidy = `customer_subsidy`,
  panel type `DEFAULT_PANEL_TYPE`, units = kW × `UNITS_PER_KW` (120), our header, cable by kW, **no date** (the PDF
  leaves the date line out when `date` is null) — or `{missing}` (shown as a toast). The browser draws it with
  `buildQuotationPdf` and adds `8_<Name>_Quotation.pdf` to the Download zip (`quotationEntry` in
  `utils/directDownload.js`); not saved in `quotations`, not in the signing bundle or the server `/zip` fallback.
  Tests: `backend/tests/test_customer_quotation.py`.
- `GET  /api/documents/status/{customer_id}`    — check status
- `GET  /api/documents/download/{customer_id}/zip`  — zip download all docs (signed customers only, 409 otherwise)
- `GET  /api/documents/download/{customer_id}/links` — the same bundle as short-lived R2 links
  (`{name, url, stamp_url?}`); the browser downloads them, puts the first page in front of the NP
  Agreement (pdf-lib) and zips them (fflate) — `utils/directDownload.js`. The first page is the
  stamped upload, or the generated (unstamped) first page until one is uploaded (`bundle_plan`), so
  the agreement is always whole. Never both. The server-built `/zip`
  is only the fallback. **Every file is a PDF named number + customer name + document**, numbered in the order of the DISCOM portal's
  upload list (`ZIP_ORDER` / `zip_name` in `doc_generation.py`; fixed numbers, a missing document leaves a gap; R2 file names
  carry no number): `1_<Name>_WCR_Aadhar.pdf`, `2_…_Annexure_1`, `3_…_DCR`, `4_…_Annexure_3`, `5_…_Datasheet`,
  `6_…_Installation_Photo`, then `7_…_NP_Agreement`, `8_…_Quotation` (its number is also in `directDownload.js`); the zip is
  `<Name>_documents.zip`. The signing page's download (after "Signed") is the same bundle (`bundle_plan`). Upload previews (`/uploads/{id}/{kind}/link`) open R2 links too.
  **Datasheet** (`services/datasheets.py`; admin download only, never in `bundle_plan` / the signing page): `/links` also
  answers `datasheet` = `{name: 5_<Name>_Datasheet.pdf, urls: [inverter sheet, panel sheet]}` or `{missing: "Datasheet not
  added: …"}` (shown as a toast). Picked fresh on each download (nothing stored on the customer) from INVERTER_MAKE +
  INVERTER_CAPACITY and PANEL_COMPANY + PANEL_WATT: make matched with case/spaces ignored ("Vikram Solar" takes a
  "Vikram" sheet), size inside the sheet's range, the **higher range wins** where two overlap, and **both sheets or
  nothing**. The browser joins them (inverter first) into the zip; the server zip (fallback) joins them with PyMuPDF.
  Sheets: source PDFs in `backend/Data sheet/` named `<Make> <min> to <max>.pdf` (≥ 100 = panel W, else inverter kW;
  spelling fixes in `MAKE_ALIASES`); `python scripts/build_datasheets.py build` compresses each to ~150 KB into
  `datasheets_build/` (a vector sheet that won't shrink becomes a picture of itself if that fits; fails if the biggest
  inverter + panel pair is over 300 KB), `upload` puts them in R2 `datasheets/` and writes `DOCS/datasheets/index.json`
  (commit it: the app picks only from it). Tests: `backend/tests/test_datasheets.py`.
- `GET  /api/documents/download/{customer_id}/np-agreement[/links]`, `.../np-first-page[/link]` — older print routes, kept for
  pages opened before; the app prints through Agreement (above). The first page goes on stamp paper and comes back as the
  stamped upload. Why: Render bills every byte the API sends out;
  R2 downloads are free. Keep new file downloads on links, never streamed through the API.

### Site work
- `GET  /api/site/{token}` · `POST /api/site/{token}/upload-urls` · `POST /api/site/{token}/send/{part}` — the worker's
  link (public, token-authorised; `X-Site-Device` / `device_key` = the phone)
- `POST /api/site-links` `{worker, customer_ids, job?}` (Today's Send: that worker's link per customer, null where nothing is
  assigned to them; + `worker_phone`) · `DELETE /api/site-link/{customer_id}[?worker=]` · `GET /api/site-work` (paged: `view`
  back | waiting, `search`, `worker`, `job`, `look`, `sort`, `page`, `limit`; back rows carry `jobs` = a line per part: worker,
  status sent / opened / link_sent / assigned / none, step done; answers `counts` {back, look, waiting}) ·
  `GET /api/site-work/summary` · `GET /api/site-work/team?date_from=&date_to=` ·
  `GET /api/site-work/days?date_from=&date_to=&search=&worker=` · `GET /api/site-work/{id}` ·
  `PUT /api/site-work/{id}/panels` `{serials, base}` · `PUT /api/site-work/{id}/inverter` `{value, base}` ·
  `POST /api/site-work/{id}/panels/use-photo` · `POST /api/site-work/{id}/{part}/clear-owner` ·
  `PUT /api/site-work/{id}/{part}/rotate` `{slot, degrees}` · `PUT` `{seen}` / `DELETE /api/site-work/{id}/opened` ·
  `GET|POST /api/site-work/{id}/reset` `{parts, untick, base, cancel_links}` — admin (`site:review`)

### Inverter photos
- `GET /api/inverter-photo/{token}` · `POST .../upload-urls` · `POST .../send` `{id, front: {geo, taken_at}, serial: {geo, taken_at}}` — the customer's link (public)
- `GET /api/inverter-photos?state&search&dealer&city&period&inverter&portal&page&limit` · `POST .../links` · `POST .../send` `{customer_ids}` ·
  `POST .../refresh` · `PUT .../uploaded` `{customer_ids, on}` · `PUT .../{id}/sent` `{via}` · `POST .../{id}/upload-urls` ·
  `PUT .../{id}/photo` · `PUT .../{id}/check` `{photo_id, ok, reason?}` — admin (`site:review`)

### Portal page (admin only, `subsidy:check`)
- `POST /api/subsidy-check` (multipart `files`: the application list .xlsx and/or the MIS .csv; `file` still taken) — sync every customer's portal status, compare subsidies (MIS only), save the check, answer it
- `GET  /api/subsidy-check` — past checks · `GET /api/subsidy-check/{id}` — one with its lists
- `POST /api/subsidy-check/{id}/mark` — `{customer_ids}`: tick Subsidy Received with the portal date (or today, until the MIS has it)
- `GET  /api/subsidy-check/received?date_from&date_to&by=portal|ticked` — the day-wise sheet's customers
- `POST /api/subsidy-check/{id}/not-yet` — `{customer_id, on}`: checked on the portal by hand, not there yet

### Release order (admin only, `release_orders:send`)
- `GET /api/release-order/{customer_id}` · `PUT .../photo` (multipart `file`) · `PUT .../sent` `{what: message|photo}`

### Bank letter
- `GET /api/bank-letter/{customer_id}`          — the letter's values + panel serials (+ source, warnings)
- `PUT /api/bank-letter/{customer_id}/serials`  — `{serials}` (list or text): type / correct them by hand

### Signing
- `POST /api/signing/send-link/{customer_id}`   — makes a 72 h link and returns it (`{url, token, expires_at,
  customer_name, phone, email}`); **sends nothing**. The link goes out on WhatsApp like quotations/receipts:
  `components/SigningLinkModal.jsx` opens wa.me/<CONSUMER_PHONE> with the message (`utils/signingMessage.js`)
  and the admin taps Send there. Needs a 10-digit CONSUMER_PHONE and CONSUMER_EMAIL (the OTP is still emailed)
  and the stamped NP page. Leaves `signing_status` alone.
- `PUT  /api/signing/sent/{customer_id}`        — `{token, via: whatsapp|copy}`: the admin tapped Send on WhatsApp
  (or Copy). We can't know they pressed Send in WhatsApp, so this tap is what's recorded: `signing_status: sent`
  (a signed customer stays signed), `signing_link_sent_at/_by/_via`, activity `signing_link_sent`.
  Tests: `backend/tests/test_signing_link.py`.
- `GET  /api/signing/verify/{token}`            — load signing page data (`email_masked`: the OTP's
  address as `ra•••••l@gmail.com`, shown on step 1; the full address is never sent). Each document
  carries `overlay` = `preview_image_layout(doc_type)` (`{pages, boxes:[{field, page, box}]}` from the
  PDF field maps): the reviewed PDFs were generated before signing, so the page draws the customer's
  signature / Aadhaar onto each preview page at those boxes (shifted by the stamped page in front of
  the NP Agreement). The real documents get them only from the regeneration after submit.
  `otp_verified` says the code was already entered on this link. The page keeps its progress in
  `localStorage` (`signing.progress.<token>`, 72 h: step, signature, Aadhaar photos, documents read) and,
  reopened, restores it; it skips the OTP step (and sends no new code, which would reset the flag) only
  when both this device saved it as verified and `otp_verified` is true. Cleared on submit, or on a
  409/410 from verify; "Start over" clears it. Each step is a history entry, so Back goes to the
  previous step (and closes an open document first).
- **OTP on/off** — env `SIGNING_OTP_REQUIRED` (`core/config.py`, default `false` for now — OTP off; in `render.yaml`; restart to
  apply). `false` = the link opens straight away: `verify` answers `otp_required: false` + `otp_verified: true`,
  the page's step 1 becomes "Check your details" + Continue (no code boxes, `showNoOtpStart`), `send-otp` /
  `verify-otp` answer success and email nothing, `submit` skips the OTP check, `send-link` needs no
  CONSUMER_EMAIL and returns `otp_required` (the WhatsApp message drops its OTP line). The link is then the only
  check. Signings made so are marked `otp_skipped` (submission + `customer_signed` / `signing_link_sent`
  activity, "no OTP" on the Activity page). Tests: `test_signing_otp.py` (`OtpSwitchedOffTest`), `test_signing_link.py`.
- `POST /api/signing/send-otp/{token}`          — email the OTP (`?force=true` = Resend). Like the account codes: a
  6-digit `secrets` code, only its HMAC stored (`otp_hash`), 10 minutes, a new code on each send (the old one stops
  working), 60 s between sends (429), at most 5 sends per link per hour; a page reload doesn't email again
- `POST /api/signing/verify-otp/{token}`        — verify OTP: each guess counted atomically (`otp_attempts`); after 5
  wrong ones the code is thrown away (Resend). Tests: `backend/tests/test_signing_otp.py`
- `POST /api/signing/submit/{token}`            — submit signature + Aadhaar (front/back; all three required, 422
  otherwise; `finalizing` until the signed documents exist, see "Signed status") and an optional
  `installation_photo` (the Aadhaar step's "Solar installation photo" card: full-screen camera — what the
  screen shows is kept, Retake / Use photo — or Upload; shrunk in the page to ≤1600 px / ≤280 KB, kept in
  the saved progress). It becomes the customer's installation photo document (`store_installation_photo`
  in `routers/uploads.py`, replacing an office upload); a bad photo never stops the signing. The
  regeneration that embeds them gets the images directly (`generate_for_customer(customer, image_bytes)`),
  not by reading them back from R2. The page's Aadhaar step has "Take photo" (live rear camera; the
  phone's camera app via `capture` where there's no live camera) and "Upload". A camera photo (Aadhaar
  or signature) is cut to the on-screen guide frame (`cropVideoToGuide`) and used directly — no manual
  crop; the zoom/pinch cropper is for Aadhaar gallery uploads and for the camera signature's Re-fit / Adjust (from the full frame).
  Drawn and camera signatures are cleaned like a doc-scanner app (`applyBWAndFindBounds` in
  `frontend/public/signing.html`): paper → white, ink → ballpoint blue `SIG_INK` with soft edges (not hard black).
  An **uploaded** signature is used as it is (`handleUpload` → `signatureAsUploaded`): any shape, its own ink colours,
  no crop box, no recolouring — only turned upright (EXIF), the blank paper around the ink cut off
  (`signatureInkBounds`: ink = darker than Otsu and the paper shade − 60, outer 0.1% of ink ignored for specks, 4%
  margin), near-white paper set to pure white (`SIG_PAPER_GAP`), and fitted into 480×240 px (`SIG_UPLOAD_MAX_W/H`,
  ~430 dpi in the documents' 90×40 pt box; bigger pushed the NP Agreement past its 200 KB budget). A picture with
  no ink is refused on the page. The documents fit any shape into the box keeping its proportions.
- `GET  /api/signing/status/{customer_id}`      — check signing status
- `GET  /api/signing/download/{token}/links`   — signed bundle as R2 links (signing page zips them;
  425 while the post-submit regeneration runs, 503 if it failed — never the unsigned files). The done
  page polls it every 3 s (up to 6 min, `waitUntilReady`) and shows the Download button only on a 200.
  The preview overlay paints each image box white before drawing, so a document signed before (link
  sent again) shows only the new signature / Aadhaar;
  `/signing/download/{token}` is the fallback). With `R2_PRESIGNED_REVIEW` on, `verify` gives each
  document a `url`, and the stamped NP Agreement `parts` (stamp + agreement links) to join in the page.

---

## Document Templates

(DCR is not generated — the admin uploads the government portal DCR PDF.)

Location: `backend/DOCS/`

| Key | File |
|-----|------|
| Annexure_1 | TEMPELATE_Annexure.docx |
| Aadhar | Aadhar.docx |
| WCR | WCR.docx |
| Annexure_3 | Annexure-3-Net-Metering.docx |
| NP_Agreement | np_agreement.docx |

Placeholder format in templates: `${FIELD_NAME}$`

How values print is decided only in `backend/app/services/formatting.py` (used by document
generation and the Customer Details sheet): dates DD-MM-YYYY, money `1,50,000`, guarantees `10 YEAR`.
Capacities and watts carry their unit on documents: a full marker (table cell) prints `3.3 kW`,
`600 W`, total panel capacity `3.6 kWp` (`document_value_with_unit`); a short marker inside a sentence
whose template already has the unit after it (`${KW}$ kWp`, `${WP}$ WP`, `${IKW}$ KW model`) prints the
bare number, except `SHORT_MARKERS_WITH_UNIT` (`${TPC}$`). PDF field maps keep a short marker's name as
`"marker"` so the PDF engine looks up the same text. `test_doc_layout.UnitTest` fails on a bare number
or a doubled unit.

---

## Key Conventions

- All API responses follow `{ success: bool, data: ..., message: str }` format
- JWT sent as `Authorization: Bearer` from `localStorage` (no cookies — see Authentication)
- Generated docs folder: `generated_docs/{mongo_id}_{sanitized_consumer_name}/`
- Signing links: `/sign/{unique_token}` — token expires in 72 hours
- OTP / account codes: 6-digit, valid for 10 minutes
- Frontend uses `#1a3a2a` as primary accent color (matching existing signing page)
- All dates stored as ISO strings in MongoDB, formatted DD-MM-YYYY in documents
- "Today" defaults use India's day, never the server's UTC day: `core/localtime.local_today()` on
  the server, local date parts (not `toISOString()`) in the browser

---

## Environment Variables

Backend `.env`:
```
MONGODB_URI=mongodb+srv://...
JWT_SECRET=your_secret_key        # 32+ random chars: python -c "import secrets; print(secrets.token_urlsafe(48))"
JWT_EXPIRE_HOURS=24
BREVO_API_KEY=xkeysib-...          # Brevo > SMTP & API > API keys
FROM_EMAIL=you@yourdomain.com      # must be a verified sender in Brevo
FROM_NAME=Rajlaxmi Agency
BASE_URL=http://localhost:8000
FRONTEND_URL=http://localhost:5173
DIGEST_KEY=                        # 32+ random chars; same value as the GitHub secret DIGEST_KEY
```

Frontend (Cloudflare Pages project settings, Production + Preview; build fails without it):
```
VITE_API_URL=https://autofill-blgf.onrender.com
```
Leave it unset locally: `npm run dev` proxies `/api` to the local backend.

---

## Development Notes

- Back up / wipe / restore customer data with `backend/scripts/customer_data.py`
  (`export [--with-files]`, `delete --backup DIR`, `import --backup DIR [--dry-run]`).
  Backups go to `backend/backups/` (gitignored — they contain customer data). Import
  converts old free-text values to the typed format.
- Before any bulk change (import, migration) take an exact snapshot with `backend/scripts/db_backup.py`
  (`backup`, `verify --backup DIR [--db NAME]`, `restore --backup DIR [--target-db NAME_test]`,
  `drop-test-db`). Restore replaces customers, signing_submissions, catalog_items, quotations and worker_payments
  (users only with `--include-users`), snapshots the live state first, and asks for RESTORE.
  No R2 files. Tests: `backend/tests/test_db_backup.py`.
- **LibreOffice is not in the Docker image.** The old DOCX pipeline (`libreoffice --headless --convert-to pdf`) is still in
  `doc_generation.py` but only runs with `DOCGEN_ENGINE=docx`, which needs the apt lines put back (commented in the
  Dockerfile). Locally `scripts/build_pdf_templates.py` still uses Word or LibreOffice.
- **PDF-template engine (the only one in production):** `DOCGEN_ENGINE=pdf` (the default, also in `render.yaml`): every document is filled from its prebuilt template in `backend/DOCS/pdf/` by `app/services/pdf_fill.py` (ms, no LibreOffice). The DOCX stays the editable source: after editing one, run `venv\Scripts\python scripts\build_pdf_templates.py [KEY ...]` (uses Word if installed) and commit `DOCS/pdf/`. Leave blank space after each `${FIELD}$` in Word — that space is the value's box. Reserve it with non-breaking spaces (Ctrl+Shift+Space) right after the marker, or put a long value on its own line with Shift+Enter; plain spaces get squeezed by justification. Hand tweaks go in `DOCS/pdf/overrides.json` (survives rebuilds). Preview: `python docgen_test.py --engine pdf --boxes`. A PDF template missing or older than its DOCX makes generation fail with `TemplateNotReady` before anything in R2 is touched (no DOCX fallback; `templates_not_ready()`), and fails `tests/test_pdf_templates.py`.
- **Server limits** (`services/pdf_work.py`): at most `DOCGEN_MAX_PARALLEL` (default 2) generations run at once, the rest
  wait (never refused) — Render's ~0.1 CPU doesn't finish more at once any sooner. All PyMuPDF work (filling, merging,
  compressing, DCR reading, the Customer Details sheet) goes through `run_pdf(fn, ...)`: a worker thread holding one
  app-wide lock, because PyMuPDF isn't thread-safe, and empties MuPDF's cache afterwards (it kept up to 256 MB of closed files,
  which with the app's ~130 MB came close to Render's 512 MB). New PyMuPDF code called from a request uses `run_pdf`, never `asyncio.to_thread`.
- **Startup** (`core/database.py`): a normal wake-up is **one database read** (the `app_meta._id="startup_jobs"`
  marker; no ping). The one-off data jobs (user role/email migrations, catalog renames + seed,
  `sync_registered_dates`, `sync_new_from_date`) and index work run only when `startup_jobs_fingerprint()` differs
  from the marker — it changes with `INDEXES`, `DROPPED_INDEXES`, `DROPPED_COLLECTIONS`, `RENAMED_VALUES`, the
  default lists, `NEW_FROM`, or a bump of `STARTUP_JOBS_VERSION` (bump it when you change or add a job).
  **Every index lives in the `INDEXES` list** (collection, keys, options) — add a new one there, never as a
  `create_index` call elsewhere; retired ones go in `DROPPED_INDEXES`, removed features' collections in
  `DROPPED_COLLECTIONS` (dropped only while empty). An index lives in Atlas until dropped, so creating it once per
  change is enough; the marker is saved only when every index was created (a unique index blocked by duplicates is
  retried on the next start and logged). Render's sleep makes startup run on many first requests, so keep heavy
  work out of it. `db_backup.py restore` and `customer_data.py import` call `forget_startup_jobs` so the next boot
  repairs their data and indexes. Tests: `backend/tests/test_render_runtime.py`.
  **Template rules** (`backend/DOCS/FIELD_SPACING.md`): a marker's width in Word is the value's room, so
  inside a sentence use a short marker (`SHORT_MARKERS` in `doc_generation.py`: `${KW}$`, `${APPDT}$`,
  `${COST}$`, `${CONNO}$`…; both engines accept short and full names); name and address get their own
  line/cell. `${VENDOR_STAMP}$` = `DOCS/vendor_stamp.png`, the signed stamp, 1 inch square, at the vendor's
  signature place (WCR, Annexure-1, Aadhaar, NP Agreement). The stamp, `${CUSTOMER_SIGN}$` and the
  Aadhaar images float in both engines (`FLOATING_IMAGES`): bottom on the marker's line, growing up, so
  leave that much blank space above the marker. The DOCX engine replaces only a marker's own runs
  (`process_paragraph`), keeping the rest of the paragraph's formatting. PDF sans values print in Carlito
  Bold (= Calibri widths, `DOCS/pdf/fonts/`). Check boxes against the longest values with
  `python scripts/field_space_report.py --fill DIR`. Tests: `tests/test_doc_layout.py`.
- **Every document stays under 300 KB** (`services/compress.py`, `DOC_MAX_BYTES`): generation runs each
  produced PDF through `fit_pdf_under` (a clean re-save, then photos recompressed at falling dpi/quality
  until it fits; text, drawings and images with transparency — signature, vendor stamp — untouched; a PDF
  already small enough is left as it is). Admin uploads too: the installation photo becomes a one-page A4
  PDF under 300 KB (`image_to_pdf`; the Upload Documents window also has **Take photo**, a full-screen
  camera, `components/FullScreenCamera.jsx`, and on a computer each of its three slots takes a file dragged onto it —
  one file, of the slot's type (`fitsSlot` in `UploadsModal.jsx`), else a toast; a drop outside a slot is ignored), the DCR is fitted under 300 KB and the stamped NP page under
  `NP_STAMP_MAX_BYTES` = 100 KB (it is delivered in front of the NP Agreement, which gets
  `NP_AGREEMENT_MAX_BYTES` = 200 KB, so the joined file stays under 300 KB; budgets per file name in
  `pdf_budget`, `doc_generation.py`). Upload answers say the size. Order of work while over: clean re-save,
  fonts cut to the letters used (`subset_fonts`), then every image — transparent ones too (the portal DCR's
  logo and digit watermark carry masks; the picture and mask are both scaled down, mask kept), grey ones
  stored as one channel, each as JPEG or Flate whichever is smaller. Files stored before this:
  `python scripts/shrink_stored_docs.py list` / `run` (asks for SHRINK; originals saved to
  `backups/shrink-<time>/` first). Tests: `backend/tests/test_compress.py`.
- **`DOCS_VERSION`** (`doc_generation.py`): bump it whenever what the documents print changes. Every
  generation stores it as `docs_version`; `send-link` remakes documents with an older (or no) version
  first — 409 `{message, refreshing: true}` while that runs, and `SigningLinkModal` retries every 3 s — so
  the customer never reviews an out-of-date layout (e.g. without units). A customer missing required
  fields keeps the old documents.
- Generated files stored in Cloudflare R2 (S3-compatible). Never commit customer data.
- **R2 housekeeping** (`services/storage.py`; tests `backend/tests/test_r2_storage.py`): everything of a
  customer is under `customers/<id>/` (generated PDFs, `uploads/`, signature, Aadhaar photos). Deleting a
  customer deletes that folder (best effort, after the DB delete; a failure is logged). `delete_prefix`
  refuses anything but one customer folder. Regeneration uploads the new PDFs first and only then removes
  old ones it didn't overwrite (`stale_pdf_keys`; nothing when nothing was produced), and refreshes a
  stored `signing_manifest` (`manifest_refresh`: file names carry the customer's name). `object_exists`
  returns False only for a real 404 and raises on other R2 errors, and `uploaded_docs_present` is one LIST
  of `uploads/`, so an R2 hiccup is never written into the upload flags. Folders whose customer is gone
  (from before this, or `customer_data.py delete`, which leaves R2 alone): `python scripts/r2_orphans.py
  list` / `delete` (asks for DELETE; keeps folders a local backup names unless `--include-backed-up`).
- Render's free plan includes 5 GB/month of outbound bandwidth for the whole workspace (answers
  to browsers + data the server pushes to R2/MongoDB/Brevo; incoming data is free). Keep bytes off
  Render: `core/compression.py` gzips JSON/text answers only (PDFs and zips pass through), the CORS
  check is cached 2 h (`max_age=7200`), the installation photo is shrunk in the browser to a 1280 px JPEG before upload
  (`utils/shrinkImage.js`) and stored as a PDF under 300 KB (≤1600 px), and Aadhaar
  photos at ≤1000 px. `R2_PRESIGNED_REVIEW=true` (set in `render.yaml` and on Render; needs
  `python scripts/configure_r2_cors.py` once) makes the signing page load documents straight from R2. Tests: `backend/tests/test_bandwidth.py`.
- Templates in `DOCS/` are committed to the repo (no customer data in them).
- MongoDB Atlas free tier (M0) supports up to 512 MB — sufficient for metadata. Files stored in R2, not MongoDB.
- Deployment: Frontend → Cloudflare Pages (static, no Functions), Backend → Render web service, DB → MongoDB Atlas.
