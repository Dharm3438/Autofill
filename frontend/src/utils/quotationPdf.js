// Draws the Rajlaxmi Agency quotation (one A4 page) in the browser with
// pdf-lib, from a quotation's fields. Nothing goes through the server, so a
// preview or a download costs no Render bandwidth. pdf-lib is loaded only
// when a PDF is first built (dynamic import), so it stays out of the main
// bundle every other page downloads.
//
// Only the values in `q` change per quotation; every other line of the
// template is the same for everyone and is written here.

export const COMPANY = {
  name: 'Rajlaxmi Agency',
  address: 'Ch.Shivaji Nagar, Hirapur Road, Beside Post Office Chalisgaon, 424101',
  contact: 'Phone no - 9021958595,9860151533 GSTIN27CKFPK3379F1ZZ',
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

export async function buildQuotationPdf(q) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib')
  const GREEN = rgb(0.125, 0.725, 0.494)
  const ROW_A = rgb(0.937, 0.937, 0.937)
  const ROW_B = rgb(0.882, 0.882, 0.882)
  const WHITE = rgb(1, 1, 1)
  const BLACK = rgb(0.1, 0.1, 0.1)
  const GREY = rgb(0.3, 0.3, 0.3)

  const pdf = await PDFDocument.create()
  pdf.setTitle(`Quotation - ${q.customer_name}`)
  pdf.setAuthor(COMPANY.name)
  const page = pdf.addPage([595.28, 841.89])
  const { width: W, height: H } = page.getSize()
  const reg = await pdf.embedFont(StandardFonts.Helvetica)
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold)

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

  // ── Header band ──
  const bandH = 102
  page.drawRectangle({ x: 0, y: H - bandH, width: W, height: bandH, color: GREEN })
  centered(COMPANY.name, W / 2, H - 46, { font: bold, size: 28, color: WHITE })
  centered(COMPANY.address, W / 2, H - 70, { font: bold, size: 10.5, color: WHITE })
  centered(COMPANY.contact, W / 2, H - 85, { font: bold, size: 10.5, color: WHITE })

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

  return pdf.save()
}

export async function quotationPdfFile(q) {
  const bytes = await buildQuotationPdf(q)
  return new File([bytes], quotationFileName(q), { type: 'application/pdf' })
}
