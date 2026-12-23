// Guarantee Certificate for customers with a loan from any bank other than
// Bajaj Finance (nationalised banks ask for it), on our letterhead with our
// signed stamp. Drawn in the browser like the Bajaj work completion letter
// (utils/bankLetterPdf.js, which it shares the letterhead, stamp and PDF /
// preview / print plumbing with), from the same GET /api/bank-letter/{id}
// values: customer details + panel serial numbers, and the
// panel warranty years the DCR states.

import {
  BAND, DARK, LETTERHEAD, LINE, MUTED, STAMP_PT, WHITE,
  buildLetterPdf, drawFooter, drawLetterhead, drawLetterPreview, fmtDay, num, printLetter,
} from './bankLetterPdf'
import { A4, serialGrid, textTools } from './pdfOps'

// Who answers warranty claims, and who signs. Same as the certificate the
// office has used.
export const WARRANTY_CONTACT = {
  name: 'Indresh Poladiya',
  mobile: '9975701977',
  centre: 'Ganesh Cross Road, Beside Naik Photo Studio, Chalisgaon',
  email: 'rajlaxmiagency51@gmail.com',
}
export const SIGNATORY = { name: 'Rajesh Khona', designation: 'Proprietor' }
const DISCOM = 'Maharashtra State Electricity Distribution Co. Ltd. (M.S.E.D.C.L.)'

const thousands = (v) => Number(v || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })
const years = (n) => (n ? `${n} ${Number(n) === 1 ? 'year' : 'years'}` : '')

export const GUARANTEE_REQUIRED = [
  ['CONSUMER_NAME', 'Customer name'],
  ['CONSUMER_ADDRESS', 'Address'],
  ['CONSUMER_NO', 'Consumer no.'],
  ['INSTALLATION_DATE', 'Commissioning date (Inverter / Panels step)'],
  ['PANEL_COMPANY', 'Panel make'],
  ['PANEL_WATT', 'Panel watt'],
  ['NO_OF_PANEL', 'Number of panels'],
  ['INVERTER_MAKE', 'Inverter make'],
  ['INVERTER_CAPACITY', 'Inverter capacity'],
  ['INVERTER_SR_NO', 'Inverter serial no.'],
  ['INVERTER_GUARANTEE', 'Inverter warranty (set on the inverter make in Dropdown Lists)'],
]

export function missingForGuarantee(d) {
  const out = GUARANTEE_REQUIRED.filter(([k]) => d[k] === null || d[k] === undefined || d[k] === '').map(([, l]) => l)
  if (!d.serials?.length) out.push('Panel serial numbers')
  return out
}

export function guaranteeFileName(d) {
  const name = (d.CONSUMER_NAME || 'Customer').replace(/[\\/:*?"<>|]+/g, ' ').trim()
  return `Guarantee Certificate - ${name}.pdf`
}

function beneficiaryAddress(d) {
  return [
    d.CONSUMER_ADDRESS,
    d.INSTALLATION_CITY ? `Tal. ${d.INSTALLATION_CITY}` : '',
    d.INSTALLATION_DISTRICT ? `Dist. ${d.INSTALLATION_DISTRICT}` : '',
    d.PIN_CODE ? `Maharashtra - ${d.PIN_CODE}` : 'Maharashtra',
  ].map((p) => String(p || '').trim().replace(/[,.\s]+$/, '')).filter(Boolean).join(', ')
}

function panelWarranty(d) {
  const product = d.dcr?.product_warranty_years
  const performance = d.dcr?.performance_warranty_years || d.PANEL_GUARANTEE
  return [
    product ? `${years(product)} product` : '',
    performance ? `${years(performance)} performance` : '',
  ].filter(Boolean).join(', ')
}

function layoutGuarantee(d, opts, reg, bold) {
  const ops = []
  const W = A4.w
  const H = A4.h
  const t = textTools(ops, reg, bold)
  const rect = (x, y, w, h, color, extra = {}) => ops.push({ op: 'rect', x, y, w, h, color, ...extra })
  const line = (x1, y1, x2, y2, thickness = 0.75, color = LINE) => ops.push({ op: 'line', x1, y1, x2, y2, thickness, color })

  const bandH = drawLetterhead(ops, t)
  const L = 44
  const R = W - 44
  let y = H - bandH - 34

  // ── Title ──
  const title = 'GUARANTEE CERTIFICATE'
  t.centered(title, W / 2, y, { font: 'bold', size: 14, color: DARK })
  const tw = t.widthOf(title, 'bold', 14)
  line(W / 2 - tw / 2, y - 5, W / 2 + tw / 2, y - 5, 1.2, DARK)
  y -= 24

  // ── Table: Sr | Particulars | Details ──
  const cols = [L, L + 24, L + 180, R]
  const size = 9.5
  const lh = 12
  const pad = 6
  const detailW = cols[3] - cols[2] - 2 * pad

  // A details cell is a list of blocks:
  //   {text, font}            wrapped text (bold unless font: 'reg')
  //   {label, value}          "Label: value" on one line (label grey, value bold)
  //   {label, serials}        the label, then the panel serial numbers numbered,
  //                           in as many columns as their width allows (serialGrid)
  const serialH = 11.5
  // 7 rows = MAX_SERIALS (20) in 3 columns, the most the page has room for.
  const gridOf = (serials) => serialGrid(t, serials, {
    room: (c) => detailW / c - 15 - 4, sizeFor: () => 8.5, maxRows: 7,
  })
  function blockRuns(b) {
    if (b.label) return [{ s: `${b.label}:`, font: 'reg', muted: true }, { s: b.value || '-', font: 'bold' }]
    return [{ s: b.text || '-', font: b.font || 'bold' }]
  }
  function wrapBlock(b) {
    // wrapRuns keeps each word's font; remember which words are the label.
    const runs = blockRuns(b)
    const labelWords = runs[0].muted ? runs[0].s.split(/\s+/).filter(Boolean).length : 0
    const lines = t.wrapRuns(runs, size, detailW)
    let n = 0
    for (const ln of lines) for (const w of ln) w.muted = n++ < labelWords
    return lines
  }
  function blockHeight(b) {
    if (b.serials) return lh + gridOf(b.serials).rows * serialH
    return wrapBlock(b).length * lh
  }
  function drawBlock(b, x, top) {
    let yy = top
    if (b.serials) {
      t.text(`${b.label}:`, x, yy, { size, color: MUTED })
      yy -= lh
      const { cols: serialCols, rows: rowsN, size: serialSize } = gridOf(b.serials)
      const colW = detailW / serialCols
      b.serials.forEach((s, i) => {
        const cx = x + Math.floor(i / rowsN) * colW
        const cy = yy - (i % rowsN) * serialH
        t.right(`${i + 1}.`, cx + 12, cy, { size: serialSize, color: MUTED })
        t.text(s, cx + 15, cy, { font: 'bold', size: serialSize })
      })
      if (!b.serials.length) t.text('-', x, yy, { size, color: MUTED })
      return yy - rowsN * serialH + serialH - lh
    }
    const space = t.widthOf(' ', 'reg', size)
    for (const ln of wrapBlock(b)) {
      let cx = x
      for (const w of ln) {
        t.text(w.s, cx, yy, { font: w.font, size, color: w.muted ? MUTED : undefined })
        cx += t.widthOf(w.s, w.font, size) + space
      }
      yy -= lh
    }
    return yy
  }
  const GAP = 2
  const blocksHeight = (blocks) => blocks.reduce((h, b, i) => h + blockHeight(b) + (i ? GAP : 0), 0)

  const kw = num(d.INVERTER_CAPACITY)
  const rows = [
    [['Name & Address of the', 'Empanelled Agency'], [
      { text: LETTERHEAD.shortName },
      { text: LETTERHEAD.address, font: 'reg' },
    ]],
    [['Name & Address of DISCOM'], [
      { text: DISCOM },
      ...(d.DISCOM_REGISTERED_OFFICE ? [{ text: d.DISCOM_REGISTERED_OFFICE, font: 'reg' }] : []),
    ]],
    [['Name & Address of Beneficiary'], [
      { text: (d.CONSUMER_NAME || '').toUpperCase() || '-' },
      { text: beneficiaryAddress(d), font: 'reg' },
      { label: 'Consumer No.', value: d.CONSUMER_NO || '-' },
    ]],
    [['Date of Commissioning', 'of the system'], [
      { text: fmtDay(d.INSTALLATION_DATE) || '-' },
    ]],
    [['Details of PV modules supplied', 'in the system'], [
      { label: 'Make (EOI applicant)', value: d.PANEL_COMPANY || d.dcr?.module_maker || '-' },
      { label: 'Wattage',
        value: d.PANEL_WATT
          ? `${d.PANEL_WATT} Wp × ${d.NO_OF_PANEL || '-'} nos.${d.TOTAL_PANEL_CAPACITY ? ` (${thousands(d.TOTAL_PANEL_CAPACITY)} Wp)` : ''}${d.dcr?.cell_technology ? `, ${d.dcr.cell_technology}` : ''}, DCR`
          : '-' },
      { label: 'Warranty', value: panelWarranty(d) || '-' },
      { label: `Module serial nos. (${(d.serials || []).length})`, serials: d.serials || [] },
    ]],
    [['Details of PCU / Electronics &', 'other BOS items'], [
      { label: 'Make (EOI applicant)', value: d.INVERTER_MAKE || '-' },
      { label: 'Model', value: kw ? `${kw} kW On-grid Solar Inverter` : '-' },
      { label: 'Serial No.', value: d.INVERTER_SR_NO || '-' },
      { label: 'Warranty', value: d.INVERTER_GUARANTEE ? years(d.INVERTER_GUARANTEE) : '-' },
    ]],
    [['Person to be contacted for', 'claiming warranty'], [
      { text: WARRANTY_CONTACT.name },
      { label: 'Mobile', value: WARRANTY_CONTACT.mobile },
    ]],
    [['Local Service Centre'], [
      { text: WARRANTY_CONTACT.centre },
      { label: 'Mobile / Email', value: `${WARRANTY_CONTACT.mobile}  |  ${WARRANTY_CONTACT.email}` },
    ]],
  ]

  // Header row
  const headH = 20
  rect(L, y - headH, R - L, headH, DARK)
  t.centered('Sr.', (cols[0] + cols[1]) / 2, y - 13.5, { font: 'bold', size: 9.5, color: WHITE })
  t.text('Particulars', cols[1] + pad, y - 13.5, { font: 'bold', size: 9.5, color: WHITE })
  t.text('Details', cols[2] + pad, y - 13.5, { font: 'bold', size: 9.5, color: WHITE })
  const tableTop = y
  y -= headH

  rows.forEach(([left, blocks], i) => {
    const h = Math.max(left.length * lh, blocksHeight(blocks)) + 2 * pad - 3
    rect(L, y - h, R - L, h, i % 2 ? WHITE : BAND)
    const base = y - pad - 8
    t.centered(String(i + 1), (cols[0] + cols[1]) / 2, base, { font: 'bold', size })
    left.forEach((s, k) => t.text(s, cols[1] + pad, base - k * lh, { size, color: [0.25, 0.25, 0.25] }))
    let yy = base
    blocks.forEach((b, k) => {
      if (k) yy -= GAP
      yy = drawBlock(b, cols[2] + pad, yy)
    })
    y -= h
    line(L, y, R, y)
  })
  rect(L, y, R - L, tableTop - y, null, { stroke: LINE })
  line(cols[1], tableTop - headH, cols[1], y)
  line(cols[2], tableTop - headH, cols[2], y)
  y -= 22

  // ── Undertaking ──
  y = t.paragraph([
    { s: 'The grid-connected solar system is warranted for its performance for a period of' },
    { s: 'five years', font: 'bold' },
    { s: 'and the empanelled Agency / Supplier (undersigned) undertakes to replace components which do not perform as per specifications, due to manufacturing defect, at no cost to the beneficiary as per EOI conditions.' },
  ], L, y, { size: 10, maxWidth: R - L, leading: 1.45 })
  y -= 8

  // ── Signatory (left) and signed stamp (right), side by side ──
  const top = y
  const facts = [
    ['Name', SIGNATORY.name],
    ['Designation', SIGNATORY.designation],
    ['Date', fmtDay(opts.letterDate)],
    ['Agency Name', LETTERHEAD.shortName],
  ]
  facts.forEach(([k, v], i) => {
    const fy = top - 12 - i * 17
    t.text(k, L, fy, { size: 10, color: MUTED })
    t.text(':', L + 76, fy, { size: 10, color: MUTED })
    t.text(v, L + 86, fy, { font: 'bold', size: 10 })
  })
  const signX = R - 170
  t.text('For,', signX, top, { size: 10.5 })
  t.text(LETTERHEAD.shortName, signX, top - 15, { font: 'bold', size: 11 })
  ops.push({ op: 'image', key: 'stamp', x: signX + 8, y: top - 23 - STAMP_PT, w: STAMP_PT, h: STAMP_PT })
  const sigY = top - 23 - STAMP_PT - 6
  line(signX, sigY, R, sigY, 0.6, MUTED)
  t.text('Authorised Signatory', signX, sigY - 12, { size: 8.5, color: MUTED })

  drawFooter(ops)
  return ops
}

export const buildGuaranteePdf = (d, opts) =>
  buildLetterPdf(layoutGuarantee, d, opts, `Guarantee Certificate - ${d.CONSUMER_NAME || ''}`)

export const drawGuaranteePreview = (canvas, d, opts, scale = 2) =>
  drawLetterPreview(layoutGuarantee, canvas, d, opts, scale)

export const printGuarantee = (d, opts) =>
  printLetter(layoutGuarantee, d, opts, guaranteeFileName(d).replace(/\.pdf$/, ''))
