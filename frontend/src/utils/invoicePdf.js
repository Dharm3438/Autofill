// Tax invoice, drawn in the browser like the bank letter (utils/bankLetterPdf.js)
// and quotations: laid out once as drawing operations (layoutInvoice) and
// replayed into the PDF (pdf-lib) and onto the preview / print canvas, so
// nothing passes through the server. Values come from GET /api/invoices/{id}
// (routers/invoices.py). Header = the quotation / receipt Chalisgaon header
// (COMPANY in quotationPdf.js) on the shared green letterhead band.
//
// Each line's amount includes its GST; lineTax / invoiceTotals work the tax
// backwards — a copy of line_tax / invoice_totals in
// backend/app/models/invoice.py: change both together.
// The standard PDF fonts can't draw ₹, so amounts print as "Rs.".

import { A4, textTools } from './pdfOps'
import { BANK, COMPANY, DEFAULT_HEADER } from './quotationPdf'
import {
  BAND, DARK, LINE, MUTED, STAMP_PT, WHITE, buildLetterPdf, drawFooter, drawLetterhead, drawLetterPreview, fmtDay,
  num, printLetter,
} from './bankLetterPdf'

const INK = [0.12, 0.12, 0.12]

// The quotation's header, as the letterhead band draws it.
export const INVOICE_HEAD = {
  name: COMPANY.name.toUpperCase(),
  address: COMPANY.address,
  contact: COMPANY.contact.split(/\s+\|\s+/),
}
const SELLER_NAME = COMPANY.name

export const INVOICE_TERMS = [
  'Goods once installed will not be taken back.',
  'Module and inverter warranties are given by their makers, as printed above.',
  'Subsidy is paid by the government directly to the consumer and is not part of this invoice.',
  'Subject to Chalisgaon jurisdiction.',
]

// ── GST maths (paise), same as models/invoice.py ──
export function lineTax(amount, rate) {
  const amountP = Math.round(Number(amount) || 0) * 100
  const r = Number(rate) || 0
  const taxable = Math.floor((amountP * 200 + (100 + r)) / (2 * (100 + r)))
  const tax = amountP - taxable
  const cgst = Math.floor((tax + 1) / 2)
  return { taxable, tax, cgst, sgst: tax - cgst }
}

export function invoiceTotals(lines) {
  const out = (lines || []).map((l) => lineTax(l.amount, l.gst_rate))
  const byRate = {}
  ;(lines || []).forEach((l, i) => {
    const r = Number(l.gst_rate) || 0
    byRate[r] ||= { taxable: 0, tax: 0, cgst: 0, sgst: 0 }
    for (const k of Object.keys(byRate[r])) byRate[r][k] += out[i][k]
  })
  const sum = (k) => out.reduce((a, t) => a + t[k], 0)
  return {
    lines: out,
    byRate: Object.keys(byRate).map(Number).sort((a, b) => a - b).map((rate) => ({ rate, ...byRate[rate] })),
    taxable: sum('taxable'), tax: sum('tax'), cgst: sum('cgst'), sgst: sum('sgst'),
  }
}

// 1234567 paise → "12,345.67"
export const paise = (p) => (Number(p || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const rupees = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })

// 180450 → "One Lakh Eighty Thousand Four Hundred Fifty"
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven', 'Twelve',
  'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen']
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']
function twoDigits(n) {
  return n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`
}
export function rupeesInWords(amount) {
  let n = Math.floor(Math.abs(Number(amount) || 0))
  if (!n) return 'Zero'
  const parts = []
  for (const [size, word] of [[1e7, 'Crore'], [1e5, 'Lakh'], [1e3, 'Thousand'], [100, 'Hundred']]) {
    const q = Math.floor(n / size)
    if (q) {
      parts.push(`${size === 1e7 ? rupeesInWords(q) : twoDigits(q)} ${word}`)
      n %= size
    }
  }
  if (n) parts.push(twoDigits(n))
  return parts.join(' ')
}

const qtyText = (l) => `${num(l.qty)}${l.unit ? ` ${l.unit}` : ''}`

// Received so far / balance only make sense when the invoice is for the real
// price the payments are counted against (SYSTEM_COST).
export function showsBalance(d, inv) {
  return !!(d.customer?.SYSTEM_COST && Number(inv.total) === Number(d.customer.SYSTEM_COST))
}

export function invoiceFileName(d, inv) {
  const name = (d.customer?.CONSUMER_NAME || 'Customer').replace(/[\\/:*?"<>|]+/g, ' ').trim()
  const no = (inv?.invoice_no || 'Draft').replace(/\//g, '-')
  return `Invoice ${no} - ${name}.pdf`
}

function siteText(c) {
  const parts = [c.CONSUMER_ADDRESS, c.INSTALLATION_CITY, c.INSTALLATION_DISTRICT]
  return parts.map((p) => String(p || '').trim().replace(/[,.\s]+$/, '')).filter(Boolean)
    .filter((p, i, all) => i === 0 || !String(all[0]).toLowerCase().includes(p.toLowerCase()))
    .join(', ')
}

// d = GET /invoices answer; inv = the invoice being shown (saved or the form's).
function layoutInvoice(d, inv, reg, bold) {
  const ops = []
  const W = A4.w
  const H = A4.h
  const t = textTools(ops, reg, bold)
  const c = d.customer || {}
  const rect = (x, y, w, h, color, extra = {}) => ops.push({ op: 'rect', x, y, w, h, color, ...extra })
  const line = (x1, y1, x2, y2, thickness = 0.75, color = LINE) => ops.push({ op: 'line', x1, y1, x2, y2, thickness, color })
  const L = 34
  const R = W - 34
  const CW = R - L

  const bandH = drawLetterhead(ops, t, INVOICE_HEAD)
  let y = H - bandH - 4 - 26

  // ── Title row ──
  t.text(`GSTIN ${DEFAULT_HEADER.company_gstin}   ·   State code 27 - Maharashtra`, L, y, { size: 8.5, color: MUTED })
  t.right('TAX INVOICE', R, y + 2, { font: 'bold', size: 15, color: DARK })
  t.right('ORIGINAL FOR RECIPIENT', R, y - 9, { size: 6.5, color: MUTED })
  y -= 16
  line(L, y, R, y, 1.2, DARK)

  // ── Bill to (left) and invoice details (right) ──
  const splitX = L + CW * 0.56
  const boxTop = y
  let ly = y - 13
  t.text('BILL TO / SHIP TO (INSTALLATION SITE)', L + 8, ly, { size: 6.5, color: MUTED })
  ly -= 14
  t.text(c.CONSUMER_NAME || '', L + 8, ly, { font: 'bold', size: t.fitSize(c.CONSUMER_NAME || '', 'bold', 11.5, 8, splitX - L - 16) })
  ly -= 12
  const addr = t.wrapRuns([{ s: siteText(c) }], 8.5, splitX - L - 16).slice(0, 3)
  for (const ln of addr) {
    t.text(ln.map((w) => w.s).join(' '), L + 8, ly, { size: 8.5 })
    ly -= 11
  }
  const contact = [c.PIN_CODE ? `PIN ${c.PIN_CODE}` : '', c.CONSUMER_PHONE ? `Mobile ${c.CONSUMER_PHONE}` : ''].filter(Boolean).join('   ·   ')
  if (contact) { t.text(contact, L + 8, ly, { size: 8.5 }); ly -= 11 }
  t.text(`Consumer no. ${c.CONSUMER_NO || '-'}   ·   GSTIN: ${inv.customer_gstin || 'Unregistered'}`, L + 8, ly, { size: 8.5 })
  ly -= 8

  const kv = [
    ['Invoice no.', inv.invoice_no || '—', true],
    ['Invoice date', fmtDay(inv.date)],
    ['Place of supply', '27 - Maharashtra'],
    ['Reverse charge', 'No'],
    ['DISCOM app no.', [c.CONSUMER_APP_NO, fmtDay(c.CONSUMER_APP_DATE)].filter(Boolean).join(' / ') || '-'],
    ['System', c.SOLAR_CAPACITY ? `${num(c.SOLAR_CAPACITY)} kW on-grid` : '-'],
  ]
  let ry = y - 14
  for (const [k, v, strong] of kv) {
    t.text(k, splitX + 8, ry, { size: 8, color: MUTED })
    t.text(v, splitX + 82, ry, { font: strong ? 'bold' : 'reg', size: strong ? 9 : 8.5 })
    ry -= 12.5
  }
  const boxBottom = Math.min(ly, ry + 4) - 4
  rect(L, boxBottom, CW, boxTop - boxBottom, null, { stroke: LINE })
  line(splitX, boxTop, splitX, boxBottom)
  y = boxBottom - 12

  // ── Items ──
  const totals = invoiceTotals(inv.lines)
  // column right edges / left edges
  // x of each column: hsn = its left edge, the numbers = their right edges
  const col = { no: L + 6, desc: L + 22, hsn: L + 262, qty: L + 322, rate: L + 386, taxable: L + 448, gst: L + 474, gstAmt: R - 5 }
  const headH = 18
  rect(L, y - headH, CW, headH, DARK)
  const hy = y - 12
  const head = { size: 7, font: 'bold', color: WHITE }
  t.text('#', col.no, hy, head)
  t.text('DESCRIPTION', col.desc, hy, head)
  t.text('HSN/SAC', col.hsn, hy, head)
  t.right('QTY', col.qty, hy, head)
  t.right('RATE', col.rate, hy, head)
  t.right('TAXABLE', col.taxable, hy, head)
  t.right('GST', col.gst, hy, head)
  t.right('GST AMT', col.gstAmt, hy, head)
  y -= headH
  const descW = col.hsn - 8 - col.desc
  // Everything about an item stays inside the description column; the numbers
  // sit on its first row only.
  const isWarranty = (d) => /warranty\s*$/i.test(d)
  // A word wider than the column (a long serial number) is cut into pieces that fit,
  // so it wraps onto the next row instead of running into the numbers.
  const breakLong = (text, font, size) => String(text).split(/\s+/).map((w) => {
    if (t.widthOf(w, font, size) <= descW) return w
    const parts = []
    let cur = ''
    for (const ch of w) {
      if (cur && t.widthOf(cur + ch, font, size) > descW) { parts.push(cur); cur = '' }
      cur += ch
    }
    return [...parts, cur].join(' ')
  }).join(' ')
  inv.lines.forEach((l, i) => {
    const rich = !!((l.details && l.details.length) || (l.serials && l.serials.length))
    const rows = []   // {s, size, font, color, lead}: lead = space taken above the baseline
    const add = (text, size, opts = {}, lead = size + 2.5) => {
      t.wrapRuns([{ s: breakLong(text, opts.font || 'reg', size), font: opts.font || 'reg' }], size, descW).forEach((ln, k) => {
        rows.push({ s: ln.map((w) => w.s).join(' '), size, font: opts.font || 'reg', color: opts.color, lead: k ? size + 2.5 : lead })
      })
    }
    add(l.description || '', rich ? 9.4 : 8.8, { font: rich ? 'bold' : 'reg' }, 0)
    // One size for every row under the item: a new product (inverter / panel) starts
    // with a little space, its serial number and warranty (grey) follow close under it,
    // and the panel serial numbers come last as plain comma-separated text.
    const SUB = 8
    ;(l.details || []).forEach((d) => {
      if (isWarranty(d)) add(d, SUB, { color: MUTED }, 10.5)
      else if (/inverter|panel/i.test(d)) add(d, SUB, {}, 13)
      else add(d, SUB, {}, 10.5)
    })
    if (l.note) add(l.note, SUB, { color: MUTED }, 10.5)
    const serials = l.serials || []
    if (serials.length) add(serials.join(', '), SUB, {}, 13)
    const textH = rows.reduce((a, r) => a + r.lead, 0)
    const rowH = 12 + textH + 7
    if (i % 2 === 1) rect(L, y - rowH, CW, rowH, BAND)
    const top = y - 12
    const tx = totals.lines[i]
    const qty = Number(l.qty) || 1
    t.text(String(i + 1), col.no, top, { size: 8.5 })
    let dy = top
    for (const r of rows) {
      dy -= r.lead
      t.text(r.s, col.desc, dy, { size: r.size, font: r.font, color: r.color })
    }
    t.text(l.hsn || '-', col.hsn, top, { size: 8.5 })
    t.right(qtyText(l), col.qty, top, { size: 8.5 })
    t.right(paise(Math.round(tx.taxable / qty)), col.rate, top, { size: 8.5 })
    t.right(paise(tx.taxable), col.taxable, top, { size: 8.5 })
    t.right(`${l.gst_rate}%`, col.gst, top, { size: 8.5 })
    t.right(paise(tx.tax), col.gstAmt, top, { size: 8.5 })
    y -= rowH
    line(L, y, R, y, 0.5)
  })
  line(L, y, R, y, 1.1, DARK)
  y -= 13
  t.text('Total', col.desc, y, { font: 'bold', size: 9 })
  t.right(paise(totals.taxable), col.taxable, y, { font: 'bold', size: 9 })
  t.right(paise(totals.tax), col.gstAmt, y, { font: 'bold', size: 9 })
  y -= 14

  // ── Tax summary + words (left), totals (right) ──
  const lowTop = y
  const sumW = CW * 0.56 - 12
  const sc = [L, L + sumW * 0.18, L + sumW * 0.42, L + sumW * 0.6, L + sumW * 0.78, L + sumW]
  const sRow = (cells, yy, opts) => {
    t.text(cells[0], sc[0] + 4, yy, opts)
    for (let k = 1; k < cells.length; k++) t.right(cells[k], sc[k + 1] - 4, yy, opts)
  }
  rect(L, y - 14, sumW, 14, BAND)
  sRow(['GST rate', 'Taxable', 'CGST', 'SGST', 'Total tax'], y - 10, { size: 7, font: 'bold' })
  y -= 14
  for (const r of totals.byRate) {
    y -= 11
    sRow([`${r.rate}%`, paise(r.taxable), paise(r.cgst), paise(r.sgst), paise(r.tax)], y + 3, { size: 7.5 })
  }
  y -= 12
  sRow(['Total', paise(totals.taxable), paise(totals.cgst), paise(totals.sgst), paise(totals.tax)], y + 3, { size: 7.5, font: 'bold' })
  y -= 3
  rect(L, y, sumW, lowTop - y, null, { stroke: LINE })
  line(L, lowTop - 14, L + sumW, lowTop - 14, 0.5)
  line(L, y + 12, L + sumW, y + 12, 0.5)
  y -= 16
  t.text('AMOUNT IN WORDS', L, y, { size: 6.5, color: MUTED })
  y -= 11
  const words = `Rupees ${rupeesInWords(inv.total)} Only`
  for (const ln of t.wrapRuns([{ s: words, font: 'bold' }], 8.5, sumW).slice(0, 2)) {
    t.text(ln.map((w) => w.s).join(' '), L, y, { font: 'bold', size: 8.5 })
    y -= 11
  }
  const leftBottom = y

  const tx0 = L + CW * 0.56 + 6
  let ty = lowTop - 10
  const tRow = (k, v, opts = {}) => {
    t.text(k, tx0, ty, { size: 9, ...opts })
    t.right(v, R, ty, { size: 9, ...opts })
    ty -= 14
  }
  tRow('Taxable value', `Rs. ${paise(totals.taxable)}`)
  tRow('CGST', `Rs. ${paise(totals.cgst)}`)
  tRow('SGST', `Rs. ${paise(totals.sgst)}`)
  ty -= 2
  rect(tx0 - 6, ty - 8, R - tx0 + 6, 22, DARK)
  t.text('Invoice total', tx0, ty, { font: 'bold', size: 10.5, color: WHITE })
  t.right(`Rs. ${rupees(inv.total)}`, R - 6, ty, { font: 'bold', size: 11.5, color: WHITE })
  ty -= 26
  if (showsBalance(d, inv)) {
    const received = Number(d.received) || 0
    t.text('Payment status', tx0, ty, { size: 7.5, color: MUTED })
    t.right(`Received Rs. ${rupees(received)}   ·   Balance Rs. ${rupees(Math.max(Number(inv.total) - received, 0))}`,
      R, ty, { size: 7.5, color: MUTED })
    ty -= 12
  }
  y = Math.min(leftBottom, ty) - 14

  // ── Foot of the page: terms (left) and sign-off with the stamp (right), then
  // our bank details full width. Sits at the bottom of the page whatever the
  // items take, unless they reach down that far (then it follows them).
  const bankHeadH = 16
  const bankRowH = 12
  const bankRows = [
    [['Account name', BANK.account_name], ['IFSC', BANK.ifsc]],
    [['Bank', BANK.bank], ['Branch', BANK.branch]],
    [['Account no.', BANK.account_no], ['Account type', BANK.account_type]],
  ]
  const bankH = bankHeadH + bankRows.length * bankRowH + 6
  const SIGN_H = 13 + 6 + STAMP_PT + 6 + 11   // "For," down to "Authorised Signatory"
  const footH = SIGN_H + 16 + bankH
  y = Math.min(y, 32 + footH)

  const signX = R - 160
  let fy = y
  t.text('TERMS', L, fy, { size: 6.5, color: MUTED })
  fy -= 11
  INVOICE_TERMS.forEach((s, i) => {
    for (const [j, ln] of t.wrapRuns([{ s }], 7.8, signX - L - 30).entries()) {
      t.text(`${j ? '   ' : `${i + 1}. `}${ln.map((w) => w.s).join(' ')}`, L, fy, { size: 7.8, color: INK })
      fy -= 10
    }
  })
  let sy = y
  t.text('For,', signX, sy, { size: 9 })
  sy -= 13
  t.text(SELLER_NAME, signX, sy, { font: 'bold', size: 10 })
  ops.push({ op: 'image', key: 'stamp', x: signX + 8, y: sy - 6 - STAMP_PT, w: STAMP_PT, h: STAMP_PT })
  const sigY = sy - 6 - STAMP_PT - 6
  line(signX, sigY, R, sigY, 0.6, MUTED)
  t.text('Authorised Signatory', signX, sigY - 11, { size: 8, color: MUTED })

  const bankTop = Math.min(fy, sigY - 11) - 16
  rect(L, bankTop - bankH, CW, bankH, BAND)
  rect(L, bankTop - bankHeadH, CW, bankHeadH, DARK)
  t.text('Bank Details for Payment', L + 8, bankTop - 11.5, { font: 'bold', size: 9, color: WHITE })
  t.text(`  (NEFT / RTGS / IMPS / Cheque in favour of "${BANK.account_name}")`,
    L + 8 + t.widthOf('Bank Details for Payment', 'bold', 9), bankTop - 11.5, { size: 8, color: WHITE })
  rect(L, bankTop - bankH, CW, bankH, null, { stroke: DARK })
  bankRows.forEach((row, i) => {
    const by = bankTop - bankHeadH - 12 - i * bankRowH
    row.forEach(([label, value], k) => {
      const x = L + 8 + k * (CW / 2)
      t.text(label, x, by, { size: 8.5, color: MUTED })
      t.text(value, x + 78, by, { font: 'bold', size: 9 })
    })
  })

  t.centered('This is a computer-generated invoice.', W / 2, 18, { size: 7, color: MUTED })
  drawFooter(ops)
  return ops
}

const layout = (d, inv, reg, bold) => layoutInvoice(d, inv, reg, bold)

export const buildInvoicePdf = (d, inv) =>
  buildLetterPdf(layout, d, inv, invoiceFileName(d, inv).replace(/\.pdf$/, ''))

export const drawInvoicePreview = (canvas, d, inv, scale = 2) => drawLetterPreview(layout, canvas, d, inv, scale)

export const printInvoice = (d, inv) => printLetter(layout, d, inv, invoiceFileName(d, inv).replace(/\.pdf$/, ''))

export function invoiceMessage(d, inv) {
  const c = d.customer || {}
  return [
    `Namaskar ${c.CONSUMER_NAME || ''},`,
    '',
    `Please find your tax invoice ${inv.invoice_no || ''} dated ${fmtDay(inv.date)} for your ${c.SOLAR_CAPACITY ? `${num(c.SOLAR_CAPACITY)} kW ` : ''}solar system.`,
    `Invoice total: Rs. ${rupees(inv.total)}`,
    '',
    `- ${SELLER_NAME}`,
  ].join('\n')
}
