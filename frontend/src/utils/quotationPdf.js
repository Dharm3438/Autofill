// Draws a quotation (one A4 page) in the browser with pdf-lib, from a
// quotation's fields. Nothing goes through the server, so a preview or a
// download costs no Render bandwidth. pdf-lib is loaded only when a PDF is
// first built (dynamic import), so it stays out of the main bundle.
//
// Laid out in the same style as our other letters (utils/bankLetterPdf.js:
// green header band, dark table headers, light bands) and replayed into the
// PDF and onto the preview / print canvas (utils/pdfOps.js). Only the values in
// `q` change per quotation (the header's mobile too: a dealer prints their own);
// every other line of the template is the same for everyone and is written here.

import { A4, getMeasureFonts, loadImage, newPdfDoc, replayToCanvas, replayToPdf, textTools } from './pdfOps'
import stampUrl from '../assets/vendor_stamp.png'
import { printCanvases } from './print'

// Our own header, the quotation form's starting point. Same as DEFAULT_HEADER in
// backend/app/models/quotation.py.
export const DEFAULT_HEADER = {
  company_name: 'Rajlaxmi Agency',
  company_address: 'Ganesh Cross Road, Near Naik Photo Studio, Chalisgaon-424101',
  company_mobile: '9975701977',
  company_gstin: '27CKFPK3379F1ZZ',
}

// Our company as printed on payment receipts (utils/receiptImage.js): the same
// Chalisgaon header as the quotation.
export const COMPANY = {
  name: DEFAULT_HEADER.company_name,
  address: DEFAULT_HEADER.company_address,
  contact: `Phone: ${DEFAULT_HEADER.company_mobile}    |    GSTIN: ${DEFAULT_HEADER.company_gstin}`,
}

// Our bank account, printed on the quotation under the payment terms (and to be
// used on the tax invoice). Change it here only.
export const BANK = {
  account_name: 'Rajlaxmi Agency',
  bank: 'Kotak Mahindra Bank',
  account_no: '5448180338',
  ifsc: 'KKBK0002030',
  branch: 'Chalisgaon',
  account_type: 'Current',
}

// Same lists and rule as backend/app/models/quotation.py.
export const INSTALLATION_TYPES = ['Residential', 'Commercial']
export const PHASES = ['Single Phase', 'Three Phase']
export const CABLE_SIZES = ['2.5 sq mm', '4 sq mm', '6 sq mm', '4 core 10 sq mm aluminium']
// Up to 3.99 kW 2.5 sq mm; 4–6.5 kW 4 sq mm; above 6.5 kW 6 sq mm (above 10 kW
// the 4 core 10 sq mm aluminium cable). The form lets the user pick another.
export function defaultCable(kw) {
  const n = Number(kw)
  if (n < 4) return '2.5 sq mm'
  if (n <= 6.5) return '4 sq mm'
  if (n <= 10) return '6 sq mm'
  return '4 core 10 sq mm aluminium'
}

export function headerContact(q) {
  return [
    q.company_mobile ? `Phone: ${q.company_mobile}` : '',
    q.company_gstin ? `GSTIN: ${q.company_gstin}` : '',
  ].filter(Boolean).join('    |    ')
}

// PM Surya Ghar central subsidy — same rule as subsidy_for_kw in
// backend/app/models/installation.py: ₹30,000/kW up to 2 kW, ₹18,000/kW from
// 2 to 3 kW, max ₹78,000.
export function subsidyForKw(kw) {
  const n = Number(kw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return Math.round(30000 * Math.min(n, 2) + 18000 * Math.max(Math.min(n, 3) - 2, 0))
}

const num = (v) => String(Number(v))
const money = (v) => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })
// "10 YEAR" / "10 years" → "10 years"
function years(w, fallback) {
  const m = /(\d+)/.exec(String(w || fallback))
  return m ? `${m[1]} ${m[1] === '1' ? 'year' : 'years'}` : String(w || fallback)
}

export function fmtQuoteDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '')
  return m ? `${m[3]}-${m[2]}-${m[1]}` : ''
}

const phaseOf = (q) => q.phase || 'Single Phase'
const typeOf = (q) => q.installation_type || 'Residential'
const cableOf = (q) => q.cable_size || defaultCable(q.system_kw)

// The rows of the components table: [component, specification, bold?]
export function quotationRows(q) {
  const phase = phaseOf(q)
  return [
    [`Solar Inverter (${phase})`,
      `${q.inverter_make} ${num(q.inverter_kw)} kW ${phase.toLowerCase()} on-grid inverter, ${years(q.inverter_warranty, '10')} warranty`],
    ['Solar PV Modules',
      `${q.panel_company} ${q.panel_watt} Wp × ${q.no_of_panels} nos.${q.panel_type ? `, ${q.panel_type}` : ''}, ${years(q.panel_warranty, '30')} performance warranty`],
    ['Module Mounting Structure',
      'GI structure, front height 6 ft (1.5 × 3 inch Apollo GI pipe; 1.5 × 0.75 inch GI pipe for walkway and ladder)'],
    ['DC Distribution Box (DCDB)', '1 input / 1 output, with fuse and surge protection'],
    ['AC Distribution Box (ACDB)', 'With MCB and surge protection'],
    ['DC Cable', `Polycab ${cableOf(q)}`],
    ['AC Cable', `Polycab ${cableOf(q)}`],
    ['Earthing & Lightning Protection',
      '3 earthing wires (4 sq mm, 20 m), 3 earthing rods with earthing chemical bags; 1 lightning arrester with 16 sq mm aluminium cable (ISI mark)'],
    ['Electrical Accessories', 'All electrical fitting accessories'],
    ['Generation Meter', `${phase.toLowerCase()} generation meter × 1`.replace(/^./, (c) => c.toUpperCase())],
    ['Approx. Generation', `Up to ${q.monthly_units} units per month (average)`, true],
  ]
}

export function quotationFileName(q) {
  const name = (q.customer_name || 'Customer').replace(/[\\/:*?"<>|]+/g, ' ').trim()
  return `Quotation - ${name} - ${num(q.system_kw)} kW.pdf`
}

// Colours as [r, g, b] (0–1); the same as the other letters.
const GREEN = [0.118, 0.725, 0.494]
const DARK = [0.102, 0.227, 0.165]
const MUTED = [0.4, 0.4, 0.4]
const LINE = [0.8, 0.84, 0.82]
const BAND = [0.945, 0.969, 0.957]
const WHITE = [1, 1, 1]
const INK = [0.12, 0.12, 0.12]
const STAMP_PT = 80 // same as the bank letters (utils/bankLetterPdf.js)

// Lays the page out once as a list of drawing operations (utils/pdfOps.js);
// text is measured with pdf-lib's Helvetica metrics, so it wraps exactly as in
// the PDF.
function layoutQuotation(q, reg, bold) {
  const ops = []
  const W = A4.w
  const H = A4.h
  const t = textTools(ops, reg, bold)
  const rect = (x, y, w, h, color, extra = {}) => ops.push({ op: 'rect', x, y, w, h, color, ...extra })
  const line = (x1, y1, x2, y2, thickness = 0.75, color = LINE) => ops.push({ op: 'line', x1, y1, x2, y2, thickness, color })

  // ── Header band: our company (long names shrink, long addresses wrap to 2 lines) ──
  const bandH = 96
  const headW = W - 60
  rect(0, H - bandH, W, bandH, GREEN)
  rect(0, H - bandH - 4, W, 4, DARK)
  const name = (q.company_name || DEFAULT_HEADER.company_name).toUpperCase()
  t.centered(name, W / 2, H - 42, { font: 'bold', size: t.fitSize(name, 'bold', 27, 14, headW), color: WHITE })
  let addrSize = 10
  let addr = q.company_address ? t.wrapRuns([{ s: q.company_address, font: 'bold' }], addrSize, headW) : []
  while (addr.length > 1 && addrSize > 7.5) {
    addrSize -= 0.5
    addr = t.wrapRuns([{ s: q.company_address, font: 'bold' }], addrSize, headW)
  }
  addr = addr.slice(0, 2).map((ln) => ln.map((w) => w.s).join(' '))
  const contact = headerContact(q)
  const lines = [...addr.map((l) => [l, addrSize]), ...(contact ? [[contact, t.fitSize(contact, 'bold', 9.5, 7, headW)]] : [])]
  let hy = lines.length > 2 ? H - 60 : H - 63
  for (const [l, size] of lines) {
    t.centered(l, W / 2, hy, { font: 'bold', size, color: WHITE })
    hy -= size + 6
  }

  const L = 44
  const R = W - 44
  const CW = R - L
  let y = H - bandH - 32

  // ── Title + date ──
  const title = 'QUOTATION'
  t.centered(title, W / 2, y, { font: 'bold', size: 14, color: DARK })
  const tw = t.widthOf(title, 'bold', 14)
  line(W / 2 - tw / 2, y - 5, W / 2 + tw / 2, y - 5, 1.2, DARK)
  // A customer's quotation (bank loans, made with the documents) carries no date.
  if (q.date) t.right(`Date: ${fmtQuoteDate(q.date)}`, R, y, { font: 'bold', size: 10.5 })
  y -= 24

  // ── To ──
  t.text('To,', L, y, { size: 10 })
  y -= 14
  t.text(q.customer_name, L, y, { font: 'bold', size: 11 })
  const toLines = [
    ...(q.address ? t.wrapRuns([{ s: q.address }], 10, CW * 0.65).slice(0, 2).map((ln) => ln.map((w) => w.s).join(' ')) : []),
    ...(q.mobile ? [`Mobile: ${q.mobile}`] : []),
  ]
  for (const l of toLines) {
    y -= 13
    t.text(l, L, y, { size: 10, color: [0.25, 0.25, 0.25] })
  }
  y -= 22

  // ── Subject ──
  const sub = `Sub: Quotation for ${num(q.system_kw)} kW ${typeOf(q)} On-grid Rooftop Solar System (${phaseOf(q)})`
  t.text(sub, L, y, { font: 'bold', size: t.fitSize(sub, 'bold', 10.5, 8, CW) })
  y -= 12

  // ── Components table ──
  const cols = [L, L + 30, L + 196, R] // Sr. | Component | Specification
  const pad = 5.5
  const size = 9.5
  const lh = 11.8
  const headH = 20
  const tableTop = y
  rect(L, y - headH, CW, headH, DARK)
  t.centered('Sr.', (cols[0] + cols[1]) / 2, y - 13.5, { font: 'bold', size: 9.5, color: WHITE })
  t.text('Component', cols[1] + pad, y - 13.5, { font: 'bold', size: 9.5, color: WHITE })
  t.text('Specification', cols[2] + pad, y - 13.5, { font: 'bold', size: 9.5, color: WHITE })
  y -= headH
  const joined = (ln) => ln.map((w) => w.s).join(' ')
  quotationRows(q).forEach(([component, spec, isBold], i) => {
    const font = isBold ? 'bold' : 'reg'
    const compLines = t.wrapRuns([{ s: component, font: 'bold' }], size, cols[2] - cols[1] - 2 * pad)
    const specLines = t.wrapRuns([{ s: spec, font }], size, cols[3] - cols[2] - 2 * pad)
    const h = Math.max(compLines.length, specLines.length) * lh + 2 * pad - 1
    rect(L, y - h, CW, h, i % 2 ? WHITE : BAND)
    const base = y - pad - size + 1.5
    t.centered(String(i + 1), (cols[0] + cols[1]) / 2, base, { size, color: MUTED })
    compLines.forEach((ln, k) => t.text(joined(ln), cols[1] + pad, base - k * lh, { font: 'bold', size }))
    specLines.forEach((ln, k) => t.text(joined(ln), cols[2] + pad, base - k * lh, { font, size }))
    y -= h
    line(L, y, R, y)
  })
  rect(L, y, CW, tableTop - y, null, { stroke: LINE })
  line(cols[1], tableTop - headH, cols[1], y)
  line(cols[2], tableTop - headH, cols[2], y)
  y -= 12

  // ── Price ── (no subsidy rows when there is none, e.g. commercial)
  const subsidy = Number(q.subsidy || 0)
  const prices = subsidy > 0
    ? [
        ['Total Price', q.total_pay, false],
        ['Subsidy (deposited in your bank account)', subsidy, false],
        ['Price after Subsidy', Number(q.total_pay || 0) - subsidy, true],
      ]
    : [['Total Price', q.total_pay, true]]
  const priceX = L + CW * 0.42
  const priceH = 21
  const priceTop = y
  prices.forEach(([label, amount, strong], i) => {
    const fill = strong ? DARK : i % 2 ? WHITE : BAND
    const color = strong ? WHITE : INK
    rect(priceX, y - priceH, R - priceX, priceH, fill)
    t.text(label, priceX + 10, y - 14, { font: strong ? 'bold' : 'reg', size: 10, color })
    t.right(`Rs. ${money(amount)}/-`, R - 10, y - 14, { font: 'bold', size: strong ? 11 : 10, color })
    y -= priceH
  })
  rect(priceX, y, R - priceX, priceTop - y, null, { stroke: LINE })
  // Validity beside the price box.
  const validity = t.wrapRuns([{ s: 'Price includes supply, transportation, installation, testing and commissioning of the grid-connected rooftop solar system with all the components listed above.' }],
    8.5, priceX - L - 14)
  t.text('Validity: 15 days from the date of this offer', L, priceTop - 12, { font: 'bold', size: 9, color: DARK })
  validity.forEach((ln, k) => t.text(joined(ln), L, priceTop - 25 - k * 10.5, { size: 8.5, color: MUTED }))
  y = Math.min(y, priceTop - 25 - validity.length * 10.5) - 12

  // ── Terms ──
  const bullet = (s, yy) => {
    rect(L + 4, yy + 2.5, 2.6, 2.6, DARK)
    t.text(s, L + 13, yy, { size: 9.5 })
  }
  const termsTop = y
  t.text('Payment Terms', L, y, { font: 'bold', size: 10, color: DARK })
  t.text('  (Cheque / DD / RTGS / online transfer)', L + t.widthOf('Payment Terms', 'bold', 10), y, { size: 9, color: MUTED })
  for (const s of [
    'Rs. 50,000 at the time of order booking',
    '80% of the amount in advance, before material supply',
    '15% immediately after the installation is complete',
    '5% after the net meter is installed',
  ]) {
    y -= 13
    bullet(s, y)
  }
  y -= 18
  t.text('Cancellation', L, y, { font: 'bold', size: 10, color: DARK })
  t.text('  (after the date of the purchase order)', L + t.widthOf('Cancellation', 'bold', 10), y, { size: 9, color: MUTED })
  for (const s of [
    'Within 7 days: 90% of the payment refunded',
    '8 to 15 days: 50% of the payment refunded',
    'After 15 days: no refund',
  ]) {
    y -= 13
    bullet(s, y)
  }

  // ── Sign-off, beside the terms: our signed stamp (the same image and size
  // as on the bank letters, STAMP_PT) between the name and the signatory line.
  const signX = R - 170
  t.text('For,', signX, termsTop, { size: 10 })
  t.text(q.company_name || DEFAULT_HEADER.company_name, signX, termsTop - 14, { font: 'bold', size: 10.5 })
  ops.push({ op: 'image', key: 'stamp', x: signX + 8, y: termsTop - 22 - STAMP_PT, w: STAMP_PT, h: STAMP_PT })
  const sigY = termsTop - 22 - STAMP_PT - 6
  line(signX, sigY, R, sigY, 0.6, MUTED)
  t.text('Authorised Signatory', signX, sigY - 12, { size: 8.5, color: MUTED })

  // ── Bank details, full width under the terms and the sign-off ──
  const bankHeadH = 17
  const bankRowH = 12
  const bankRows = [
    [['Account name', BANK.account_name], ['IFSC', BANK.ifsc]],
    [['Bank', BANK.bank], ['Branch', BANK.branch]],
    [['Account no.', BANK.account_no], ['Account type', BANK.account_type]],
  ]
  const bankH = bankHeadH + bankRows.length * bankRowH + 6
  const bankTop = Math.min(y - 12, sigY - 18)
  rect(L, bankTop - bankH, CW, bankH, BAND)
  rect(L, bankTop - bankHeadH, CW, bankHeadH, DARK)
  t.text('Bank Details for Payment', L + 8, bankTop - 12, { font: 'bold', size: 9.5, color: WHITE })
  t.text(`  (NEFT / RTGS / IMPS / Cheque in favour of "${BANK.account_name}")`,
    L + 8 + t.widthOf('Bank Details for Payment', 'bold', 9.5), bankTop - 12, { size: 8.5, color: WHITE })
  rect(L, bankTop - bankH, CW, bankH, null, { stroke: DARK })
  const half = CW / 2
  bankRows.forEach((row, i) => {
    const by = bankTop - bankHeadH - 12.5 - i * bankRowH
    row.forEach(([label, value], k) => {
      const x = L + 8 + k * half
      t.text(label, x, by, { size: 9, color: MUTED })
      t.text(value, x + 78, by, { font: 'bold', size: 9.5 })
    })
  })

  rect(0, 0, W, 6, GREEN)
  return ops
}

export async function buildQuotationPdf(q) {
  const { lib, pdf, reg, bold } = await newPdfDoc()
  pdf.setTitle(`Quotation - ${q.customer_name}`)
  pdf.setAuthor(q.company_name || DEFAULT_HEADER.company_name)
  const page = pdf.addPage([A4.w, A4.h])
  const stamp = await pdf.embedPng((await loadImage(stampUrl)).bytes)
  replayToPdf(lib, page, layoutQuotation(q, reg, bold), { reg, bold }, { stamp })
  return pdf.save()
}

// Draws the quotation onto a <canvas> (the live preview). Works on every
// screen, phones included, which can't show a PDF inside the page. No PDF is
// built, so a preview costs a few milliseconds and no PDF viewer reload.
export async function drawQuotationPreview(canvas, q, scale = 2) {
  const [{ reg, bold }, stamp] = await Promise.all([getMeasureFonts(), loadImage(stampUrl)])
  replayToCanvas(canvas, layoutQuotation(q, reg, bold), scale, A4, { stamp: stamp.el })
}

export async function quotationPdfFile(q) {
  const bytes = await buildQuotationPdf(q)
  return new File([bytes], quotationFileName(q), { type: 'application/pdf' })
}

// Prints the quotation on A4. Drawn like the preview (no PDF is built) at
// about 250 dpi, through utils/print.js, which works on phones too.
export async function printQuotation(q) {
  const canvas = document.createElement('canvas')
  await drawQuotationPreview(canvas, q, 3.5)
  await printCanvases([canvas], { layout: 'full', title: quotationFileName(q).replace(/\.pdf$/, '') })
}
