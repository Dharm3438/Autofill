# Site Capture: worker link for serial numbers and photos

Status: **v1 built** (see section 14 for what v1 includes and what is left for later).

## 1. Goal

Today, workers post panel and inverter photos to per-worker WhatsApp groups. The office reads the serials by
hand and picks the installation photo.

Instead, each customer gets **one link**, shared by everyone who works on that site. Workers enter the serial
numbers and photos there themselves. What they send is **saved straight into the customer record** and the
steps are marked done; there is no waiting for approval. The admin has a page to **review and correct**
everything.

**The panel serials matter most.** The admin copies them from here into the government portal, and the
portal produces the DCR from them. A DCR can't be changed once it's filled, so a wrong serial here becomes a
wrong DCR. Section 6 is built around preventing that.

## 2. Decisions so far

| Topic | Decision |
|---|---|
| Accept | **Auto.** Send saves into the customer and marks steps done. The admin reviews and edits afterwards. |
| Required | **Panel serials, inverter serial, customer installation photo.** All other photos are optional. |
| Steps marked done | Panel section → Solar Panels. Wiring section → the wiring group (Solar Wiring, Earthing + LA, ACDB, DCDB, Generation Meter). **Inverter → on any inverter send** (serial, label photo or just the photo); a missing serial is typed by the office afterwards, like the panel serials. |
| Panel serials | **Taken from site only.** The admin copies them to the portal (DCR). This list is the source, not a cross-check. |
| One link, many workers | Everyone uses the same link, but **nobody can change another worker's entries or photos**. |
| Link life | 7 days. |
| Who sends links / reviews | **Admin only** for now. |
| Photo retention | Forever. |
| Phones | Mostly Android; **one iPhone** (Hussain). Both must work. |

## 3. What the sample photos showed

ZXing (the same decoder the page would use) was run on 6 real photos:

| Item | Code | Content | Result |
|---|---|---|---|
| Panel, make A (`WS1026…`) | QR | the serial only | ✅ 3/3, including a night photo |
| Panel, make B (`4143…`) | Code-128 | the serial only (the `*30787` printed beside it is not in the code) | ✅ 3/3 |
| Inverter UTL GT-3.6K | Code-128 + 2 QR | Code-128 = serial `OXUS13626ALJ208`; the QR codes = WiFi serial and WiFi password | ⚠️ serial not read from the photo (thin bars, at an angle); the QR codes are the wrong values |

So:
- **Scan live, not from a saved photo.**
- One scanner reads QR and barcodes alike.
- **Per-make serial rules** stop a WiFi QR code from being taken as the inverter serial.
- Stray line-break characters are stripped.

## 4. The worker's flow

1. The admin sends the link: it's in the existing **Send** WhatsApp message on the Today page, and
   Installations → Manage gets a **Site link** button (copy / WhatsApp).
2. The worker opens `/site/<token>`.
   - The header shows name, address, phone, kW, panel count, panel and inverter make.
   - Three parts are shown, each with its state (Not started / Saved on phone / Uploading / ✓ Sent by
     Ramesh, 12-12):
     - **Panels**: serials + installation photo
     - **Wiring**: photos, all optional
     - **Inverter**: serial + photo
3. **"Who are you?"** is picked once on that phone (from the active Workers list), pre-selected from the
   Today page assignment. See section 5 for how this protects entries.
4. **Panels part**
   - One serial slot per panel (`NO_OF_PANEL`). **Scan panels** opens the camera in continuous mode: each
     beep fills the next empty slot.
   - Checks happen as each serial is scanned (section 6). A refused scan says why.
   - **Typing a serial by hand** is allowed only with a **photo of that label** (section 6).
   - **Customer installation photo** (required), from the camera or the gallery.
   - Send requires every slot filled. If the site really has a different number of panels: **"Panel count
     is different"** → enter the real count → slots adjust, and the admin is told.
5. **Wiring part**: optional photos for generation meter, ACDB, DCDB and earthing, plus "Other" (up to 3,
   each with a short label). **Send** is allowed with no photos at all; sending is what marks the wiring
   steps done.
6. **Inverter part**: scan the serial ("point at the barcode under MODEL"; the WiFi codes are refused), plus
   an optional inverter photo. Send marks the Inverter step done.
   - It can be done on a later visit, by the same or another worker, on the same link.
7. After Send, the part shows **✓ Sent** with the values.
   - The worker who sent it can still **change their own entries** until the link expires or the admin
     locks the part.
   - Parts sent by someone else are shown **read-only** ("Sent by Ramesh").

## 5. Who may change what (one shared link)

There are no logins for workers, so entries are protected **per phone + name**:

- On first use, the page creates a random **device key**, kept in the phone's storage, and the worker picks
  their name. Every send carries `{worker, device_key}`.
- **Ownership is per part** (Panels / Wiring / Inverter). The first person to send a part owns it. Each
  photo slot in the Wiring part is owned separately, so a second worker can add the earthing photo without
  touching the first worker's ACDB photo.
- **Only the same name on the same phone** can change an owned part or photo. Anyone else gets "Sent by
  Ramesh, ask the office to change it".
- **The admin can change anything** from the review page, and can **lock** a part (no one can change it
  from the link any more) or **reassign** it to another worker.
- If a phone is lost or changed, the admin edits on the worker's behalf, or clears the owner.

## 6. Panel serial accuracy (most important)

Every serial passes these checks before it's accepted on the phone, and the server checks them again:

1. **Scanned beats typed.** Scanned values are taken as they are.
   - **Typed** serials must be **entered twice** (they must match) **and** come with a **photo of that
     label** (~60 KB, a close crop).
   - The review page marks typed serials in amber, next to their photo.
2. **The make's format:** each panel company and inverter make on the Dropdown Lists gets a `serial_pattern`,
   e.g. make A `^WS\d{14}$`, make B `^\d{8}$`, UTL `^OXUS[0-9A-Z]{8,14}$`.
   - A serial that doesn't match is refused.
   - A make with no pattern yet accepts 6–30 letters/digits and shows "format not checked" in amber.
3. **No duplicates on the customer:** "Already scanned (slot 3)".
4. **Not on another customer:** a panel serial already saved for another customer is **refused** ("This
   panel is on Customer X"). The server keeps a unique index on panel serials.
5. **Count** = `NO_OF_PANEL`, or the stated site count. A difference is flagged.
6. **One make per customer:** every serial must fit the customer's `PANEL_COMPANY` pattern, which catches a
   panel from the wrong stock.

**On the review page:**
- **Copy serials**: one per line, in slot order, ready to paste into the portal.
- **Mark copied to portal**: locks the panel serials for everyone, admin included. Unlocking needs typing
  `UNLOCK`, because by then they may already be in the portal.
- **Once the DCR is uploaded:** its serials (`dcr.serials`) are compared with the site list, and any
  difference is shown in red.

## 7. Bad network and Render sleeping

The rule: **the phone keeps the data until the server confirms it, and photos never pass through Render.**

```
Phone (browser)                        Cloudflare Pages      Render API             R2
-----------------------------------    ----------------      ------------------     -----------
open /site/<token> ─────────────────▶  page (always awake)
                    ─────────────────────────────────────▶   GET /site/<token>
                                                              (wakes if asleep)
                    ◀─────────────────────────────────────   customer info + upload slots
capture photo → shrink → saved on phone
                    ───────────────────────────────────────────────────────────▶  PUT photo
                                                                                  (straight to R2)
Send (JSON, a few KB)               ─────────────────────▶   POST /site/<token>/<part>
                                                              checks photos exist, saves,
                                                              marks steps done
```

1. **The page comes from Cloudflare Pages**, so it opens immediately. A service worker caches the page and
   the scanner, so once it has been opened, it opens later with no signal too.
2. **The first call wakes Render.** It returns the customer header, the parts' states and one **upload URL
   per photo slot** (an R2 upload link, valid up to 7 days). While Render wakes ("Connecting…"), the worker
   can already scan and take photos.
3. **Everything is saved on the phone first** (IndexedDB): the worker, the serials, the shrunk photos.
   Closing the browser, a restart or a lost signal loses nothing, and reopening the link resumes.
4. **Photos upload straight to R2** whenever there is signal.
   - Each slot has a **fixed file name** (`customers/<id>/site/<part>/<slot>.jpg`), so a retry overwrites
     and never duplicates.
   - Each photo shows ✓ uploaded / ⏳ waiting for network.
5. **Send is a small JSON request**, retried until it succeeds. Sending twice is harmless (it's keyed by
   customer + part, and the latest wins).
6. **iPhone:**
   - Its browser has no built-in barcode reader, so the page loads the `zxing-wasm` scanner library (once,
     then it's cached).
   - It can't upload after the page is closed, so the page says **"Keep this page open until all ✓"**.
   - Android gets Background Sync later (uploads finish after closing).

**Photo sizes, shrunk on the phone:**

| Photo | Longest side | Target size |
|---|---|---|
| Installation photo | 1600 px | ≤ 280 KB |
| Other photos | 1280 px | ≤ 150 KB |
| Label photos (typed serials only) | — | ≈ 60 KB each |

About **0.5–1.3 MB per customer**.
- R2 can't cap an upload's size, so on Send the server checks sizes and refuses anything over 400 KB; the
  page shrinks it again and re-uploads.
- R2 CORS must allow `PUT` from the frontend (a one-time change in `configure_r2_cors.py`).

## 8. What Send writes (auto-accept)

| Part | Saves | Steps marked done (date = the send date, Done by = the worker) |
|---|---|---|
| Panels | `site_panels.serials` on the customer; installation photo → the customer's installation photo document (a PDF under 300 KB, as an upload is now) | Solar Panels |
| Wiring | the photos | Solar Wiring, Earthing + LA, ACDB, DCDB, Generation Meter |
| Inverter | `INVERTER_SR_NO` | Inverter |

**Rules:**
- **A step that is already done keeps its date and Done by.** Send never un-ticks anything.
- **If `INVERTER_SR_NO` already holds a different value**, it is **not overwritten**. The review page shows
  a conflict ("office: X, site: Y, pick one").
- **An installation photo already uploaded by the office** is not replaced. The site photo waits on the
  review page with **Use this one**.
- All writes follow the "saving at the same time" rules: field-level `$set`, and steps through
  `_change_steps`.

## 9. Admin review page

`/site-work` (admin only, `site:review`), in the sidebar under Customers.

- **Tabs:** Needs a look (new sends, typed serials, warnings, conflicts) / All / Locked. Filters: worker,
  part, date. Search: customer.
- **Grouped by worker** ("Ramesh · 4 today"), newest first. Each row: customer, part, time, chips (✓ 6/6
  serials, 2 typed, conflict…).
- **The detail panel shows:**
  - per part: who, when, how many sends
  - serials with ✓/⚠ per check, and the label photo for typed ones
  - all photos (tap for full size; R2 links, not through Render)
- **Edit anything:** serials, the installation photo choice, delete a photo, reassign the worker. Every edit
  confirms old → new (`useConfirm`) and is logged.
- **Actions:** **Copy serials**, **Mark copied to portal** (locks the serials), **Lock part / Unlock**,
  **Clear owner**.
- Manage gets a small "From site" line per part, with a link here. The Installations step chips get a 📷 dot
  when site data exists.

## 10. Data

New collection `site_parts`, one document per customer and part:

```
_id, customer_id, part ("panels" | "wiring" | "inverter"),
worker, device_key_hash,                       // owner; per-slot owners for wiring photos
serials: [{value, raw, format, how: scanned|typed, label_photo?}],
site_panel_count?, photos: {slot: {key, bytes, worker, device_key_hash, at}},
other_labels, sent_at, send_count, edits: [...],
locked, locked_at, locked_by, locked_by_name,
copied_to_portal_at?, copied_by?, copied_by_name?
```

On the customer:
- `site_link {token_hash, issued_at, expires_at, issued_by, cancelled_at?}`
- `site_panels {serials[], at, worker}`: the copy used by the bank letter fallback and the DCR comparison.

Also:
- **Indexes** (in `INDEXES`):
  - `site_parts (customer_id, part)` unique
  - `site_parts (sent_at)`, `site_parts (worker)`
  - a **unique multikey index on panel serials** (stops the same panel on two customers)
  - `customers.site_link.token_hash` sparse unique
- **Activity log:** `site_link_sent`, `site_part_sent` (the worker's name, the values, the steps ticked),
  `site_part_edited` (old → new), `site_part_locked`, `site_serials_copied`.
- **Names:** `locked_by_name` and `copied_by_name` sit next to their ids and are added to `rename_user`.
  Worker names follow the Workers-list rules (they can't be renamed).
- **R2:** everything stays under `customers/<id>/site/`, so deleting a customer removes it.
- **Backup:** `db_backup.py` includes `site_parts`.

## 11. API

Public, on the permission test allowlist; the token is checked in every call, and calls are rate limited:

| Method + path | Does |
|---|---|
| `GET  /api/site/{token}` | header, workers, parts with owner + values, upload URLs |
| `POST /api/site/{token}/upload-urls` | fresh URLs for given slots |
| `POST /api/site/{token}/check-serial` | `{part, value}` → ok / reason (format, duplicate, on another customer). Used online; the page also checks format and duplicates offline |
| `POST /api/site/{token}/{part}` | send `{worker, device_key, serials, photos, ...}` → 403 if not the owner, 409 if locked, 422 if a serial fails |

Admin (`site:review`):

| Method + path | Does |
|---|---|
| `POST /api/site-link/{customer_id}`, `DELETE …` | issue/reuse a link, cancel it |
| `GET /api/site-parts?worker=&part=&filter=` | the list |
| `GET /api/site-parts/{id}` | details + photo links + checks |
| `PUT /api/site-parts/{id}` | edit (with `base`, 409 if changed meanwhile) |
| `POST /api/site-parts/{id}/lock`, `/unlock`, `/copied`, `/clear-owner` | the actions above |

## 12. Build phases

0. **Scan test page** (admin). Scan one panel and one inverter of every make, see the raw code, and set
   each make's `serial_pattern`. (Half a day.)
1. **Link + worker page**: all three parts, saving on the phone, direct R2 uploads, auto-save to the
   customer and steps, the ownership rule. Test on Android **and Hussain's iPhone**.
2. **Review page**: grouped by worker, edits, Copy serials / copied-to-portal lock, conflicts, DCR
   comparison.
3. **Polish**: Today/Manage chips, Background Sync on Android.

Tests: `test_site_capture.py`, covering:
- link expiry and cancel
- the ownership rules (other worker / other phone refused, admin allowed)
- lock and copied-to-portal lock
- every serial check, including the same panel on another customer
- auto step marking (an already-done step is untouched)
- the inverter serial conflict
- concurrent sends of different parts
- size checks

## 13. Decisions (closed)

| # | Question | Decision |
|---|---|---|
| Q1 | Phone + name, or a PIN? | Phone + name. |
| Q2 | A panel serial already on another customer | **Refused** (site list or DCR of another customer). |
| Q3 | A label that won't scan | The worker sends **a photo of that panel's label**; the office types the serial on the review page. |
| Q4 | Locking | **Nothing is locked.** No "copied to portal" lock, no part lock. |
| Q5 | How long a worker can change their own part | **While the link is open** (7 days). |
| Q6 | Makes | Start with the sample photos; no per-make rules typed in yet (shapes are learned, section 14). |

## 14. What v1 includes

- `/site/<token>` worker page: the three parts, the worker's name, live scanning (Android's built-in reader, the
  zxing-wasm reader on iPhone), a label-photo fallback per panel and for the inverter, saved on the phone (IndexedDB),
  photos uploaded straight to R2, Send retried until it goes.
- A send is saved at once: panel serials, inverter serial, installation photo, steps ticked (section 8).
- Ownership: same name + same phone; the admin can let someone else send.
- `/site-work` review page: grouped by worker, Needs a look, type serials from label photos, correct serials,
  inverter conflict, use the site photo, Copy serials for portal, DCR comparison.
- Installations → Manage → **Site link** (WhatsApp to the assigned worker, copy, new link, cancel).

Changed from the plan:
- **Serial formats are learned, not typed in.** Each make's usual shape (length + leading letters) comes from
  earlier customers' serials, and a serial that doesn't fit is a warning, not a refusal.
- **Inverter QR codes are refused** unless they fit that make's learned shape, because UTL's QR codes are the WiFi
  serial and password. Workers scan the barcode under MODEL, or send a label photo.
- **Typed serials don't exist.** The worker either scans or sends a label photo, so worker typing errors can't
  happen.

Not yet:
- an offline service worker (the page must be opened once with signal)
- the link in the Today page's WhatsApp messages
- Background Sync
- per-make serial rules on the Dropdown Lists

**Setup before use:** run `python scripts/configure_r2_cors.py` once, so R2 accepts the photo uploads (it now allows PUT).


## Version 2 (December 2026)

- **One link per worker.** The admin picks the worker in the Site link window; the link is theirs (`site.links[]`),
  the page shows their name and it can't be changed. Sending the customer to a different worker = making that worker's
  link. Ownership of a part is by worker (`owner`), not by phone, so a worker can fix their own send from another phone.
  The first version's shared link (`site.link`) no longer opens (410: ask the office for your own link), and the
  page has no name picker; parts sent from a shared link stay and belong to their worker.
- **No separate Inverter card.** "Wiring & inverter" holds the Inverter section (serial + inverter photo, both
  optional for now: either one is enough; no serial = the Inverter step waits for the office) and the Wiring section (optional photos: generation meter, ACDB + DCDB in one photo, earthing, 2 other).
  One Send for the screen: it sends whatever is new and complete (a label-photo serial without its label photo stays on the
  phone while the wiring photos go; wiring needs at least one photo). On the server they stay the `inverter` and `wiring` parts.
- **Geo-tagged installation photo**, drawn on the phone (`utils/geoStamp.js`): GPS + OpenStreetMap address and street
  map, date-time (no badge or customer name on the photo). Camera only. The raw location is stored (`site.panels.geo`) and checked against the
  customer's PIN.
- **Review**: photos open big on the page with the serial box under the label photos.
- **Reset** (when a send went wrong): the review's "Something went wrong?" offers Reset panels only, Reset wiring &
  inverter only, or Reset everything (also cancels every link). It deletes what the site link did and nothing the office
  entered: the part records and photos, the panel serials, the inverter serial and the installation photo document only
  while they are still the site's, and the steps the site ticked (recorded per send in `ticked`; the admin can keep any).
  Steps further on are only warned about. The Activity log keeps what was deleted (`site_reset`).

## Changes: panel photos for every serial, faster sending

- **Every scanned panel brings its picture.** The scanner keeps the camera frame each code was read from
  (the label around the guide frame) as that panel's `label_<n>` photo; the serial carries `photo`. The review's
  "Check panel photos" opens every panel's photo with its serial under it, to check scans against the labels
  (bad QR / barcode reads) and type the label-photo ones.
- **Installation photo**: the stamp ends with "Note : <customer name>"; "Pick geo-tagged photo from gallery" is
  always offered (a GPS camera app's photo is kept as it is).
- **Faster Send**: photos upload in the background as soon as they are taken (4 at a time, upload links fetched
  once and cached), so tapping Send is mostly one small request. A zip was considered and not used: R2 can't
  unzip, so Render would have to unpack and re-upload every photo (slow on its CPU, and it counts against
  Render's outbound bandwidth). The server checks the photos with one LIST of the part's folder and turns the
  installation photo into its PDF document after answering.


## Version 3 (December 2026): links come from the Today page

- **Made on Send, not in Manage.** Installations → Manage no longer has a Site link button. When an admin taps Send
  (WhatsApp) for a site job on the Today page, `POST /api/site-links` makes or renews that worker's link for each customer
  in the message and the link goes in the WhatsApp text. A link lasts 30 days and is renewed on every Send.
- **Each link shows only that worker's work, one to one with Today** (`link_view`): the parts assigned to them now.
  Structure, cement grouting, colour and panels are one to one. **Wiring & inverter is one job** (one assignment on
  Today and in Manage, both sections on the link, each send ticks only its own steps, assigned until both are done).
  **The panels worker's link also shows wiring & inverter**: they may send a section nobody has sent yet (even when the
  job is assigned to someone else); a section sent by someone else is `locked` (shown, not sendable). A job the link was
  sent for stays after a Manage tick and can still be sent (see "Photos are the proof" below). Parts they sent earlier
  stay, locked, while their step is still done, so they see it went through. A part given to someone else, or un-ticked
  (Site work → Reset) after it was sent, leaves the link. Reassigning moves the part to the new worker's link; the old link answers 403 for it.
- **Structure, cement grouting and colour** are site parts too: photos only (2 / 1 / 1 required + up to 2 optional,
  no geo-tag). Sending ticks the step like the other parts.
- **Status everywhere**: each link records `sent_at`, `sends` and `opened_at` (first open). Today shows a chip per site
  row; `/site-work` lists one customer per row with a line per job.

## Photos are the proof (December 2026)

The app is moving from ticking by hand in Manage to ticking from the site links. Manage still ticks for now, so:

- **A send overrides a Manage tick** (`work_steps.site_tick`): the part's steps become done with `source: "site"`, the
  worker as "Done by" and **the day the photos were taken** as the date. The part's `ticked` lists every step it set or
  took over, so a reset unticks them.
- **The capture date is the source of truth.** The site page records when each photo was taken (`taken_at` /
  `taken_how`: `camera` = the moment it was taken on the page, `exif` = the date inside a gallery photo, `file` = a
  gallery file's date, a guess) and when the inverter code was scanned, and sends them as `taken`. `sc.work_day` takes
  the latest India day among them; times in the future or before 2020 are dropped; with none, the send day is used.
  Notes go to "Needs a look" (photos taken on different days, a guessed date, an impossible date, no date). Stored as
  the part's `work_day`, `day_notes` and each photo's `taken_at`; a photo sent again unchanged keeps its time.
- **The link keeps a job after a Manage tick.** A job the link was sent for, done and given to nobody else, stays on the
  link; with no photos yet it can be sent (and the send overrides the tick). To send a link for work already ticked by
  hand and given to someone else, untick it in Manage, assign it and send.
- **Manage can't untick a step whose photos came in** (409, the tick is greyed out with the worker's name). Its date and
  "Done by" can still be corrected. Site work → Reset removes the photos and the tick together.
- **Installation date.** If a send moves INSTALLATION_DATE (from the inverter / panels dates) on a customer whose
  documents were already made, the part records `install_date_changed` and Site Work says "make the documents again"
  until they are made again (Annexure-1 and the guarantee certificate print that date).

## Changes: small geo-tag strip, location compulsory

- The installation photo, the inverter photo and the inverter label get one thin strip **below** the photo: pin,
  latitude / longitude, date-time, customer name. No address or map any more, so nothing is downloaded.
- Location is compulsory for them (page and server); the gallery is no longer offered for them.
- Inverter photos sent before this: `scripts/stamp_inverter_photos.py` (location copied from the installation photo).

## Changes: full geo-tag badge on every photo

- The thin strip became a full badge below the photo (`utils/geoStamp.js`): place, address (OpenStreetMap), lat / long,
  day and time, "Note : <customer name>". Same data in the JPEG's EXIF (`utils/exifWrite.js`).
- Structure, grouting, colour and wiring photos get it too. Taken on the page they need the location; a gallery photo
  is still accepted, with a badge only from its own GPS position.
- No signal: the raw photo stays on the phone and the badge is made again, with the address, when it uploads.
- A location is never typed or copied onto a photo any more (`scripts/stamp_inverter_photos.py` is retired).

## Changes: inverter = two required photos, one joined photo

- The Inverter section needs both photos: 1 the inverter's front, 2 the serial number sticker on the inverter itself
  (not the box or the warranty card). Scanning the barcode takes photo 2 (the whole camera picture); a code that won't
  scan needs only the photo. Wiring can still go alone.
- At Send the phone joins the two, badges on, into one photo under 300 KB (slot `joined`). Site work, WhatsApp sharing,
  the Inverter photos page and downloads use that one; the two singles are kept behind it. If it couldn't be made, the
  office's page joins them on download. Parts sent before this keep their two photos.
- Downloads are named "<Customer name> install inverter photo.jpg" (+ last 4 digits of the consumer no for namesakes).
- The badge no longer prints a PIN code.
