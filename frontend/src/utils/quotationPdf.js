// Draws a quotation (one A4 page) in the browser with
// pdf-lib, from a quotation's fields. Nothing goes through the server, so a
// preview or a download costs no Render bandwidth. pdf-lib is loaded only
// when a PDF is first built (dynamic import), so it stays out of the main
// bundle every other page downloads.
//
// Only the values in `q` change per quotation (the header too: company name,
// address, mobile and GSTIN, so a dealer can print their own); every other
// line of the template is the same for everyone and is written here.

import { printCanvases } from './print'

// Our company as printed on payment receipts (utils/receiptImage.js).
// Quotations print their own, editable header (below) instead.
export const COMPANY = {
  name: 'Rajlaxmi Agency',
  address: 'Ch.Shivaji Nagar, Hirapur Road, Beside Post Office Chalisgaon, 424101',
  contact: 'Phone no - 9975701977 GSTIN27CKFPK3379F1ZZ',
}

// Our own header, the quotation form's starting point. Same as DEFAULT_HEADER in
// backend/app/models/quotation.py.
export const DEFAULT_HEADER = {
  company_name: 'Rajlaxmi Agency',
  company_address: 'Ch.Shivaji Nagar, Hirapur Road, Beside Post Office Chalisgaon, 424101',
  company_mobile: '9975701977',
  company_gstin: '27CKFPK3379F1ZZ',
}

export function headerContact(q) {
  return [
    q.company_mobile ? `Phone no - ${q.company_mobile}` : '',
    q.company_gstin ? `GSTIN ${q.company_gstin}` : '',
  ].filter(Boolean).join('   ')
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
const years = (w, fallback) => (w || fallback).toLowerCase()

export function fmtQuoteDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '')
  return m ? `${m[3]}-${m[2]}-${m[1]}` : ''
}

// The 11 rows of the components table: [component, specification, bold?]
export function quotationRows(q) {
  const panelType = q.panel_type ? `${q.panel_type} panel ` : ''
  return [
    ['Solar Inverter (1-Phase)',
      `${q.inverter_make} ${num(q.inverter_kw)} kw 1ph Ongrid inverter with ${years(q.inverter_warranty, '10 year')} warranty`],
    ['Solar PV Module Solar Panels',
      `${q.panel_company} ${q.panel_watt} watt * ${q.no_of_panels} ${panelType}Solar panel with ${years(q.panel_warranty, '30 year')} performance warranty`],
    ['Solar Panel Mounting Structure',
      'GI Structure front height 6 feet (1.5*3 inch Apollo GI pipe, 1.5*0.75 inch GI pipe for Walk way & ladder).'],
    ['DC Distribution Board', '1Input & 1output DCDB With Fuse & Surge Protection'],
    ['AC Distribution Board', 'ACDB With MCB & Surge Protection'],
    ['DC Cable', 'Polycab 4SQ.MM DC Cable etc.'],
    ['AC Cable', 'Polycab 4 sq mm AC Cable etc.'],
    ['Earthing and Lightning',
      '3-Earthing wire 4sqmm 20mtr, Earthing Rods*3, Earthing Chemical Bag. Lightning Arrester*1. LA cable 16 sq mm aluminum ISI mark'],
    ['Electric Accessories', 'Electrical Fitting Accessories'],
    ['1 ph Gen Meter', '1'],
    ['Total Unit Generation Approximate', `upto ${q.monthly_units} unit per Month Average`, true],
  ]
}

export function quotationFileName(q) {
  const name = (q.customer_name || 'Customer').replace(/[\\/:*?"<>|]+/g, ' ').trim()
  return `Quotation - ${name} - ${num(q.system_kw)} kW.pdf`
}

// Colours as [r, g, b] (0–1), shared by the PDF and the canvas preview.
const GREEN = [0.125, 0.725, 0.494]
const ROW_A = [0.937, 0.937, 0.937]
const ROW_B = [0.882, 0.882, 0.882]
const WHITE = [1, 1, 1]
const BLACK = [0.1, 0.1, 0.1]
const GREY = [0.3, 0.3, 0.3]

const PAGE_W = 595.28 // A4 in points
const PAGE_H = 841.89

// Lays the page out once as a list of drawing operations (PDF coordinates:
// points, origin bottom-left, text y = baseline). The PDF and the on-screen
// preview both replay the same list, so they always match. Text is measured
// with pdf-lib's Helvetica metrics, so lines wrap exactly as in the PDF.
function layoutQuotation(q, reg, bold) {
  const ops = []
  const W = PAGE_W
  const H = PAGE_H
  const fontName = (f) => (f === bold ? 'bold' : 'reg')
  const page = {
    drawRectangle: ({ x, y, width, height, color }) => ops.push({ op: 'rect', x, y, w: width, h: height, color }),
    drawLine: ({ start, end, thickness, color }) => ops.push({ op: 'line', x1: start.x, y1: start.y, x2: end.x, y2: end.y, thickness, color }),
    drawCircle: ({ x, y, size, color }) => ops.push({ op: 'circle', x, y, r: size, color }),
    drawText: (s, { x, y, font, size, color }) => ops.push({ op: 'text', s, x, y, font: fontName(font), size, color }),
  }

  // The standard PDF fonts can't draw every character (e.g. Devanagari or ₹):
  // drop what they can't, instead of failing the whole PDF.
  const supported = new Set(reg.getCharacterSet())
  const clean = (s) => Array.from(String(s ?? '')).filter((c) => supported.has(c.codePointAt(0))).join('')

  const text = (s, x, y, { font = reg, size = 10, color = BLACK } = {}) =>
    page.drawText(clean(s), { x, y, font, size, color })
  const widthOf = (s, font, size) => font.widthOfTextAtSize(clean(s), size)
  const centered = (s, cx, y, opts) => text(s, cx - widthOf(s, opts.font || reg, opts.size || 10) / 2, y, opts)

  function wrap(s, font, size, maxWidth) {
    const lines = []
    let line = ''
    for (const word of clean(s).split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word
      if (line && font.widthOfTextAtSize(next, size) > maxWidth) {
        lines.push(line)
        line = word
      } else {
        line = next
      }
    }
    if (line) lines.push(line)
    return lines.length ? lines : ['']
  }

  // Largest size (≤ max) at which `s` fits in `width`.
  const fitSize = (s, font, max, min, width) => {
    const w = widthOf(s, font, max)
    return w <= width ? max : Math.max(min, (max * width) / w)
  }

  // ── Header band ── (any company: long names shrink, long addresses wrap
  // onto a second line, so the band always keeps its size.)
  const bandH = 102
  const headW = W - 48
  page.drawRectangle({ x: 0, y: H - bandH, width: W, height: bandH, color: GREEN })
  const name = q.company_name || DEFAULT_HEADER.company_name
  centered(name, W / 2, H - 44, { font: bold, size: fitSize(name, bold, 28, 14, headW), color: WHITE })
  let addrSize = 10.5
  let addr = q.company_address ? wrap(q.company_address, bold, addrSize, headW) : []
  while (addr.length > 2 && addrSize > 7) {
    addrSize -= 0.5
    addr = wrap(q.company_address, bold, addrSize, headW)
  }
  addr = addr.slice(0, 2)
  const contact = headerContact(q)
  const lines = [...addr.map((l) => [l, addrSize]), ...(contact ? [[contact, fitSize(contact, bold, 10.5, 7, headW)]] : [])]
  let hy = lines.length > 2 ? H - 64 : H - 70
  for (const [l, size] of lines) {
    centered(l, W / 2, hy, { font: bold, size, color: WHITE })
    hy -= size + 3.5
  }

  const L = 36
  const R = W - 36
  let y = H - bandH - 24

  centered('Quotation', W / 2, y, { font: bold, size: 13 })
  y -= 16
  const dateText = `Date:   ${fmtQuoteDate(q.date)}`
  text(dateText, R - widthOf(dateText, bold, 10.5), y, { font: bold, size: 10.5 })
  y -= 14
  text('To', L, y, { font: bold, size: 10 })
  y -= 16
  text(q.customer_name, L + 27, y, { font: bold, size: 11, color: GREY })
  const contactLines = [
    ...(q.address ? wrap(q.address, bold, 10.5, 420).slice(0, 3) : []),
    ...(q.mobile ? [`Mobile: ${q.mobile}`] : []),
  ]
  for (const line of contactLines) {
    y -= 14
    text(line, L + 27, y, { font: bold, size: 10.5, color: GREY })
  }

  y -= 24
  centered(`SUB: Quotation for ${num(q.system_kw)}Kw Residential On-grid Solar System .`, W / 2, y, { font: bold, size: 10 })
  y -= 14

  // ── Components table ──
  const cols = [L, L + 45, L + 263, R] // Sr. No | Components | Specifications
  const pad = 4.5
  const size = 9.5
  const lineH = 11.5

  function cellBox(x0, x1, top, h, color) {
    page.drawRectangle({ x: x0, y: top - h, width: x1 - x0, height: h, color })
    // White gaps between cells, like the template.
    page.drawLine({ start: { x: x1, y: top }, end: { x: x1, y: top - h }, thickness: 1, color: WHITE })
    page.drawLine({ start: { x: x0, y: top - h }, end: { x: x1, y: top - h }, thickness: 1, color: WHITE })
  }

  const headH = 22
  ;['Sr. No', 'Components', 'Specifications'].forEach((h, i) => {
    cellBox(cols[i], cols[i + 1], y, headH, GREEN)
    centered(h, (cols[i] + cols[i + 1]) / 2, y - 15, { font: bold, size: 10, color: WHITE })
  })
  y -= headH

  quotationRows(q).forEach(([component, spec, isBold], i) => {
    const font = isBold ? bold : reg
    const compLines = wrap(component, font, size, cols[2] - cols[1] - 2 * pad)
    const specLines = wrap(spec, font, size, cols[3] - cols[2] - 2 * pad)
    const h = Math.max(compLines.length, specLines.length) * lineH + 2 * pad + 3
    const fill = i % 2 === 0 ? ROW_A : ROW_B
    for (let c = 0; c < 3; c++) cellBox(cols[c], cols[c + 1], y, h, fill)
    const base = y - pad - size + 0.5
    centered(String(i + 1), (cols[0] + cols[1]) / 2, base, { font: bold, size })
    compLines.forEach((line, k) => text(line, cols[1] + pad, base - k * lineH, { font, size }))
    specLines.forEach((line, k) => text(line, cols[2] + pad, base - k * lineH, { font, size }))
    y -= h
  })

  // ── Price rows ──
  const prices = [
    ['TOTAL PAY', 'Rs', q.total_pay, true],
    ['Subsidy will be deposited in your account', 'Rs.', q.subsidy, false],
    ['PRICE AFTER SUBSIDY', 'RS', Number(q.total_pay || 0) - Number(q.subsidy || 0), true],
  ]
  const priceH = 22
  for (const [label, rs, amount, isBold] of prices) {
    cellBox(cols[0], cols[2], y, priceH, GREEN)
    cellBox(cols[2], cols[3], y, priceH, GREEN)
    centered(label, (cols[0] + cols[2]) / 2, y - 15, { font: isBold ? bold : reg, size: 10, color: WHITE })
    text(rs, cols[2] + 22, y - 15, { font: bold, size: 10, color: WHITE })
    text(`${money(amount)}/-`, cols[2] + 52, y - 15, { font: bold, size: 10, color: WHITE })
    y -= priceH
  }

  // ── Validity box ──
  const offer = wrap(
    'Price offered for- Supply, Transportation, installation, and commissioning for Grid connected Solar roof Top System containing all essential components as per Bill of Material mentioned as above.',
    reg, 9.5, R - L - 20,
  )
  const boxH = 30 + offer.length * 12 + 6
  page.drawRectangle({ x: L, y: y - boxH, width: R - L, height: boxH, color: ROW_A })
  centered('Validity: 15 days from the date of offer for Supply, Installation, Commissioning & Testing',
    W / 2, y - 17, { font: bold, size: 9.5, color: GREEN })
  offer.forEach((line, k) => centered(line, W / 2, y - 36 - k * 12, { size: 9.5 }))
  y -= boxH + 18

  // ── Terms ──
  const bullet = (s, yy) => {
    page.drawCircle({ x: L + 15, y: yy + 3, size: 2, color: BLACK })
    text(s, L + 27, yy, { size: 9.5 })
  }
  text('Payment Terms / Payment Mode: Cheque / DD/ RTGS / Online Fund transferred', L, y, { font: bold, size: 9.5, color: GREEN })
  for (const line of [
    'Rupees 50000 order Booking.',
    'Rupees 80 % amount advance before Material Supply',
    'Rupees 15 % amount immediate after completion of installation Work',
    'Rupees 05 % amount Final after net meter installation',
  ]) {
    y -= 13
    bullet(line, y)
  }
  y -= 13
  text('Cancellation:', L, y, { font: bold, size: 9.5, color: GREEN })
  text(' cancellation after the date of purchase order:', L + widthOf('Cancellation:', bold, 9.5), y, { size: 9.5 })
  y -= 13
  bullet('7th days 90 % Payment refund, 8th to 15 days 50% payment refund,', y)
  y -= 13
  text('After 15th days 0 % payment refund', L + 27, y, { size: 9.5 })

  return ops
}

async function newDoc() {
  const lib = await import('pdf-lib')
  const pdf = await lib.PDFDocument.create()
  const reg = await pdf.embedFont(lib.StandardFonts.Helvetica)
  const bold = await pdf.embedFont(lib.StandardFonts.HelveticaBold)
  return { lib, pdf, reg, bold }
}

export async function buildQuotationPdf(q) {
  const { lib, pdf, reg, bold } = await newDoc()
  pdf.setTitle(`Quotation - ${q.customer_name}`)
  pdf.setAuthor(q.company_name || DEFAULT_HEADER.company_name)
  const page = pdf.addPage([PAGE_W, PAGE_H])
  const color = (c) => lib.rgb(c[0], c[1], c[2])
  const fonts = { reg, bold }
  for (const o of layoutQuotation(q, reg, bold)) {
    if (o.op === 'rect') page.drawRectangle({ x: o.x, y: o.y, width: o.w, height: o.h, color: color(o.color) })
    else if (o.op === 'line') page.drawLine({ start: { x: o.x1, y: o.y1 }, end: { x: o.x2, y: o.y2 }, thickness: o.thickness, color: color(o.color) })
    else if (o.op === 'circle') page.drawCircle({ x: o.x, y: o.y, size: o.r, color: color(o.color) })
    else page.drawText(o.s, { x: o.x, y: o.y, font: fonts[o.font], size: o.size, color: color(o.color) })
  }
  return pdf.save()
}

// Fonts used only to measure text for the preview; the document is never saved.
let previewFonts = null

// Draws the quotation onto a <canvas> (the live preview). Works on every
// screen, phones included, which can't show a PDF inside the page. No PDF is
// built, so a preview costs a few milliseconds and no PDF viewer reload.
export async function drawQuotationPreview(canvas, q, scale = 2) {
  if (!previewFonts) previewFonts = newDoc().catch((err) => { previewFonts = null; throw err })
  const { reg, bold } = await previewFonts
  const ops = layoutQuotation(q, reg, bold)
  canvas.width = Math.round(PAGE_W * scale)
  canvas.height = Math.round(PAGE_H * scale)
  const ctx = canvas.getContext('2d')
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, PAGE_W, PAGE_H)
  const css = (c) => `rgb(${c.map((v) => Math.round(v * 255)).join(',')})`
  // Arial / Liberation Sans have Helvetica's widths, so text lands where it does in the PDF.
  const family = 'Helvetica, Arial, "Liberation Sans", sans-serif'
  ctx.textBaseline = 'alphabetic'
  for (const o of ops) {
    if (o.op === 'rect') {
      ctx.fillStyle = css(o.color)
      ctx.fillRect(o.x, PAGE_H - o.y - o.h, o.w, o.h)
    } else if (o.op === 'line') {
      ctx.strokeStyle = css(o.color)
      ctx.lineWidth = o.thickness
      ctx.beginPath()
      ctx.moveTo(o.x1, PAGE_H - o.y1)
      ctx.lineTo(o.x2, PAGE_H - o.y2)
      ctx.stroke()
    } else if (o.op === 'circle') {
      ctx.fillStyle = css(o.color)
      ctx.beginPath()
      ctx.arc(o.x, PAGE_H - o.y, o.r, 0, Math.PI * 2)
      ctx.fill()
    } else {
      ctx.fillStyle = css(o.color)
      ctx.font = `${o.font === 'bold' ? 'bold ' : ''}${o.size}px ${family}`
      ctx.fillText(o.s, o.x, PAGE_H - o.y)
    }
  }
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
