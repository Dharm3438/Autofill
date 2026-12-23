// Work completion letter for the customer's loan bank (Bajaj Finance), drawn in
// the browser with pdf-lib like quotations (utils/quotationPdf.js): nothing goes
// through the server. Values come from GET /api/bank-letter/{id}
// (routers/bank_letter.py): the customer's details and the panel serial numbers
// read from the DCR. The page is laid out once (layoutBankLetter) and replayed
// into the PDF and onto the preview / print canvas (utils/pdfOps.js).

import { A4, getMeasureFonts, loadImage, newPdfDoc, replayToCanvas, replayToPdf, serialGrid, textTools } from './pdfOps'
import stampUrl from '../assets/vendor_stamp.png'
import { printCanvases } from './print'

// Our letterhead, as on the bank letter the office has used.
export const LETTERHEAD = {
  name: 'RAJLAXMI AGENCY',
  shortName: 'Rajlaxmi Agency',
  address: 'Vivekanand Nagar, Near Mahadev Mandir, Bhadgaon Road, Pachora - 424201',
  contact: ['Phone: 9975701977', 'Email: rajlaxmiagency51@gmail.com', 'GSTIN: 27CKFPK3379F1ZZ'],
  town: 'Pachora',
}

export const GREEN = [0.118, 0.725, 0.494]   // letterhead band
export const DARK = [0.102, 0.227, 0.165]    // #1a3a2a, the app's accent
const INK = [0.12, 0.12, 0.12]
export const MUTED = [0.4, 0.4, 0.4]
export const LINE = [0.8, 0.84, 0.82]
export const BAND = [0.945, 0.969, 0.957]
export const WHITE = [1, 1, 1]

// The signed stamp's size (points), the same on every letter.
export const STAMP_PT = 80
// "For," down to "Authorised Signatory": 15 + 8 + stamp + 6 + 12.
const SIGN_OFF_H = 41 + STAMP_PT
// The letter is laid out for up to this many panel serial numbers.
export const MAX_SERIALS = 20

export const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? String(Math.round(n * 100) / 100) : ''
}
const thousands = (v) => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })
export function fmtDay(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '')
  return m ? `${m[3]}-${m[2]}-${m[1]}` : ''
}
const titleCase = (s) => String(s || '').trim()

// What the letter needs from the customer, with friendly names, so the window
// can say what is missing before anyone prints.
export const LETTER_REQUIRED = [
  ['CONSUMER_NAME', 'Customer name'],
  ['CONSUMER_NO', 'Consumer no.'],
  ['INSTALLATION_CITY', 'City / taluka'],
  ['INSTALLATION_DISTRICT', 'District'],
  ['PIN_CODE', 'Pin code'],
  ['SOLAR_CAPACITY', 'Solar capacity (kW)'],
  ['PANEL_COMPANY', 'Panel make'],
  ['PANEL_WATT', 'Panel watt'],
  ['NO_OF_PANEL', 'Number of panels'],
  ['INVERTER_MAKE', 'Inverter make'],
  ['INVERTER_CAPACITY', 'Inverter capacity'],
  ['INVERTER_SR_NO', 'Inverter serial no.'],
  ['INSTALLATION_DATE', 'Completion date (Inverter / Panels step)'],
]

export function missingForLetter(d) {
  const out = LETTER_REQUIRED.filter(([k]) => d[k] === null || d[k] === undefined || d[k] === '').map(([, label]) => label)
  if (!d.serials?.length) out.push('Panel serial numbers')
  return out
}

function panelMake(d) {
  if (d.PANEL_COMPANY) return titleCase(d.PANEL_COMPANY)
  const maker = d.dcr?.module_maker || ''
  return maker.replace(/\s+(Energies|Limited|Ltd\.?|Private|Pvt\.?).*$/i, '').trim()
}

function panelText(d) {
  const make = panelMake(d)
  const watt = d.PANEL_WATT
  const count = d.NO_OF_PANEL
  const total = d.TOTAL_PANEL_CAPACITY || (watt && count ? watt * count : null)
  const tech = d.dcr?.cell_technology
  return [
    make,
    watt && count ? `${watt} Wp × ${count} nos.${total ? ` (${thousands(total)} Wp)` : ''}` : '',
    [tech, 'DCR'].filter(Boolean).join(' '),
  ].filter(Boolean).join(', ')
}

function inverterText(d) {
  return [titleCase(d.INVERTER_MAKE), d.INVERTER_CAPACITY ? `${num(d.INVERTER_CAPACITY)} kW` : '', 'On-grid']
    .filter(Boolean).join(' ')
}

function siteText(d) {
  const city = d.INSTALLATION_CITY
  const parts = [
    d.CONSUMER_ADDRESS,
    city ? `Taluka ${city}` : '',
    d.INSTALLATION_DISTRICT ? `District ${d.INSTALLATION_DISTRICT}` : '',
    `Maharashtra${d.PIN_CODE ? ` - ${d.PIN_CODE}` : ''}`,
  ]
  return parts.map((p) => String(p || '').trim().replace(/[,.\s]+$/, '')).filter(Boolean).join(', ')
}

export function bankLetterFileName(d) {
  const name = (d.CONSUMER_NAME || 'Customer').replace(/[\\/:*?"<>|]+/g, ' ').trim()
  return `Bank Letter - ${name}.pdf`
}

function layoutBankLetter(d, opts, reg, bold) {
  const ops = []
  const W = A4.w
  const H = A4.h
  const t = textTools(ops, reg, bold)
  const rect = (x, y, w, h, color, extra = {}) => ops.push({ op: 'rect', x, y, w, h, color, ...extra })
  const line = (x1, y1, x2, y2, thickness = 0.75, color = LINE) => ops.push({ op: 'line', x1, y1, x2, y2, thickness, color })

  const bandH = drawLetterhead(ops, t)

  const L = 56
  const R = W - 56
  const CW = R - L
  let y = H - bandH - 40

  // ── Ref / date ──
  t.right(`Date: ${fmtDay(opts.letterDate)}`, R, y, { font: 'bold', size: 10.5 })
  y -= 30

  // ── To ──
  t.text('To,', L, y, { size: 10.5 })
  y -= 15
  t.text('The Branch Manager,', L, y, { font: 'bold', size: 10.5 })
  y -= 15
  t.text(d.BANK_LOAN || 'Bajaj Finance Limited', L, y, { font: 'bold', size: 10.5 })
  y -= 30

  // ── Title ──
  const title = 'WORK COMPLETION LETTER'
  t.centered(title, W / 2, y, { font: 'bold', size: 14, color: DARK })
  const tw = t.widthOf(title, 'bold', 14)
  line(W / 2 - tw / 2, y - 5, W / 2 + tw / 2, y - 5, 1.2, DARK)
  y -= 22
  const kw = num(d.SOLAR_CAPACITY)
  t.centered(`Sub: Completion of ${kw ? `${kw} kWp ` : ''}on-grid solar rooftop system under PM Surya Ghar: Muft Bijli Yojana`,
    W / 2, y, { size: 9.5, color: MUTED })
  y -= 28

  // ── Body ──
  const size = 10.5
  y = t.paragraph([
    { s: 'This is to certify that' },
    { s: `${LETTERHEAD.shortName},`, font: 'bold' },
    { s: `${LETTERHEAD.town}, Maharashtra has successfully carried out the design, supply, installation, testing and commissioning of a` },
    { s: kw ? `${kw} kWp` : '', font: 'bold' },
    { s: 'on-grid solar photovoltaic grid-connected plant for' },
    { s: (d.CONSUMER_NAME || '').toUpperCase(), font: 'bold' },
    // Addresses often start "At Post …"; don't write "at At Post".
    { s: /^at\b/i.test(siteText(d)) ? `${siteText(d)}.` : `at ${siteText(d)}.` },
  ], L, y, { size, maxWidth: CW, leading: 1.55 })
  y -= 6
  y = t.paragraph([
    { s: 'The project was completed successfully with good quality of work on' },
    { s: fmtDay(d.INSTALLATION_DATE) || '__________', font: 'bold' },
    { s: 'and is working satisfactorily as on date.' },
  ], L, y, { size, maxWidth: CW, leading: 1.55 })
  y -= 14

  // ── System details ──
  const rows = [
    ['Consumer No.', d.CONSUMER_NO || ''],
    ['System capacity', kw ? `${kw} kWp On-grid Solar Rooftop` : ''],
    ['Solar panels', panelText(d)],
    ['Inverter', inverterText(d)],
    ['Inverter Sr. No.', d.INVERTER_SR_NO || ''],
  ]
  const labelW = 120
  const rowPad = 7
  const tableTop = y
  rect(L, y - 20, CW, 20, DARK)
  t.text('System details', L + 10, y - 14, { font: 'bold', size: 10, color: WHITE })
  y -= 20
  rows.forEach(([label, value], i) => {
    const lines = t.wrapRuns([{ s: value || '-', font: 'bold' }], 10, CW - labelW - 20)
    const h = Math.max(1, lines.length) * 13 + rowPad * 2 - 2
    rect(L, y - h, CW, h, i % 2 ? WHITE : BAND)
    t.text(label, L + 10, y - rowPad - 8, { size: 10, color: MUTED })
    lines.forEach((ln, k) => t.text(ln.map((w) => w.s).join(' '), L + labelW, y - rowPad - 8 - k * 13, { font: 'bold', size: 10 }))
    y -= h
  })
  rect(L, y, CW, tableTop - y, null, { stroke: LINE })
  y -= 22

  // ── Panel serial numbers ──
  const serials = d.serials || []
  t.text(`Solar panel serial numbers (${serials.length} nos.)`, L, y, { font: 'bold', size: 10.5, color: DARK })
  y -= 10
  // Room left above the sign-off block (fixed height, stamp included); rows
  // tighten to fit — up to MAX_SERIALS (20) panels always fit on the page.
  const space = y - 10 - 30 - SIGN_OFF_H - 22
  const rowHeight = (rows) => Math.max(11, Math.min(19, space / rows))
  // Columns follow the serials' width (22 = the number before it, 10 = left, 8 = right).
  const { cols, rows: perCol, size: fs } = serialGrid(t, serials, {
    room: (c) => CW / c - 10 - 22 - 8,
    sizeFor: (rows) => Math.min(10, rowHeight(rows) - 3),
    maxRows: Math.max(1, Math.floor(space / 11)),
  })
  const rowH = rowHeight(perCol)
  const colW = CW / cols
  const boxH = perCol * rowH + 10
  rect(L, y - boxH, CW, boxH, BAND, { stroke: LINE })
  for (let c = 1; c < cols; c++) line(L + c * colW, y - 4, L + c * colW, y - boxH + 4)
  serials.forEach((s, i) => {
    const c = Math.floor(i / perCol)
    const r = i % perCol
    const x = L + c * colW + 10
    const by = y - 5 - (r + 1) * rowH + (rowH - fs) / 2 + 1
    t.right(`${i + 1}.`, x + 16, by, { size: fs, color: MUTED })
    t.text(s, x + 22, by, { font: 'bold', size: fs })
  })
  if (!serials.length) t.text('-', L + 10, y - 18, { size: 10, color: MUTED })
  y -= boxH + 30

  // ── Sign-off: our signed stamp (backend/DOCS/vendor_stamp.png, the same
  // image the other documents carry) between "For, Rajlaxmi Agency" and the
  // signatory line, always STAMP_PT square on every letter.
  const signX = R - 170
  t.text('For,', signX, y, { size: 10.5 })
  y -= 15
  t.text(LETTERHEAD.shortName, signX, y, { font: 'bold', size: 11 })
  ops.push({ op: 'image', key: 'stamp', x: signX + 8, y: y - 8 - STAMP_PT, w: STAMP_PT, h: STAMP_PT })
  const sigY = y - 8 - STAMP_PT - 6
  line(signX, sigY, R, sigY, 0.6, MUTED)
  t.text('Authorised Signatory', signX, sigY - 12, { size: 8.5, color: MUTED })

  drawFooter(ops)
  return ops
}

// The green letterhead band across the top of the page; returns its height.
// Shared by every letter on our letterhead (bank letter, guarantee certificate)
// and the tax invoice, which passes the Chalisgaon header (`head`: {name,
// address, contact[]}; default the Pachora LETTERHEAD).
export function drawLetterhead(ops, t, head = LETTERHEAD) {
  const W = A4.w
  const H = A4.h
  const bandH = 96
  ops.push({ op: 'rect', x: 0, y: H - bandH, w: W, h: bandH, color: GREEN })
  ops.push({ op: 'rect', x: 0, y: H - bandH - 4, w: W, h: 4, color: DARK })
  t.centered(head.name, W / 2, H - 42, { font: 'bold', size: t.fitSize(head.name, 'bold', 27, 14, W - 60), color: WHITE })
  t.centered(head.address, W / 2, H - 63, { font: 'bold', size: t.fitSize(head.address, 'bold', 10, 7, W - 60), color: WHITE })
  const contact = head.contact.join('    |    ')
  t.centered(contact, W / 2, H - 79, { font: 'bold', size: t.fitSize(contact, 'bold', 9.5, 7, W - 60), color: WHITE })
  return bandH
}

export function drawFooter(ops) {
  ops.push({ op: 'rect', x: 0, y: 0, w: A4.w, h: 6, color: GREEN })
}

// Builds / previews / prints a one-page letter from a layout function
// (d, opts, reg, bold) → ops that may use the 'stamp' image.
export async function buildLetterPdf(layout, d, opts, title) {
  const { lib, pdf, reg, bold } = await newPdfDoc()
  pdf.setTitle(title)
  pdf.setAuthor(LETTERHEAD.shortName)
  const page = pdf.addPage([A4.w, A4.h])
  const stamp = await pdf.embedPng((await loadImage(stampUrl)).bytes)
  replayToPdf(lib, page, layout(d, opts, reg, bold), { reg, bold }, { stamp })
  return pdf.save()
}

export async function drawLetterPreview(layout, canvas, d, opts, scale = 2) {
  const [{ reg, bold }, stamp] = await Promise.all([getMeasureFonts(), loadImage(stampUrl)])
  replayToCanvas(canvas, layout(d, opts, reg, bold), scale, A4, { stamp: stamp.el })
}

export async function printLetter(layout, d, opts, title) {
  const canvas = document.createElement('canvas')
  await drawLetterPreview(layout, canvas, d, opts, 3.5)
  await printCanvases([canvas], { layout: 'full', title })
}

export const buildBankLetterPdf = (d, opts) =>
  buildLetterPdf(layoutBankLetter, d, opts, `Work Completion Letter - ${d.CONSUMER_NAME || ''}`)

export const drawBankLetterPreview = (canvas, d, opts, scale = 2) =>
  drawLetterPreview(layoutBankLetter, canvas, d, opts, scale)

export const printBankLetter = (d, opts) =>
  printLetter(layoutBankLetter, d, opts, bankLetterFileName(d).replace(/\.pdf$/, ''))
