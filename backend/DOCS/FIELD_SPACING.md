# Document fields: what each needs, and where it is used

Status: **analysis, for review**. Nothing in the templates has been changed yet.
The tables in sections 3 and 4 are produced by `backend/scripts/field_space_report.py`.
Re-run that script after rebuilding the PDF templates to check each change.

```
cd backend
python scripts/field_space_report.py --fill test_output/longest   # tables to stdout
```

`--fill` writes every template filled with the **longest** realistic values, with
each box outlined in red, so you can see where values shrink, wrap or overflow.

---

## 1. Findings

### 1.1 The big gaps come from the marker names, not from the spaces after them

The PDF builder gives a value exactly the width that its `${FIELD}$` marker takes in
Word, plus any blank space after it. Most markers have no extra space after them.
**The marker text is the gap.** A long name with a short value leaves a hole in the
sentence:

| Marker (inline, in a sentence) | Marker width | Longest value | Value width | Blank on paper |
|---|---|---|---|---|
| `${AGREEMENT_SYSTEM_COST}$` | 66 mm | 10,00,000 | 17 mm | ~49 mm |
| `${TOTAL_PANEL_CAPACITY}$` | 61 mm | 14880 | 11 mm | ~50 mm |
| `${INVERTER_CAPACITY}$` (×2, NP Agreement) | 53 mm | 10.5 | 7 mm | ~46 mm |
| `${CONSUMER_APP_DATE}$` | 55 mm | 28-12-2026 | 20 mm | ~35 mm |
| `${SOLAR_CAPACITY}$` | 45 mm | 10.25 | 10 mm | ~35 mm |
| `${PANEL_WATT}$` | 36 mm | 620 | 6 mm | ~30 mm |
| `${INSTALLATION_DATE}$` | 48 mm | 28-12-2026 | 20 mm | ~28 mm |

The reverse also happens. `${CONSUMER_NAME}$` takes only 43–46 mm in a sentence, but a
long name in capitals needs 85–94 mm. So the name shrinks to 7.7 pt on the NP Agreement
first page (see 1.2).

**Recommended fix (needs a decision): short markers whose width matches the value.**
For example, `${KW}$` is 15 mm against a 10 mm value, and `${COST}$` is 19 mm against
17 mm. The builder and the DOCX path would map each short marker to the real field. We
would only use them in sentences; table cells can keep the full names, because a wide
cell leaves no visible gap. Proposed short names:

| Field | Short marker | Marker width @12pt | Longest value width |
|---|---|---|---|
| SOLAR_CAPACITY | `${KW}$` | 15 mm | 10 mm |
| INVERTER_CAPACITY | `${IKW}$` | 17 mm | 7 mm |
| PANEL_WATT | `${WP}$` | 15 mm | 6 mm |
| TOTAL_PANEL_CAPACITY | `${TPC}$` | 16 mm | 11 mm |
| AGREEMENT_SYSTEM_COST | `${COST}$` | 19 mm | 17 mm |
| CONSUMER_APP_DATE | `${APP_DATE}$` | 30 mm | 20 mm |
| INSTALLATION_DATE | `${INST_DATE}$` | 31 mm | 20 mm |
| CONSUMER_NO | `${CON_NO}$` + 1 nbsp | 27 mm | 27 mm |

The alternative is to keep the long names and set the marker in a tiny font in Word,
then reserve the width with non-breaking spaces. That is fiddly for the business to
maintain, and the builder would need a size override for every field.

### 1.2 Values that shrink too far or overflow (longest realistic value)

| Document | Field | Box | What happens | Suggested fix |
|---|---|---|---|---|
| WCR (table) | CONSUMER_NAME | 52 × 8 mm, 1 line | Shrinks to **6.6 pt** | Give the Name row a second line (2-line box); it then wraps at ~10 pt |
| WCR (table) | INVERTER_SR_NO | 53 × 3 mm, under the make | 2 serials shrink to **7.5 pt** | Give it its own row ("Inverter Serial No."), or a 2-line box |
| WCR (sentence) | CONSUMER_NAME | 72 mm | Shrinks to 9.3 pt | OK as is, or let it take the whole rest of the line |
| NP_Agreement_First_Page | CONSUMER_NAME | 60 mm, line start | Shrinks to **7.7 pt** | Name on its own line: "(Name of Applicant)" moves to the next line |
| Annexure_3 p1 | CONSUMER_NAME | 68 mm | Shrinks to 8.7 pt | Same: name on its own line, "having premises at (address)" after |
| NP_Agreement p1 | PANEL_COMPANY / INVERTER_MAKE | 46 mm | Shrinks to ~10 pt | ~58 mm needed for 20–22-char makes, or accept shrinking |
| Annexure_3 p1 | DISCOM_REGISTERED_OFFICE | 70 × 11 mm | Wraps to 2 lines at 11 pt | OK if the office text stays under ~80 chars |
| WCR (table) | CONSUMER_ADDRESS | 52 × 18 mm, 3 lines | Wraps at 8.8 pt (130 chars) | Acceptable; a 4th line keeps it at 10 pt |

### 1.3 Layout bugs found (not space related)

1. **Annexure-1, item 15 is misaligned.** The four labels ("Inverter Capacity (KW)",
   "Inverter Make", "No. of PV Modules", "Module Capacity (KW)") sit in one cell, but the
   values are in separate rows below. Inverter capacity prints beside "Make", the make
   beside "Module Capacity", and panels and watts sit below with no label. Fix: one table
   row per label, each with its own value cell.
2. **Annexure-1, the "site" sentence.** `${INSTALLATION_CITY}$` is at the end of a line
   with nothing after it, so its box runs 179 mm across the page. It overlaps the
   `${SOLAR_CAPACITY}$` box above it, which is 12 mm tall and spills down a line. The
   capacity box is also 35 mm wide for a 10 mm value.
3. **Boxes run past the paragraph's right margin.** A box with nothing after it runs to
   the page edge (30 pt), not to the text margin. Examples: Annexure-3 CONSUMER_ADDRESS
   (172 mm) and NP first page DISCOM_REGISTERED_OFFICE (180 mm). A long value then prints
   ~15 mm further right than the rest of the paragraph. Fix in the builder: stop at the
   paragraph's right edge. Or fix per field in `overrides.json` (`x1`).
4. **NP Agreement, wording check:** "Solar modules of `${PANEL_COMPANY}$` make
   `${TOTAL_PANEL_CAPACITY}$` MONO HALF CUT BIFACIAL model" prints the total watts (e.g.
   14880) where a model name is expected. Please confirm this is intended.
5. **Signature boxes are 32 × 14 mm everywhere.** They are fine for a signature. The
   organisation's stamp and signature still need their own image boxes (see 2.1).

---

## 2. Proposed ideal space per field

For one line, *Ideal* = width of the longest realistic value in bold at the document's
size, plus about 2 mm. Sizes are given for both body styles: 11 pt (Calibri tables in WCR
/ Annexure-1) and 12 pt (Times sentences in the agreements).

| Field | Longest realistic value | Chars | Ideal @11pt | Ideal @12pt | Notes |
|---|---|---|---|---|---|
| CONSUMER_NAME | DNYANESHWAR PANDURANG KSHIRSAGAR | 32 | 87 mm | 94 mm | Free text. Give 1 full line, or a 2-line box in narrow cells |
| CONSUMER_ADDRESS | Plot No. 45, Gat No. 123/2 … Dist. Jalgaon - 424101 | ~130 | 2 lines × 160 mm or 3–4 lines × 52 mm | | Always a multi-line box |
| CONSUMER_NO | 401234567890 | 12 | 28 mm | 27 mm | Old imports may carry "-U2" (+6 mm) |
| CONSUMER_PHONE | 9876543210 | 10 | 24 mm | — | |
| CONSUMER_EMAIL | dnyaneshwar.kshirsagar1985@gmail.com | 36 | 79 mm | — | |
| CONSUMER_AADHAR | 123456789012 | 12 | 28 mm | — | Option: print as "1234 5678 9012" (+5 mm) |
| CONSUMER_APP_NO | 12345678 | 8 | 19 mm | — | |
| CONSUMER_APP_DATE | 28-12-2026 | 10 | 22 mm | 22 mm | |
| INSTALLATION_DATE | 28-12-2026 | 10 | 22 mm | 22 mm | |
| SANCTIONED_CAPACITY | 10.25 | 5 | 12 mm | 12 mm | kW unit is template text |
| SOLAR_CAPACITY | 10.25 | 5 | 12 mm | 12 mm | |
| INVERTER_CAPACITY | 10.5 | 4 | 10 mm | 9 mm | |
| PANEL_WATT | 620 | 3 | 8 mm | 8 mm | |
| NO_OF_PANEL | 24 | 2 | 6 mm | 6 mm | |
| TOTAL_PANEL_CAPACITY | 14880 | 5 | 13 mm | 13 mm | |
| PANEL_GUARANTEE / INVERTER_GUARANTEE | 30 YEAR | 7 | 17 mm | — | |
| INVERTER_MAKE | GOODWE POWER SUPPLY | ~20 | 48 mm | 57 mm | Check the longest make in the Dropdown Lists |
| PANEL_COMPANY | RENEWSYS INDIA PVT LTD | ~22 | 49 mm | 59 mm | Same |
| INVERTER_SR_NO | 2 serials, comma-separated | ~34 | 75 mm | — | 1 serial ≈ 40 mm. Give a 2-line box |
| INSTALLATION_CITY / DISTRICT | Chhatrapati Sambhajinagar | 25 | 49 mm | 52 mm | Longest dropdown value |
| DISCOM_REGISTERED_OFFICE | Prakashgad, Plot No. G-9 … Mumbai - 400051 | ~80 | 2 lines × 75 mm | 1 line × 150 mm | **Question:** what text is entered here in practice? |
| AGREEMENT_SYSTEM_COST | 10,00,000 | 9 | — | 19 mm | |

The "longest" values are estimates, apart from the fixed-length ids. Names, makes and
the office text should be checked against real data (see questions).

### 2.1 Organisation stamp + signature (to add)

There are no image fields for these yet. Proposal: add `${VENDOR_SIGN}$` and
`${VENDOR_STAMP}$` markers in each template at the vendor's signature place:

- WCR: "Signature [Vendor]"
- Annexure-1: "Signature of the agency with name, seal and date"
- Aadhar: "Signature [Vendor] Stamp & Seal"
- Annexure-3: "for and on behalf of" (vendor side), if applicable
- NP Agreement: "(Vendor)"

They would be filled from fixed image files in `DOCS/` (the same for every customer).
They can also be printed into the PDF template itself at build time, so nothing extra
runs per document.

### 2.2 Questions to settle before editing the templates

1. Short markers (1.1): OK to add them? Or do you prefer to keep the long names and pad
   with tiny-font markers?
2. Are customer names usually typed in CAPITALS (the portal import style)? Capitals are
   ~25% wider.
3. What is actually typed in DISCOM_REGISTERED_OFFICE?
4. What is the longest inverter / panel make in the dropdown lists?
5. Can a customer have more than one inverter serial on the WCR?
6. NP Agreement "make `${TOTAL_PANEL_CAPACITY}$` … model": intended?
7. Stamp + signature: send them as PNGs with transparent backgrounds. Do both go on every
   document?

---

## 3–4. Measured boxes (generated)

Generated by `backend/scripts/field_space_report.py` from `backend/DOCS/pdf/*.fields.json`. Widths are in mm (A4 = 210 mm wide, ~160 mm between margins). Values print in bold Helvetica (sans) / Times (serif) at the marker's own size.

**Longest-value check, all boxes:** OK 32, SHRINKS 4, TOO SMALL 3, TOO WIDE 11, WRAPS 4

### 3. Fields: where each is used and how much room it needs

| Field | Rule | Longest realistic value | Needs (mm, 1 line) | Used in (doc · page · box mm · status) |
|---|---|---|---|---|
| `CONSUMER_NAME` | free text; ~32 chars covers 3-part names in capitals | DNYANESHWAR PANDURANG KSHIRSAGAR | 85 @11.04pt, 92 @12pt | Annexure_1 · p1 · 89×7 · **OK**<br>Aadhar · p1 · 126×9 · **OK**<br>WCR · p1 · 52×8 · **TOO SMALL**<br>WCR · p1 · 72×5 · **SHRINKS**<br>Annexure_3 · p1 · 68×5 · **SHRINKS**<br>NP_Agreement_First_Page · p1 · 60×5 · **TOO SMALL** |
| `CONSUMER_NO` | 12 digits (a few old imports carry a suffix like -U2) | 401234567890 | 23 @11.04pt, 25 @12pt, 26 @11.04pt | Annexure_1 · p1 · 89×7 · **OK**<br>WCR · p1 · 52×5 · **OK**<br>WCR · p1 · 37×6 · **OK**<br>Annexure_3 · p1 · 40×5 · **OK**<br>NP_Agreement_First_Page · p1 · 40×5 · **OK** |
| `INVERTER_CAPACITY` | kW from the dropdown | 10.5 | 6 @9pt, 7 @12pt, 8 @11.04pt | Annexure_1 · p1 · 89×13 · **OK**<br>WCR · p1 · 52×4 · **OK**<br>WCR · p1 · 52×4 · **OK**<br>NP_Agreement · p1 · 55×5 · **TOO WIDE**<br>NP_Agreement · p1 · 54×5 · **TOO WIDE** |
| `SOLAR_CAPACITY` | kW, plain number (≤ 2 decimals) | 10.25 | 10 @11.04pt, 10 @12pt | Annexure_1 · p1 · 89×7 · **OK**<br>Annexure_1 · p1 · 35×12 · **TOO WIDE**<br>WCR · p1 · 52×5 · **OK**<br>Annexure_3 · p2 · 46×5 · **TOO WIDE**<br>NP_Agreement · p1 · 46×5 · **TOO WIDE** |
| `CONSUMER_ADDRESS` | free text; plan for ~130 chars = 2-3 lines | Plot No. 45, Gat No. 123/2, Shivaji Nagar, Behind Gram Panchayat Office, At Post Mehrun, Tal. Chalisgaon, Dist. Jalgaon - 424101 | 237 @12pt, 238 @11.04pt | Annexure_1 · p1 · 89×15 · **WRAPS**<br>WCR · p1 · 52×18 · **WRAPS**<br>Annexure_3 · p1 · 172×11 · **WRAPS** |
| `INVERTER_MAKE` | dropdown; longest make ~20 chars | GOODWE POWER SUPPLY | 41 @9pt, 46 @9.96pt, 55 @12pt | Annexure_1 · p1 · 89×8 · **OK**<br>WCR · p1 · 52×3 · **OK**<br>NP_Agreement · p1 · 46×5 · **SHRINKS** |
| `PANEL_WATT` | watts, 3 digits | 620 | 5 @9pt, 6 @12pt, 6 @9.96pt | Annexure_1 · p1 · 89×8 · **OK**<br>WCR · p1 · 52×4 · **OK**<br>NP_Agreement · p1 · 37×5 · **TOO WIDE** |
| `CONSUMER_APP_DATE` | date DD-MM-YYYY, 10 chars | 28-12-2026 | 20 @12pt | Annexure_3 · p1 · 55×5 · **TOO WIDE**<br>NP_Agreement_First_Page · p1 · 60×5 · **TOO WIDE** |
| `DISCOM_REGISTERED_OFFICE` | free text; MSEDCL's registered office is ~80 chars | Prakashgad, Plot No. G-9, Anant Kanekar Marg, Bandra (East), Mumbai - 400051 | 149 @12pt | Annexure_3 · p1 · 70×11 · **WRAPS**<br>NP_Agreement_First_Page · p1 · 180×5 · **OK** |
| `INSTALLATION_DATE` | date DD-MM-YYYY, 10 chars | 28-12-2026 | 18 @11.04pt, 20 @11.04pt | Annexure_1 · p1 · 89×18 · **OK**<br>Annexure_1 · p1 · 48×4 · **TOO WIDE** |
| `NO_OF_PANEL` | count, 1-2 digits | 24 | 4 @9.96pt, 4 @9pt | Annexure_1 · p1 · 89×8 · **OK**<br>WCR · p1 · 52×4 · **OK** |
| `PANEL_COMPANY` | dropdown; longest make ~22 chars | RENEWSYS INDIA PVT LTD | 42 @9pt, 57 @12pt | WCR · p1 · 52×4 · **OK**<br>NP_Agreement · p1 · 46×5 · **SHRINKS** |
| `SANCTIONED_CAPACITY` | kW, plain number (≤ 2 decimals) | 10.25 | 10 @11.04pt | Annexure_1 · p1 · 89×7 · **OK**<br>WCR · p1 · 52×6 · **OK** |
| `TOTAL_PANEL_CAPACITY` | watts = watt × panels, 4-5 digits | 14880 | 11 @12pt, 9 @9pt | WCR · p1 · 52×4 · **OK**<br>NP_Agreement · p1 · 62×5 · **TOO WIDE** |
| `AGREEMENT_SYSTEM_COST` | rupees, Indian grouping, ≤ 9 chars | 10,00,000 | 17 @12pt | NP_Agreement · p1 · 69×5 · **TOO WIDE** |
| `CONSUMER_AADHAR` | 12 digits | 123456789012 | 26 @11.04pt | Aadhar · p1 · 147×17 · **OK** |
| `CONSUMER_APP_NO` | 8 digits (DISCOM application no) | 12345678 | 17 @11.04pt | WCR · p1 · 52×5 · **OK** |
| `CONSUMER_EMAIL` | email; ~36 chars | dnyaneshwar.kshirsagar1985@gmail.com | 77 @11.04pt | Annexure_1 · p1 · 89×9 · **OK** |
| `CONSUMER_PHONE` | 10 digits | 9876543210 | 22 @11.04pt | Annexure_1 · p1 · 89×7 · **OK** |
| `INSTALLATION_CITY` | dropdown; longest 25 chars | Chhatrapati Sambhajinagar | 47 @11.04pt | Annexure_1 · p1 · 179×8 · **OK** |
| `INSTALLATION_DISTRICT` | dropdown; longest 25 chars | Chhatrapati Sambhajinagar | 47 @11.04pt | Annexure_1 · p1 · 55×4 · **OK** |
| `INVERTER_GUARANTEE` | 'NN YEAR' | 10 YEAR | 15 @9.96pt | WCR · p1 · 52×4 · **OK** |
| `INVERTER_SR_NO` | comma-separated; 1 serial ~16 chars, 2 inverters ~34 | GW5K2026INV88231, GW5K2026INV88232 | 63 @9pt | WCR · p1 · 53×3 · **TOO SMALL** |
| `PANEL_GUARANTEE` | 'NN YEAR' | 30 YEAR | 13 @9pt | WCR · p1 · 52×4 · **OK** |

Image boxes: `CUSTOMER_SIGN` Annexure_1 p1 32×14 mm; `CUSTOMER_SIGN` Aadhar p1 32×14 mm; `AADHAR_FRONT` Aadhar p1 71×44 mm; `AADHAR_BACK` Aadhar p1 71×44 mm; `CUSTOMER_SIGN` WCR p1 32×14 mm; `CUSTOMER_SIGN` Annexure_3 p5 32×14 mm; `CUSTOMER_SIGN` NP_Agreement p5 32×14 mm


### 4. Per document: every box

*Box* = room the value gets now. *Ideal* = longest value on one line + 2 mm. *Where* = column (nothing printed after the box: table cell or end of line) or inline (inside a sentence, followed by the words shown). For inline boxes the box width is the gap you see on paper.


#### Annexure_1 — Annexure-1 — Solar Installation Declaration

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `CONSUMER_NAME` | Name of the Consumer | column | sans 11.04pt | 89×7 (1) | 43 | OK | **OK** | 11.0pt | 87 |
| 1 | `CONSUMER_NO` | Consumer Number | column | sans 11.04pt | 89×7 (1) | 38 | OK | **OK** | 11.0pt | 28 |
| 1 | `CONSUMER_PHONE` | Mobile Number | column | sans 11.04pt | 89×7 (1) | 46 | OK | **OK** | 11.0pt | 24 |
| 1 | `CONSUMER_EMAIL` | E-mail | column | sans 11.04pt | 89×9 (1) | 44 | OK | **OK** | 11.0pt | 79 |
| 1 | `CONSUMER_ADDRESS` | Address of Installation | column | sans 11.04pt | 89×15 (3) | 51 | SHRINKS | **WRAPS** | 11.0pt | multi-line |
| 1 | `SANCTIONED_CAPACITY` | Sanctioned Capacity(KW) | column | sans 11.04pt | 89×7 (1) | 54 | OK | **OK** | 11.0pt | 12 |
| 1 | `SOLAR_CAPACITY` | RE installed Capacity(Rooftop)(KW) | column | sans 11.04pt | 89×7 (1) | 42 | OK | **OK** | 11.0pt | 12 |
| 1 | `INSTALLATION_DATE` | 14 | column | sans 11.04pt | 89×18 (3) | 47 | OK | **OK** | 11.0pt | 22 |
| 1 | `INVERTER_CAPACITY` | Make | column | sans 11.04pt | 89×13 (2) | 48 | OK | **OK** | 11.0pt | 10 |
| 1 | `INVERTER_MAKE` | Module Capacity (KW) | column | sans 9.96pt | 89×8 (2) | 36 | OK | **OK** | 10.0pt | 48 |
| 1 | `NO_OF_PANEL` | — | column | sans 9.96pt | 89×8 (1) | 32 | OK | **OK** | 10.0pt | 6 |
| 1 | `PANEL_WATT` | — | column | sans 9.96pt | 89×8 (1) | 30 | OK | **OK** | 10.0pt | 8 |
| 1 | `SOLAR_CAPACITY` | a Grid Connected SPV Power Plant of | inline, before “KWp capacity has” | sans 11.04pt | 35×12 (2) | 42 | OK | **TOO WIDE** | 11.0pt | 12 |
| 1 | `INSTALLATION_CITY` | site | column | serif 11.04pt | 179×8 (1) | 47 | OK | **OK** | 11.0pt | 49 |
| 1 | `INSTALLATION_DISTRICT` | District | inline, before “of MAHARASHTRA which” | serif 11.04pt | 55×4 (1) | 55 | OK | **OK** | 11.0pt | 49 |
| 1 | `INSTALLATION_DATE` | Agency on | inline, before “The system is” | serif 11.04pt | 48×4 (1) | 48 | OK | **TOO WIDE** | 11.0pt | 20 |
| 1 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |

#### Aadhar — Aadhaar Declaration

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |
| 1 | `CONSUMER_NAME` | Identity Details of Consumer: - | column | sans 11.04pt | 126×9 (1) | 43 | OK | **OK** | 11.0pt | 87 |
| 1 | `CONSUMER_AADHAR` | Aadhar Number: | column | sans 11.04pt | 147×17 (3) | 48 | OK | **OK** | 11.0pt | 28 |
| 1 | `AADHAR_FRONT` | (image) | — | — | 71×44 | — | — | — | — | — |
| 1 | `AADHAR_BACK` | (image) | — | — | 71×44 | — | — | — | — | — |

#### WCR — Work Completion Report

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `CONSUMER_NAME` | Name | column | sans 11.04pt | 52×8 (1) | 43 | OK | **TOO SMALL** | 6.6pt | 87 |
| 1 | `CONSUMER_NO` | Consumer number | column | sans 11.04pt | 52×5 (1) | 38 | OK | **OK** | 11.0pt | 28 |
| 1 | `CONSUMER_ADDRESS` | Site/Location With Complete Address | column | sans 11.04pt | 52×18 (3) | 51 | WRAPS | **WRAPS** | 8.8pt | multi-line |
| 1 | `CONSUMER_APP_NO` | 5 Sanction number | column | sans 11.04pt | 52×5 (1) | 48 | OK | **OK** | 11.0pt | 19 |
| 1 | `SANCTIONED_CAPACITY` | Capacity of solar PV system (KW) Installed | column | sans 11.04pt | 52×6 (1) | 54 | OK | **OK** | 11.0pt | 12 |
| 1 | `SOLAR_CAPACITY` | 6 Capacity of solar PV system (KW) | column | sans 11.04pt | 52×5 (1) | 42 | OK | **OK** | 11.0pt | 12 |
| 1 | `PANEL_COMPANY` | Make of Module | column | sans 9pt | 52×4 (1) | 34 | OK | **OK** | 9.0pt | 44 |
| 1 | `PANEL_WATT` | 7 | column | sans 9pt | 52×4 (1) | 27 | OK | **OK** | 9.0pt | 7 |
| 1 | `NO_OF_PANEL` | No. of Module | column | sans 9pt | 52×4 (1) | 29 | OK | **OK** | 9.0pt | 6 |
| 1 | `TOTAL_PANEL_CAPACITY` | Total Capacity (KWP) | column | sans 9pt | 52×4 (1) | 46 | OK | **OK** | 9.0pt | 11 |
| 1 | `PANEL_GUARANTEE` | Warrantee Details (Product + Performance) | column | sans 9pt | 52×4 (1) | 38 | OK | **OK** | 9.0pt | 15 |
| 1 | `INVERTER_MAKE` | Make & Model number of Inverter | column | sans 9pt | 52×3 (1) | 32 | OK | **OK** | 9.0pt | 43 |
| 1 | `INVERTER_SR_NO` | — | column | sans 9pt | 53×3 (1) | 34 | OK | **TOO SMALL** | 7.5pt | 65 |
| 1 | `INVERTER_CAPACITY` | Rating | column | sans 9pt | 52×4 (1) | 39 | OK | **OK** | 9.0pt | 8 |
| 1 | `INVERTER_CAPACITY` | Capacity of Inverter | column | sans 9pt | 52×4 (1) | 39 | OK | **OK** | 9.0pt | 8 |
| 1 | `INVERTER_GUARANTEE` | Year of manufacturing | column | sans 9.96pt | 52×4 (1) | 48 | OK | **OK** | 10.0pt | 17 |
| 1 | `CONSUMER_NAME` | We Rajlaxmi Agency [Vendor]& | inline, before “[Consumer] bearing Consumer” | sans 11.04pt | 72×5 (1) | 43 | OK | **SHRINKS** | 9.3pt | 87 |
| 1 | `CONSUMER_NO` | Number | inline, before “Ensured structural stability” | serif 11.04pt | 37×6 (1) | 37 | OK | **OK** | 11.0pt | 25 |
| 1 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |

#### Annexure_3 — Annexure-3 — Net Metering

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `CONSUMER_APP_DATE` | — | inline, before “between the Eligible” | serif 12pt | 55×5 (1) | 55 | OK | **TOO WIDE** | 12.0pt | 22 |
| 1 | `CONSUMER_NAME` | — | inline, before “having premises at” | serif 12pt | 68×5 (1) | 46 | OK | **SHRINKS** | 8.7pt | 94 |
| 1 | `CONSUMER_ADDRESS` | — | column | serif 12pt | 172×11 (2) | 53 | OK | **WRAPS** | 12.0pt | multi-line |
| 1 | `CONSUMER_NO` | and Consumer No as | inline, before “the first Party,” | serif 12pt | 40×5 (1) | 40 | OK | **OK** | 12.0pt | 27 |
| 1 | `DISCOM_REGISTERED_OFFICE` | its Registered Office at | inline, before “as second Party” | serif 12pt | 70×11 (2) | 69 | OK | **WRAPS** | 11.0pt | multi-line |
| 2 | `SOLAR_CAPACITY` | Generating System of | inline, before “kilowatt;” | serif 12pt | 46×5 (1) | 45 | OK | **TOO WIDE** | 12.0pt | 12 |
| 5 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |

#### NP_Agreement — Net-Metering Agreement

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `SOLAR_CAPACITY` | capacity of RTS System will be minimum | inline, before “kWp.” | serif 12pt | 46×5 (1) | 45 | OK | **TOO WIDE** | 12.0pt | 12 |
| 1 | `PANEL_COMPANY` | Solar modules of | inline, before “make MONO” | serif 12pt | 46×5 (1) | 45 | OK | **SHRINKS** | 9.7pt | 59 |
| 1 | `TOTAL_PANEL_CAPACITY` | Solar modules of make | inline, before “MONO” | serif 12pt | 62×5 (1) | 61 | OK | **TOO WIDE** | 12.0pt | 13 |
| 1 | `PANEL_WATT` | HALF CUT BIFACIAL model, | inline, before “WP capacity each” | serif 12pt | 37×5 (1) | 36 | OK | **TOO WIDE** | 12.0pt | 8 |
| 1 | `INVERTER_MAKE` | Solar inverter of | inline, before “make, KW” | serif 12pt | 46×5 (1) | 44 | OK | **SHRINKS** | 10.0pt | 57 |
| 1 | `INVERTER_CAPACITY` | Solar inverter of make, | inline, before “KW” | serif 12pt | 55×5 (1) | 53 | OK | **TOO WIDE** | 12.0pt | 9 |
| 1 | `INVERTER_CAPACITY` | model, | inline, before “Kw rated output” | serif 12pt | 54×5 (1) | 53 | OK | **TOO WIDE** | 12.0pt | 9 |
| 1 | `AGREEMENT_SYSTEM_COST` | cost of RTS System will be Rs. | inline, before “(to be decided” | serif 12pt | 69×5 (1) | 66 | OK | **TOO WIDE** | 12.0pt | 19 |
| 5 | `CUSTOMER_SIGN` | (image) | — | — | 32×14 | — | — | — | — | — |

#### NP_Agreement_First_Page — Net-Metering Agreement (First Page)

| Page | Field | Label next to it | Where | Font | Box w×h mm (lines) | Marker alone mm | Typical | Longest | Prints at | Ideal w mm |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `CONSUMER_APP_DATE` | This agreement is executed on | inline, before “for design, installation,” | serif 12pt | 60×5 (1) | 55 | OK | **TOO WIDE** | 12.0pt | 22 |
| 1 | `CONSUMER_NAME` | — | inline, before “(Name of Applicant)” | serif 12pt | 60×5 (1) | 46 | OK | **TOO SMALL** | 7.7pt | 94 |
| 1 | `CONSUMER_NO` | consumer number | inline, before “from MSEDCL (DISCOM)” | serif 12pt | 40×5 (1) | 40 | OK | **OK** | 12.0pt | 27 |
| 1 | `DISCOM_REGISTERED_OFFICE` | — | column | serif 12pt | 180×5 (1) | 69 | OK | **OK** | 12.0pt | multi-line |
