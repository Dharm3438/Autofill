# Document templates: field spacing, short markers and the stamp

How the `${FIELD}$` markers in `backend/DOCS/*.docx` turn into space on the PDF
templates, and the rules the templates follow so the PDF engine and the DOCX
engine produce the same page. Sections 4–5 are measured from the built templates
by `backend/scripts/field_space_report.py`.

```
cd backend
python scripts/build_pdf_templates.py                       # after editing any DOCX
python scripts/field_space_report.py --fill test_output/longest   # tables to stdout + preview PDFs
```

`--fill` writes every template filled with the **longest** realistic values, with
every box outlined in red.

---

## 1. Why the PDFs looked broken

The PDF builder erases each marker and writes the value in its place. **The width
the marker takes in Word is the room the value gets.** Long marker names left holes
in sentences: `${AGREEMENT_SYSTEM_COST}$` left 66 mm for "2,40,000", and
`${TOTAL_PANEL_CAPACITY}$` left 61 mm for "5400". The spaces typed after the markers
were never the cause.

Other differences between the two engines, now fixed:

- The DOCX engine rebuilt every paragraph that held a marker in one style, taken from
  its first run. Bold or underlined words in that paragraph lost their formatting (for
  example "Rajlaxmi Agency" and "CHALISGAON"), and table values came out in Times. Now
  only the marker's own runs change.
- Signatures were inline pictures in the DOCX engine, which pushed the text down. In
  the PDF engine they sat in blank space. Both engines now float them the same way.
- PDF values in sans text printed in Helvetica Bold, about 12% wider than the
  templates' Calibri. They now print in Carlito Bold, which has Calibri's exact widths
  (embedded as a ~20 KB subset; `DOCS/pdf/fonts/`).
- A box with nothing after it ran to the page edge. It now stops at the text's right
  margin.
- Annexure-1 item 15 was misaligned: Inverter Capacity printed beside "Make", and so
  on. It is now one table row per item. The last label is now "Module Capacity (W)":
  the value is the panel watt (540), not kW.

## 2. Rules for editing the templates

**Inside a sentence, use a short marker.** Its width is about the value's width. In
table cells and at the end of a line, the full name is fine.

| Short marker | Field | Marker @12pt Times | Longest value |
|---|---|---|---|
| `${KW}$` | SOLAR_CAPACITY | 15 mm | 10 mm (10.25) |
| `${SKW}$` | SANCTIONED_CAPACITY | 18 mm | 10 mm |
| `${IKW}$` | INVERTER_CAPACITY | 17 mm | 7 mm |
| `${WP}$` | PANEL_WATT | 15 mm | 6 mm |
| `${NOP}$` | NO_OF_PANEL | 17 mm | 4 mm |
| `${TPC}$` | TOTAL_PANEL_CAPACITY | 16 mm | 11 mm |
| `${COST}$` | AGREEMENT_SYSTEM_COST | 19 mm | 17 mm (10,00,000) |
| `${APPDT}$` | CONSUMER_APP_DATE | 22 mm | 20 mm |
| `${INSTDT}$` | INSTALLATION_DATE | 23 mm | 20 mm |
| `${CONNO}$` + 3 nbsp | CONSUMER_NO | 27 mm | 25 mm |
| `${PMAKE}$` | PANEL_COMPANY | 23 mm | 20 mm (PREMIER) |
| `${IMAKE}$` + 9 nbsp | INVERTER_MAKE | 32 mm | 33 mm (Microtek Inverter) |
| `${DIST}$` + 28 nbsp | INSTALLATION_DISTRICT | 44 mm @11pt | 47 mm (Chhatrapati Sambhajinagar) |
| `${OFFICE}$` + 28 nbsp | DISCOM_REGISTERED_OFFICE | 54 mm | 58 mm (… Sambhajinagar R1) |
| `${CITY}$` | INSTALLATION_CITY | 18 mm | 50 mm: use at the end of a line |

The list lives in `SHORT_MARKERS` (`app/services/doc_generation.py`). Both engines
accept short and full names.

- **Fixed-length values** (ids, dates, kW, watts, amounts) get exactly their width.
  Pad with non-breaking spaces (Ctrl+Shift+Space), never plain spaces, which
  justification squeezes.
- **Name and address vary**, so give them their own room. The name goes on its own
  line in a sentence (Annexure-3, NP first page), or in a cell with one blank line under
  it (WCR). The address gets 2 lines across the page or 3–4 lines in a cell.
- **Dropdown values** (makes, district, office) are sized for the longest option in the
  list. A shorter value leaves a blank, like a filled-in form. A value longer than its
  box shrinks a little (to about 10 pt) rather than overflow.

## 3. Organisation stamp and images

- `${VENDOR_STAMP}$` = `DOCS/vendor_stamp.png` (the signed Rajlaxmi Agency stamp,
  transparent background), **1 inch (25 mm) square on every document**. It is placed at
  the vendor's signature place on WCR ("Signature [Vendor]"), Annexure-1 ("Signature of
  the agency…"), the Aadhaar declaration ("Signature [Vendor] Stamp & Seal") and the
  NP Agreement ("(Vendor)"). To change the stamp, replace the PNG; no rebuild is needed.
- `${VENDOR_STAMP}$`, `${CUSTOMER_SIGN}$` and the Aadhaar images **float**. The bottom
  of the picture sits on the marker's line and it grows upward into blank space, in both
  engines (`FLOATING_IMAGES`). **Leave that much blank space above the marker in
  Word:** 72 pt for the stamp, 40 pt for a signature, 126 pt for the Aadhaar images. The
  builder warns when there isn't enough.
- On the Aadhaar declaration the customer's signature moved from the vendor's spot to
  a new "Signature [Consumer]" line under the Aadhaar images.

## 4. Open points

1. **Annexure-3** is between the consumer and MSEDCL and has no vendor signature place,
   so it has no stamp. Say if it should get one, and where.
2. **NP first page** is printed on stamp paper and has no signature place, so it has no
   stamp.
3. The templates were rebuilt with LibreOffice, which is also what renders the DOCX
   engine in production. Rebuilding on Windows (`build_pdf_templates.py` uses Word
   there) is fine too; the layout is nearly identical.
4. The longest dropdown values are the seeded lists (`models/catalog.py`). If a longer
   make or district is added, re-run the report.

---

## 5. Measured boxes (generated)

Generated by `backend/scripts/field_space_report.py` from `backend/DOCS/pdf/*.fields.json`. Widths are in mm (A4 = 210 mm wide, ~160 mm between margins). Values print in bold Carlito (= Calibri widths, sans) / Times (serif) at the marker's own size.

**Longest-value check, all boxes:** OK 47, SHRINKS 3, WRAPS 4

### 5.1 Fields: where each is used and how much room it needs

| Field | Rule | Longest realistic value | Needs (mm, 1 line) | Used in (doc · page · box mm · status) |
|---|---|---|---|---|
| `CONSUMER_NAME` | free text; ~32 chars covers 3-part names in capitals | DNYANESHWAR PANDURANG KSHIRSAGAR | 70 @11pt, 92 @12pt | Annexure_1 · p1 · 82×7 · **OK**<br>Aadhar · p1 · 99×9 · **OK**<br>WCR · p1 · 52×9 · **WRAPS**<br>WCR · p1 · 72×5 · **OK**<br>Annexure_3 · p1 · 155×5 · **OK**<br>NP_Agreement_First_Page · p1 · 175×5 · **OK** |
| `CONSUMER_NO` | 12 digits (a few old imports carry a suffix like -U2) | 401234567890 | 23 @11pt, 24 @11pt, 25 @12pt | Annexure_1 · p1 · 82×7 · **OK**<br>WCR · p1 · 52×6 · **OK**<br>WCR · p1 · 24×5 · **OK**<br>Annexure_3 · p1 · 27×5 · **OK**<br>NP_Agreement_First_Page · p1 · 26×5 · **OK** |
| `INVERTER_CAPACITY` | kW from the dropdown | 10.5 | 6 @9pt, 7 @11pt, 7 @12pt | Annexure_1 · p1 · 82×7 · **OK**<br>WCR · p1 · 52×4 · **OK**<br>WCR · p1 · 52×4 · **OK**<br>NP_Agreement · p1 · 17×5 · **OK**<br>NP_Agreement · p1 · 17×9 · **OK** |
| `SOLAR_CAPACITY` | kW, plain number (≤ 2 decimals) | 10.25 | 10 @12pt, 9 @11pt | Annexure_1 · p1 · 82×7 · **OK**<br>Annexure_1 · p1 · 14×12 · **OK**<br>WCR · p1 · 52×5 · **OK**<br>Annexure_3 · p2 · 16×5 · **OK**<br>NP_Agreement · p1 · 16×5 · **OK** |
| `CONSUMER_ADDRESS` | free text; plan for ~130 chars = 2-3 lines | Plot No. 45, Gat No. 123/2, Shivaji Nagar, Behind Gram Panchayat Office, At Post Mehrun, Tal. Chalisgaon, Dist. Jalgaon - 424101 | 207 @11pt, 237 @12pt | Annexure_1 · p1 · 82×15 · **WRAPS**<br>WCR · p1 · 52×19 · **WRAPS**<br>Annexure_3 · p1 · 155×11 · **WRAPS** |
| `INVERTER_MAKE` | dropdown; longest seeded make 17 chars | Microtek Inverter | 23 @9pt, 28 @11pt, 33 @12pt | Annexure_1 · p1 · 82×7 · **OK**<br>WCR · p1 · 52×4 · **OK**<br>NP_Agreement · p1 · 32×5 · **SHRINKS** |
| `PANEL_WATT` | watts, 3 digits | 620 | 5 @9pt, 6 @11pt, 6 @12pt | Annexure_1 · p1 · 82×11 · **OK**<br>WCR · p1 · 52×4 · **OK**<br>NP_Agreement · p1 · 13×10 · **OK** |
| `CONSUMER_APP_DATE` | date DD-MM-YYYY, 10 chars | 28-12-2026 | 20 @12pt | Annexure_3 · p1 · 20×5 · **OK**<br>NP_Agreement_First_Page · p1 · 23×5 · **OK** |
| `DISCOM_REGISTERED_OFFICE` | short office code, e.g. 'Jalgaon R1'; longest ~28 chars | Chhatrapati Sambhajinagar R1 | 58 @12pt | Annexure_3 · p1 · 53×5 · **SHRINKS**<br>NP_Agreement_First_Page · p1 · 175×5 · **OK** |
| `INSTALLATION_DATE` | date DD-MM-YYYY, 10 chars | 28-12-2026 | 18 @11pt | Annexure_1 · p1 · 82×7 · **OK**<br>Annexure_1 · p1 · 19×4 · **OK** |
| `NO_OF_PANEL` | count, 1-2 digits | 24 | 3 @9pt, 4 @11pt | Annexure_1 · p1 · 82×7 · **OK**<br>WCR · p1 · 52×4 · **OK** |
| `PANEL_COMPANY` | dropdown; longest seeded make 7 chars | PREMIER | 12 @9pt, 20 @12pt | WCR · p1 · 52×4 · **OK**<br>NP_Agreement · p1 · 24×5 · **OK** |
| `SANCTIONED_CAPACITY` | kW, plain number (≤ 2 decimals) | 10.25 | 9 @11pt | Annexure_1 · p1 · 82×7 · **OK**<br>WCR · p1 · 52×6 · **OK** |
| `TOTAL_PANEL_CAPACITY` | watts = watt × panels, 4-5 digits | 14880 | 11 @12pt, 8 @9pt | WCR · p1 · 52×4 · **OK**<br>NP_Agreement · p1 · 17×5 · **OK** |
| `AGREEMENT_SYSTEM_COST` | rupees, Indian grouping, ≤ 9 chars | 10,00,000 | 17 @12pt | NP_Agreement · p1 · 22×5 · **OK** |
| `CONSUMER_AADHAR` | 12 digits | 123456789012 | 24 @11pt | Aadhar · p1 · 120×23 · **OK** |
| `CONSUMER_APP_NO` | 8 digits (DISCOM application no) | 12345678 | 16 @11pt | WCR · p1 · 52×6 · **OK** |
| `CONSUMER_EMAIL` | email; ~36 chars | dnyaneshwar.kshirsagar1985@gmail.com | 67 @11pt | Annexure_1 · p1 · 82×9 · **OK** |
| `CONSUMER_PHONE` | 10 digits | 9876543210 | 20 @11pt | Annexure_1 · p1 · 82×7 · **OK** |
| `INSTALLATION_CITY` | dropdown; longest 25 chars | Chhatrapati Sambhajinagar | 47 @11pt | Annexure_1 · p1 · 172×8 · **OK** |
| `INSTALLATION_DISTRICT` | dropdown; longest 25 chars | Chhatrapati Sambhajinagar | 47 @11pt | Annexure_1 · p1 · 44×4 · **SHRINKS** |
| `INVERTER_GUARANTEE` | 'NN YEAR' | 10 YEAR | 12 @10pt | WCR · p1 · 52×4 · **OK** |
| `INVERTER_SR_NO` | one inverter serial, ~16 chars | GW5K2026INV88231 | 28 @9pt | WCR · p1 · 53×4 · **OK** |
| `PANEL_GUARANTEE` | 'NN YEAR' | 30 YEAR | 11 @9pt | WCR · p1 · 52×4 · **OK** |

Image boxes: `CUSTOMER_SIGN` Annexure_1 p1 32×14 mm; `VENDOR_STAMP` Annexure_1 p1 25×25 mm; `VENDOR_STAMP` Aadhar p1 25×25 mm; `AADHAR_FRONT` Aadhar p1 71×44 mm; `AADHAR_BACK` Aadhar p1 71×44 mm; `CUSTOMER_SIGN` Aadhar p1 32×14 mm; `VENDOR_STAMP` WCR p1 25×25 mm; `CUSTOMER_SIGN` WCR p1 32×14 mm; `CUSTOMER_SIGN` Annexure_3 p5 32×14 mm; `CUSTOMER_SIGN` NP_Agreement p5 32×14 mm; `VENDOR_STAMP` NP_Agreement p5 25×25 mm


### 5.2 Per document: every box

*Box* = room the value gets now. *Ideal* = longest value on one line + 2 mm. *Where* = column (nothing printed after the box: table cell or end of line) or inline (inside a sentence, followed by the words shown). For inline boxes the box width is the gap you see on paper.


#### Annexure_1 — Annexure-1 — Solar Installation Declaration

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `CONSUMER_NAME` | Name of the Consumer | column | sans 11pt | 82×7 (1) | 43 | OK | **OK** | 11.0pt | 72 |
| 1 | `CONSUMER_NO` | Consumer Number | column | sans 11pt | 82×7 (1) | 38 | OK | **OK** | 11.0pt | 26 |
| 1 | `CONSUMER_PHONE` | Mobile Number | column | sans 11pt | 82×7 (1) | 45 | OK | **OK** | 11.0pt | 22 |
| 1 | `CONSUMER_EMAIL` | E-mail | column | sans 11pt | 82×9 (1) | 43 | OK | **OK** | 11.0pt | 69 |
| 1 | `CONSUMER_ADDRESS` | Address of Installation | column | sans 11pt | 82×15 (3) | 50 | SHRINKS | **WRAPS** | 11.0pt | multi-line |
| 1 | `SANCTIONED_CAPACITY` | Sanctioned Capacity(KW) | column | sans 11pt | 82×7 (1) | 54 | OK | **OK** | 11.0pt | 11 |
| 1 | `SOLAR_CAPACITY` | RE installed Capacity(Rooftop)(KW) | column | sans 11pt | 82×7 (1) | 42 | OK | **OK** | 11.0pt | 11 |
| 1 | `INSTALLATION_DATE` | Installation date | column | sans 11pt | 82×7 (1) | 47 | OK | **OK** | 11.0pt | 20 |
| 1 | `INVERTER_CAPACITY` | SolarPV Details: Inverter Capacity (KW) | column | sans 11pt | 82×7 (1) | 48 | OK | **OK** | 11.0pt | 9 |
| 1 | `INVERTER_MAKE` | Inverter Make | column | sans 11pt | 82×7 (1) | 40 | OK | **OK** | 11.0pt | 30 |
| 1 | `NO_OF_PANEL` | No. of PV Modules | column | sans 11pt | 82×7 (1) | 35 | OK | **OK** | 11.0pt | 6 |
| 1 | `PANEL_WATT` | Module Capacity (W) | column | sans 11pt | 82×11 (2) | 33 | OK | **OK** | 11.0pt | 8 |
| 1 | `SOLAR_CAPACITY` | a Grid Connected SPV Power Plant of | inline, before “KWp capacity has” | serif 11pt | 14×12 (2) | 42 | OK | **OK** | 11.0pt | 11 |
| 1 | `INSTALLATION_CITY` | site | column | serif 11pt | 172×8 (1) | 47 | OK | **OK** | 11.0pt | 49 |
| 1 | `INSTALLATION_DISTRICT` | District | inline, before “of MAHARASHTRA which” | serif 11pt | 44×4 (1) | 55 | OK | **SHRINKS** | 10.0pt | 49 |
| 1 | `INSTALLATION_DATE` | — | inline, before “The system is” | serif 11pt | 19×4 (1) | 48 | OK | **OK** | 11.0pt | 20 |
| 1 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |
| 1 | `VENDOR_STAMP` | (image) | — | — | 25×25 | — | — | — | — | — |

#### Aadhar — Aadhaar Declaration

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `VENDOR_STAMP` | (image) | — | — | 25×25 | — | — | — | — | — |
| 1 | `CONSUMER_NAME` | Identity Details of Consumer: - | column | sans 11pt | 99×9 (1) | 43 | OK | **OK** | 11.0pt | 72 |
| 1 | `CONSUMER_AADHAR` | Aadhar Number: | column | sans 11pt | 120×23 (5) | 48 | OK | **OK** | 11.0pt | 26 |
| 1 | `AADHAR_FRONT` | (image) | — | — | 71×44 | — | — | — | — | — |
| 1 | `AADHAR_BACK` | (image) | — | — | 71×44 | — | — | — | — | — |
| 1 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |

#### WCR — Work Completion Report

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `CONSUMER_NAME` | Name | column | sans 11pt | 52×9 (1) | 43 | OK | **WRAPS** | 10.8pt | 72 |
| 1 | `CONSUMER_NO` | Consumer number | column | sans 11pt | 52×6 (1) | 38 | OK | **OK** | 11.0pt | 26 |
| 1 | `CONSUMER_ADDRESS` | Site/Location With Complete Address | column | sans 11pt | 52×19 (4) | 50 | WRAPS | **WRAPS** | 10.2pt | multi-line |
| 1 | `CONSUMER_APP_NO` | 5 Sanction number | column | sans 11pt | 52×6 (1) | 47 | OK | **OK** | 11.0pt | 18 |
| 1 | `SANCTIONED_CAPACITY` | Capacity of solar PV system (KW) Installed | column | sans 11pt | 52×6 (1) | 54 | OK | **OK** | 11.0pt | 11 |
| 1 | `SOLAR_CAPACITY` | 6 Capacity of solar PV system (KW) | column | sans 11pt | 52×5 (1) | 42 | OK | **OK** | 11.0pt | 11 |
| 1 | `PANEL_COMPANY` | Make of Module | column | sans 9pt | 52×4 (1) | 34 | OK | **OK** | 9.0pt | 14 |
| 1 | `PANEL_WATT` | 7 | column | sans 9pt | 52×4 (1) | 27 | OK | **OK** | 9.0pt | 7 |
| 1 | `NO_OF_PANEL` | No. of Module | column | sans 9pt | 52×4 (1) | 29 | OK | **OK** | 9.0pt | 5 |
| 1 | `TOTAL_PANEL_CAPACITY` | Total Capacity (KWP) | column | sans 9pt | 52×4 (1) | 46 | OK | **OK** | 9.0pt | 10 |
| 1 | `PANEL_GUARANTEE` | Warrantee Details (Product + Performance) | column | sans 9pt | 52×4 (1) | 38 | OK | **OK** | 9.0pt | 13 |
| 1 | `INVERTER_MAKE` | Make & Model number of Inverter | column | sans 9pt | 52×4 (1) | 32 | OK | **OK** | 9.0pt | 25 |
| 1 | `INVERTER_SR_NO` | Make & Model number of Inverter | column | sans 9pt | 53×4 (1) | 34 | OK | **OK** | 9.0pt | 30 |
| 1 | `INVERTER_CAPACITY` | Rating | column | sans 9pt | 52×4 (1) | 39 | OK | **OK** | 9.0pt | 8 |
| 1 | `INVERTER_CAPACITY` | Capacity of Inverter | column | sans 9pt | 52×4 (1) | 39 | OK | **OK** | 9.0pt | 8 |
| 1 | `INVERTER_GUARANTEE` | Year of manufacturing | column | sans 10pt | 52×4 (1) | 48 | OK | **OK** | 10.0pt | 14 |
| 1 | `CONSUMER_NAME` | We Rajlaxmi Agency [Vendor]& | inline, before “[Consumer] bearing Consumer” | sans 11pt | 72×5 (1) | 43 | OK | **OK** | 11.0pt | 72 |
| 1 | `CONSUMER_NO` | Number | inline, before “Ensured structural stability” | serif 11pt | 24×5 (1) | 37 | OK | **OK** | 11.0pt | 25 |
| 1 | `VENDOR_STAMP` | (image) | — | — | 25×25 | — | — | — | — | — |
| 1 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |

#### Annexure_3 — Annexure-3 — Net Metering

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `CONSUMER_APP_DATE` | — | inline, before “between the Eligible” | serif 12pt | 20×5 (1) | 55 | OK | **OK** | 12.0pt | 22 |
| 1 | `CONSUMER_NAME` | — | column | serif 12pt | 155×5 (1) | 46 | OK | **OK** | 12.0pt | 94 |
| 1 | `CONSUMER_ADDRESS` | — | column | serif 12pt | 155×11 (2) | 53 | OK | **WRAPS** | 12.0pt | multi-line |
| 1 | `CONSUMER_NO` | and Consumer No as | inline, before “the first Party,” | serif 12pt | 27×5 (1) | 40 | OK | **OK** | 12.0pt | 27 |
| 1 | `DISCOM_REGISTERED_OFFICE` | its Registered Office at | inline, before “as second Party” | serif 12pt | 53×5 (1) | 69 | OK | **SHRINKS** | 10.8pt | 60 |
| 2 | `SOLAR_CAPACITY` | Generating System of | inline, before “kilowatt;” | serif 12pt | 16×5 (1) | 45 | OK | **OK** | 12.0pt | 12 |
| 5 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |

#### NP_Agreement — Net-Metering Agreement

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `SOLAR_CAPACITY` | capacity of RTS System will be minimum | inline, before “kWp.” | serif 12pt | 16×5 (1) | 45 | OK | **OK** | 12.0pt | 12 |
| 1 | `PANEL_COMPANY` | Solar modules of | inline, before “make MONO HALF” | serif 12pt | 24×5 (1) | 45 | OK | **OK** | 12.0pt | 22 |
| 1 | `TOTAL_PANEL_CAPACITY` | Solar modules of make | inline, before “MONO HALF CUT” | serif 12pt | 17×5 (1) | 61 | OK | **OK** | 12.0pt | 13 |
| 1 | `PANEL_WATT` | — | inline, before “WP capacity each” | serif 12pt | 13×10 (2) | 36 | OK | **OK** | 12.0pt | 8 |
| 1 | `INVERTER_MAKE` | Solar inverter of | inline, before “make, KW model,” | serif 12pt | 32×5 (1) | 44 | OK | **SHRINKS** | 11.5pt | 35 |
| 1 | `INVERTER_CAPACITY` | Solar inverter of make, | inline, before “KW model, Kw” | serif 12pt | 17×5 (1) | 53 | OK | **OK** | 12.0pt | 9 |
| 1 | `INVERTER_CAPACITY` | Solar inverter of make, KW model, | inline, before “Kw rated output” | serif 12pt | 17×9 (1) | 53 | OK | **OK** | 12.0pt | 9 |
| 1 | `AGREEMENT_SYSTEM_COST` | cost of RTS System will be Rs. | inline, before “(to be decided” | serif 12pt | 22×5 (1) | 66 | OK | **OK** | 12.0pt | 19 |
| 5 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |
| 5 | `VENDOR_STAMP` | (image) | — | — | 25×25 | — | — | — | — | — |

#### NP_Agreement_First_Page — Net-Metering Agreement (First Page)

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `CONSUMER_APP_DATE` | This agreement is executed on | inline, before “for design, installation,” | serif 12pt | 23×5 (1) | 55 | OK | **OK** | 12.0pt | 22 |
| 1 | `CONSUMER_NAME` | — | column | serif 12pt | 175×5 (1) | 46 | OK | **OK** | 12.0pt | 94 |
| 1 | `CONSUMER_NO` | consumer number | inline, before “from MSEDCL (DISCOM)” | serif 12pt | 26×5 (1) | 40 | OK | **OK** | 12.0pt | 27 |
| 1 | `DISCOM_REGISTERED_OFFICE` | — | column | serif 12pt | 175×5 (1) | 69 | OK | **OK** | 12.0pt | 60 |
