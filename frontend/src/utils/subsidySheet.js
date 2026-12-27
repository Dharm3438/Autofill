import { COMPANY } from './quotationPdf'
import { fmtDate, fmtKw } from './format'

// The day-wise sheet of subsidies received (Portal → Subsidy → Share sheet),
// drawn in the browser: one tall JPG for WhatsApp, or an A4 PDF. Both come
// from the same drawing; drawn (not text) so ₹ and Marathi names always print.

const W = 1080
const PAD = 48
const A4_H = Math.round(W * 1.4142)
// A longer list makes an image WhatsApp shrinks until nobody can read it.
export const IMAGE_MAX_ROWS = 60
const FONT = '-apple-system, "Segoe UI", Roboto, "Noto Sans", "Noto Sans Devanagari", Arial, sans-serif'
const C = {
  brand: '#1a3a2a', ink: '#17231d', muted: '#5d6b63', line: '#d5ded8', pale: '#eef5f1',
  red: '#a32d2d', green: '#0f6e56', white: '#ffffff',
}
const R = W - PAD
const COL_SUBSIDY = 750      // right edge of the Subsidy column
const H = { header: 176, day: 58, cols: 46, row: 84, total: 62, grand: 76, gap: 26, foot: 40 }

export const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`
export const plainPlural = (n) => `${n} customer${n === 1 ? '' : 's'}`

const sum = (rows, key) => rows.reduce((s, r) => s + (r[key] || 0), 0)
export const sheetTotals = (rows) => ({ count: rows.length, amount: sum(rows, 'amount'), balance: sum(rows, 'balance') })

// What the totals leave out: "2 amounts not known, 1 cost not set".
function leftOut(rows) {
  const a = rows.filter((r) => !r.amount).length
  const c = rows.filter((r) => r.balance == null).length
  return [a && `${a} amount${a === 1 ? '' : 's'} not known`, c && `${c} cost${c === 1 ? '' : 's'} not set`].filter(Boolean).join(', ')
}

// [{date, rows}], in the order the rows come (newest day first).
export function groupByDay(rows) {
  const out = []
  for (const r of rows) {
    const last = out[out.length - 1]
    if (last && last.date === r.date) last.rows.push(r)
    else out.push({ date: r.date, rows: [r] })
  }
  return out
}

// The blocks of the sheet with their heights, cut into pages of at most
// `pageH` (Infinity = one page). A day carried over repeats its heading.
function paginate(rows, pageH) {
  const days = groupByDay(rows)
  const pages = []
  let page = []
  let y = H.header
  const next = () => { pages.push(page); page = []; y = PAD }
  const put = (block) => { page.push({ ...block, y }); y += H[block.kind] }
  const fits = (h) => y + h <= pageH - H.foot
  const heading = (day, more) => { put({ kind: 'day', day, more }); put({ kind: 'cols' }) }
  days.forEach((day) => {
    const first = H.day + H.cols + H.row + (day.rows.length === 1 ? H.total : 0)
    if (!fits(first)) next()
    heading(day, false)
    day.rows.forEach((row, i) => {
      // The last row keeps the day's total with it.
      if (!fits(H.row + (i === day.rows.length - 1 ? H.total : 0))) { next(); heading(day, true) }
      put({ kind: 'row', row })
    })
    put({ kind: 'total', rows: day.rows })
    y += H.gap
  })
  if (days.length > 1) {
    if (!fits(H.grand)) next()
    put({ kind: 'grand', rows })
  }
  pages.push(page)
  return { pages, height: Math.ceil(y + H.foot) }
}

function drawPage(blocks, { heading, sub, dealer, first, height, scale, pageNo, pageCount }) {
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(W * scale)
  canvas.height = Math.round(height * scale)
  const ctx = canvas.getContext('2d')
  ctx.scale(scale, scale)
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = C.white
  ctx.fillRect(0, 0, W, height)
  const font = (weight, size) => { ctx.font = `${weight} ${size}px ${FONT}` }
  const text = (s, x, y, color = C.ink, align = 'left', max = 0) => {
    let t = String(s ?? '')
    if (max && ctx.measureText(t).width > max) {
      while (t && ctx.measureText(`${t}…`).width > max) t = t.slice(0, -1)
      t = `${t.trimEnd()}…`
    }
    ctx.fillStyle = color
    ctx.textAlign = align
    ctx.fillText(t, x, y)
  }
  const box = (y, h, color) => { ctx.fillStyle = color; ctx.fillRect(PAD, y, R - PAD, h) }
  // "Day total" with, smaller beside it, what it leaves out.
  const label = (s, rows, y, color) => {
    text(s, PAD + 16, y, color)
    const x = PAD + 16 + ctx.measureText(s).width + 14
    const kept = ctx.font
    font(400, 19); text(leftOut(rows), x, y, color, 'left', COL_SUBSIDY - 150 - x)
    ctx.font = kept
  }
  const amounts = (rows, y, color) => {
    const t = sheetTotals(rows)
    text(rupees(t.amount), COL_SUBSIDY, y, color, 'right')
    text(rupees(t.balance), R - 16, y, color, 'right')
  }

  if (first) {
    font(700, 42); text(COMPANY.name, PAD, 82, C.brand)
    font(600, 28); text(heading, PAD, 124, C.ink, 'left', 600)
    font(500, 26); text(sub, R, 82, C.ink, 'right')
    if (dealer) { font(500, 26); text(`Dealer: ${dealer}`, R, 124, C.muted, 'right', 420) }
    ctx.fillStyle = C.brand
    ctx.fillRect(PAD, 146, R - PAD, 4)
  }
  for (const b of blocks) {
    if (b.kind === 'day') {
      box(b.y, H.day, C.brand)
      font(700, 28); text(`${fmtDate(b.day.date) || 'No date'}${b.more ? ' (continued)' : ''}`, PAD + 16, b.y + 39, C.white)
      font(500, 25); text(plainPlural(b.day.rows.length), R - 16, b.y + 38, C.white, 'right')
    } else if (b.kind === 'cols') {
      font(600, 22)
      text('Customer', PAD + 16, b.y + 32, C.muted)
      text('Subsidy', COL_SUBSIDY, b.y + 32, C.muted, 'right')
      text('Balance to us', R - 16, b.y + 32, C.muted, 'right')
      ctx.fillStyle = C.line
      ctx.fillRect(PAD, b.y + H.cols - 2, R - PAD, 2)
    } else if (b.kind === 'row') {
      const r = b.row
      font(600, 28); text(r.name, PAD + 16, b.y + 36, C.ink, 'left', 500)
      font(400, 22)
      text([r.date_awaited && 'Date awaited', r.city, fmtKw(r.kw), !dealer && r.dealer].filter(Boolean).join(' · '),
        PAD + 16, b.y + 66, C.muted, 'left', 540)
      font(600, 28)
      text(r.amount ? rupees(r.amount) : 'Not known', COL_SUBSIDY, b.y + 48, r.amount ? C.ink : C.muted, 'right')
      if (r.balance == null) text('Cost not set', R - 16, b.y + 48, C.muted, 'right')
      else text(r.balance > 0 ? rupees(r.balance) : 'Fully paid', R - 16, b.y + 48, r.balance > 0 ? C.red : C.green, 'right')
      ctx.fillStyle = C.line
      ctx.fillRect(PAD, b.y + H.row - 1, R - PAD, 1)
    } else if (b.kind === 'total') {
      box(b.y, H.total, C.pale)
      font(700, 27); label('Day total', b.rows, b.y + 41, C.brand); amounts(b.rows, b.y + 41, C.brand)
    } else if (b.kind === 'grand') {
      box(b.y, H.grand, C.brand)
      font(700, 29); label(`Total · ${plainPlural(b.rows.length)}`, b.rows, b.y + 48, C.white); amounts(b.rows, b.y + 48, C.white)
    }
  }
  if (pageCount > 1) { font(400, 20); text(`Page ${pageNo} of ${pageCount}`, R, height - 18, C.muted, 'right') }
  return canvas
}

// info: { heading, sub, dealer }
export function drawSheetImage(rows, info) {
  const { pages, height } = paginate(rows, Infinity)
  return drawPage(pages[0], { ...info, first: true, height, scale: 1, pageNo: 1, pageCount: 1 })
}

export function drawSheetPages(rows, info, scale = 2) {
  const { pages } = paginate(rows, A4_H)
  return pages.map((blocks, i) => drawPage(blocks, {
    ...info, first: i === 0, height: A4_H, scale, pageNo: i + 1, pageCount: pages.length,
  }))
}

const toBlob = (canvas, quality) => new Promise((resolve, reject) =>
  canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't draw the sheet"))), 'image/jpeg', quality))

const fileName = (info, ext) =>
  `${[info.heading, info.sub, info.dealer].filter(Boolean).join(' ').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim()}.${ext}`

export async function sheetImageFile(canvas, info) {
  return new File([await toBlob(canvas, 0.92)], fileName(info, 'jpg'), { type: 'image/jpeg' })
}

export async function sheetPdfFile(rows, info) {
  const { PDFDocument } = await import('pdf-lib')
  const pdf = await PDFDocument.create()
  pdf.setTitle(fileName(info, 'pdf').slice(0, -4))
  for (const canvas of drawSheetPages(rows, info)) {
    const img = await pdf.embedJpg(await (await toBlob(canvas, 0.88)).arrayBuffer())
    pdf.addPage([595.28, 841.89]).drawImage(img, { x: 0, y: 0, width: 595.28, height: 841.89 })
  }
  return new File([await pdf.save()], fileName(info, 'pdf'), { type: 'application/pdf' })
}
