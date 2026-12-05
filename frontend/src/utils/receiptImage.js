import { COMPANY } from './quotationPdf'
import { fmtDate } from './format'

// A payment receipt drawn in the browser as one JPG image, to send to the
// customer on WhatsApp (an image shows right in the chat). Nothing goes
// through the server, so it costs no Render bandwidth.
//
// One receipt is for one payment. Its summary counts the payments up to and
// including that one (by date, then the order they were entered), so
// resending an old receipt still shows what was received at that time.

const W = 1080          // image width in px (WhatsApp shows it sharp on phones)
const PAD = 60
const FONT = '-apple-system, "Segoe UI", Roboto, "Noto Sans", "Noto Sans Devanagari", Arial, sans-serif'
const C = {
  band: '#20b97e', brand: '#1a3a2a', pale: '#e8f6ef', ink: '#17231d',
  muted: '#5d6b63', line: '#d5ded8', stripe: '#f3f6f4', white: '#ffffff',
}

const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`

// Indian numbering in words: 150000 -> "One Lakh Fifty Thousand".
const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven',
  'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen']
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety']
const twoDigits = (n) => (n < 20 ? ONES[n] : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`)

export function amountInWords(amount) {
  let n = Math.round(Number(amount) || 0)
  if (n <= 0) return 'Zero'
  const parts = []
  for (const [div, name] of [[1e7, 'Crore'], [1e5, 'Lakh'], [1e3, 'Thousand'], [100, 'Hundred']]) {
    const q = Math.floor(n / div)
    if (q) {
      parts.push(`${q >= 100 ? amountInWords(q) : twoDigits(q)} ${name}`)
      n %= div
    }
  }
  if (n) parts.push(twoDigits(n))
  return parts.join(' ')
}

export function modeText(p, { long = false } = {}) {
  if (p.mode === 'cheque') return long ? `Cheque no. ${p.cheque_no}, ${p.cheque_bank}` : 'Cheque'
  if (p.mode === 'online') return long ? 'Online / UPI' : 'Online'
  if (p.mode === 'cash') return 'Cash'
  return '-'
}

// Everything the receipt shows for the payment with this receipt number.
// entries: the customer's saved received_payments; customer: receipt_customer
// from GET /installations/{id}; total: SYSTEM_COST (0 = not set).
export function receiptData(entries, receiptNo, customer, total) {
  const ordered = (entries || [])
    .map((e, i) => ({ ...e, i }))
    .sort((a, b) => (a.date || '9999').localeCompare(b.date || '9999') || a.i - b.i)
  const at = ordered.findIndex((e) => e.receipt_no === receiptNo)
  if (at === -1) return null
  const history = ordered.slice(0, at + 1)
  const received = history.reduce((s, e) => s + (e.amount || 0), 0)
  const c = customer || {}
  return {
    payment: ordered[at],
    history,
    received,
    total: total || 0,
    balance: total > 0 ? Math.max(total - received, 0) : null,
    name: c.CONSUMER_NAME || '',
    phone: c.CONSUMER_PHONE || '',
    consumerNo: c.CONSUMER_NO || '',
    address: c.CONSUMER_ADDRESS || '',
    kw: c.SOLAR_CAPACITY || null,
  }
}

const towards = (r) => (r.kw ? `${Number(r.kw)} kW rooftop solar system` : 'rooftop solar system')

// The WhatsApp message sent before the image (step 1).
export function receiptMessage(r) {
  const p = r.payment
  const how = p.mode === 'cheque' ? `by cheque (no. ${p.cheque_no})`
    : p.mode === 'online' ? 'online' : p.mode === 'cash' ? 'in cash' : ''
  return [
    `Namaste ${r.name},`,
    '',
    `This is ${COMPANY.name}. We have received *${rupees(p.amount)}* from you${p.date ? ` on ${fmtDate(p.date)}` : ''}${how ? ` ${how}` : ''} towards your ${towards(r)}.`,
    '',
    `Receipt no: ${p.receipt_no}`,
    `Total received so far: ${rupees(r.received)}`,
    ...(r.balance != null ? [`Balance: ${rupees(r.balance)}`] : []),
    ...(p.mode === 'cheque' ? ['(Cheque payments are subject to realisation.)'] : []),
    '',
    'The receipt follows in the next message. Thank you!',
  ].join('\n')
}

export function receiptFileName(r) {
  const name = (r.name || 'Customer').replace(/[\\/:*?"<>|]+/g, ' ').trim()
  return `Receipt ${r.payment.receipt_no.replace(/\//g, '-')} - ${name}.jpg`
}

function wrap(ctx, text, maxWidth) {
  const lines = []
  let line = ''
  for (const word of String(text || '').split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word
    if (line && ctx.measureText(next).width > maxWidth) {
      lines.push(line)
      line = word
    } else {
      line = next
    }
  }
  if (line) lines.push(line)
  return lines.length ? lines : ['']
}

// Draws the receipt on a canvas of the height it needs.
export function drawReceipt(canvas, r) {
  // Draw on a tall scratch canvas, then copy the used part.
  const scratch = document.createElement('canvas')
  scratch.width = W
  scratch.height = 2600
  const ctx = scratch.getContext('2d')
  const font = (weight, size, style = '') => { ctx.font = `${style} ${weight} ${size}px ${FONT}`.trim() }
  const text = (s, x, y, color = C.ink, align = 'left') => {
    ctx.fillStyle = color
    ctx.textAlign = align
    ctx.fillText(String(s ?? ''), x, y)
    ctx.textAlign = 'left'
  }
  const rule = (y, color = C.line, width = 2, x1 = PAD, x2 = W - PAD) => {
    ctx.fillStyle = color
    ctx.fillRect(x1, y, x2 - x1, width)
  }
  const p = r.payment
  const R = W - PAD
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = C.white
  ctx.fillRect(0, 0, W, scratch.height)

  // Header band, like the quotation's: name in capitals, address, phone | GSTIN,
  // and the dark line under the band.
  ctx.fillStyle = C.band
  ctx.fillRect(0, 0, W, 200)
  ctx.fillStyle = C.brand
  ctx.fillRect(0, 200, W, 9)
  font(700, 64)
  text(COMPANY.name.toUpperCase(), W / 2, 90, C.white, 'center')
  font(700, 26)
  text(COMPANY.address, W / 2, 138, C.white, 'center')
  font(700, 24)
  text(COMPANY.contact, W / 2, 176, C.white, 'center')

  // Title row
  let y = 290
  font(700, 44)
  text('PAYMENT RECEIPT', PAD, y, C.brand)
  // Right: "No. RA/26-27/0001" over "Date: 01-12-2026"
  font(700, 32)
  const noW = ctx.measureText(p.receipt_no).width
  text(p.receipt_no, R, y - 24, C.ink, 'right')
  font(400, 28)
  text('No. ', R - noW, y - 24, C.muted, 'right')
  font(700, 30)
  const dateText = fmtDate(p.date) || '-'
  const dateW = ctx.measureText(dateText).width
  text(dateText, R, y + 22, C.ink, 'right')
  font(400, 28)
  text('Date: ', R - dateW, y + 22, C.muted, 'right')
  rule(y + 52, C.brand, 3)
  y += 130

  // Who / what
  const LABEL_W = 270
  const valueW = R - PAD - LABEL_W
  const rows = [
    ['Received from', r.name],
    ['Mobile', r.phone],
    ['Consumer no.', r.consumerNo],
    ['Address', r.address],
    ['Towards', towards(r).replace(/^r/, 'R')],
    ['Paid by', modeText(p, { long: true })],
  ].filter(([, v]) => v)
  for (const [label, value] of rows) {
    font(700, 32)
    const lines = wrap(ctx, value, valueW).slice(0, 3)
    font(400, 28)
    text(label, PAD, y, C.muted)
    font(700, 32)
    lines.forEach((ln, k) => text(ln, PAD + LABEL_W, y + k * 42, C.ink))
    y += 42 * (lines.length - 1) + 60
  }

  // Amount box
  y += 6
  font(400, 30, 'italic')
  const words = wrap(ctx, `Rupees ${amountInWords(p.amount)} Only`, R - PAD - 60)
  const boxH = 156 + words.length * 40
  ctx.fillStyle = C.pale
  ctx.fillRect(PAD, y, R - PAD, boxH)
  ctx.strokeStyle = C.brand
  ctx.lineWidth = 3
  ctx.strokeRect(PAD + 1.5, y + 1.5, R - PAD - 3, boxH - 3)
  font(700, 24)
  text('AMOUNT RECEIVED', PAD + 30, y + 46, C.muted)
  font(700, 72)
  text(`${rupees(p.amount)}/-`, PAD + 30, y + 120, C.brand)
  font(400, 30, 'italic')
  words.forEach((ln, k) => text(ln, PAD + 30, y + 168 + k * 40, C.ink))
  y += boxH + 70

  // Payments so far
  font(700, 28)
  text('Payments so far', PAD, y, C.brand)
  y += 18
  rule(y, C.brand, 3)
  y += 4
  r.history.forEach((e, k) => {
    const isThis = e.receipt_no === p.receipt_no
    ctx.fillStyle = isThis ? C.pale : k % 2 ? C.white : C.stripe
    ctx.fillRect(PAD, y, R - PAD, 52)
    font(isThis ? 700 : 400, 28)
    text(fmtDate(e.date) || '-', PAD + 20, y + 36)
    text(modeText(e), PAD + 280, y + 36)
    text(rupees(e.amount), R - 20, y + 36, C.ink, 'right')
    y += 52
  })
  y += 60

  // Summary
  const sumRow = (label, value, bold = false) => {
    font(bold ? 700 : 400, bold ? 34 : 30)
    text(label, PAD, y)
    text(value, R, y, C.ink, 'right')
    y += bold ? 52 : 46
  }
  if (r.total > 0) sumRow('Total cost', rupees(r.total))
  sumRow('Received so far', rupees(r.received), r.total <= 0)
  if (r.balance != null) {
    rule(y - 32, C.line, 2)
    y += 8
    sumRow('Balance', rupees(r.balance), true)
  }

  // Footer
  y += 50
  font(700, 30)
  text(`For ${COMPANY.name}`, R, y, C.ink, 'right')
  y += 50
  font(400, 24, 'italic')
  const notes = ['Computer-generated receipt, no signature needed.']
  if (p.mode === 'cheque') notes.unshift('Cheque payments are subject to realisation.')
  notes.forEach((n) => { text(n, PAD, y, C.muted); y += 34 })
  y += 26
  ctx.fillStyle = C.band
  ctx.fillRect(0, y, W, 14)
  y += 14

  canvas.width = W
  canvas.height = y
  canvas.getContext('2d').drawImage(scratch, 0, 0, W, y, 0, 0, W, y)
  return canvas
}

export function receiptImageFile(r) {
  const canvas = drawReceipt(document.createElement('canvas'), r)
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) reject(new Error('Could not draw the receipt'))
      else resolve(new File([blob], receiptFileName(r), { type: 'image/jpeg' }))
    }, 'image/jpeg', 0.92)
  })
}

// ── Printed receipt: two copies on one A4 ──────────────────────────────────
// Half an A4 page (194 × 138 mm inside 8 mm margins, utils/print.js) is
// wider than tall, unlike the WhatsApp image, so the printed receipt has its
// own two-column layout: who/what on the left, amount and payments on the
// right. Light on ink (green text and outlines, no filled bands), since most
// office printers are black and white. 8 px per mm ≈ 200 dpi.
const PX_MM = 8
const PW = Math.round(194 * PX_MM)
const PH = Math.round(138 * PX_MM)
const HISTORY_MAX = 4 // payments listed; earlier ones are summed in one line

export const CUSTOMER_COPY = 'CUSTOMER COPY'
export const OFFICE_COPY = 'OFFICE COPY'

function fitLines(ctx, text, maxWidth, maxLines) {
  const lines = wrap(ctx, text, maxWidth)
  if (lines.length <= maxLines) return lines
  const kept = lines.slice(0, maxLines)
  let last = kept[maxLines - 1]
  while (last && ctx.measureText(`${last}…`).width > maxWidth) last = last.slice(0, -1)
  kept[maxLines - 1] = `${last}…`
  return kept
}

// Draws one copy (copy = CUSTOMER_COPY / OFFICE_COPY). duplicate: the
// receipt was printed before, so the copy says DUPLICATE.
export function drawPrintReceipt(canvas, r, { copy = CUSTOMER_COPY, duplicate = false } = {}) {
  canvas.width = PW
  canvas.height = PH
  const ctx = canvas.getContext('2d')
  const font = (weight, size, style = '') => { ctx.font = `${style} ${weight} ${size}px ${FONT}`.trim() }
  const text = (s, x, y, color = C.ink, align = 'left') => {
    ctx.fillStyle = color
    ctx.textAlign = align
    ctx.fillText(String(s ?? ''), x, y)
    ctx.textAlign = 'left'
  }
  const hline = (y, x1, x2, color = C.line, w = 2) => { ctx.fillStyle = color; ctx.fillRect(x1, y, x2 - x1, w) }
  const box = (x, y, w, h, color, lw = 2) => {
    ctx.strokeStyle = color
    ctx.lineWidth = lw
    ctx.strokeRect(x + lw / 2, y + lw / 2, w - lw, h - lw)
  }
  const p = r.payment
  const M = 40 // inner margin
  const R = PW - M
  ctx.textBaseline = 'alphabetic'
  ctx.fillStyle = C.white
  ctx.fillRect(0, 0, PW, PH)
  box(0, 0, PW, PH, C.brand, 3)

  // Header: company on the left, copy label on the right
  font(800, 50)
  text(COMPANY.name.toUpperCase(), M, 76, C.brand)
  font(400, 22)
  text(COMPANY.address, M, 112, C.muted)
  text(COMPANY.contact, M, 142, C.muted)
  font(700, 22)
  const labelW = ctx.measureText(copy).width + 36
  box(R - labelW, 36, labelW, 46, C.brand, 2)
  text(copy, R - labelW / 2, 67, C.brand, 'center')
  hline(166, M, R, C.brand, 3)

  // Title row: PAYMENT RECEIPT [DUPLICATE]        No. … / Date: …
  font(700, 36)
  text('PAYMENT RECEIPT', M, 226, C.brand)
  if (duplicate) {
    const tw = ctx.measureText('PAYMENT RECEIPT').width
    font(700, 20)
    const dw = ctx.measureText('DUPLICATE').width + 24
    box(M + tw + 20, 196, dw, 38, C.ink, 2)
    text('DUPLICATE', M + tw + 20 + dw / 2, 223, C.ink, 'center')
  }
  for (const [label, value, y] of [['No. ', p.receipt_no, 210], ['Date: ', fmtDate(p.date) || '-', 246]]) {
    font(700, 28)
    const vw = ctx.measureText(value).width
    text(value, R, y, C.ink, 'right')
    font(400, 24)
    text(label, R - vw, y, C.muted, 'right')
  }
  hline(268, M, R)

  // Left column: who / what
  const COL = 800 // left column ends, right column starts at COL + 40
  const LABEL_W = 200
  let y = 320
  const rows = [
    ['Received from', r.name, 2],
    ['Mobile', r.phone, 1],
    ['Consumer no.', r.consumerNo, 1],
    ['Address', r.address, 2],
    ['Towards', towards(r).replace(/^r/, 'R'), 1],
    ['Paid by', modeText(p, { long: true }), 2],
  ].filter(([, v]) => v)
  for (const [label, value, max] of rows) {
    font(700, 26)
    const lines = fitLines(ctx, value, COL - M - LABEL_W, max)
    font(400, 22)
    text(label, M, y, C.muted)
    font(700, 26)
    lines.forEach((ln, k) => text(ln, M + LABEL_W, y + k * 34, C.ink))
    y += 34 * (lines.length - 1) + 50
  }

  // Right column: amount box, payments so far, totals
  const X = COL + 40
  y = 296
  font(400, 22, 'italic')
  const words = fitLines(ctx, `Rupees ${amountInWords(p.amount)} Only`, R - X - 48, 2)
  const boxH = 132 + words.length * 30
  box(X, y, R - X, boxH, C.brand, 3)
  font(700, 18)
  text('AMOUNT RECEIVED', X + 24, y + 36, C.muted)
  font(800, 58)
  text(`${rupees(p.amount)}/-`, X + 24, y + 100, C.brand)
  font(400, 22, 'italic')
  words.forEach((ln, k) => text(ln, X + 24, y + 136 + k * 30, C.ink))
  y += boxH + 46

  font(700, 22)
  text('Payments so far', X, y, C.brand)
  y += 12
  hline(y, X, R, C.brand, 2)
  const earlier = r.history.slice(0, Math.max(r.history.length - HISTORY_MAX, 0))
  const shown = r.history.slice(earlier.length)
  const rowH = 36
  if (earlier.length) {
    font(400, 21, 'italic')
    text(`Earlier payments (${earlier.length})`, X + 12, y + 26, C.muted)
    text(rupees(earlier.reduce((s, e) => s + (e.amount || 0), 0)), R - 12, y + 26, C.muted, 'right')
    y += rowH
  }
  for (const e of shown) {
    const isThis = e.receipt_no === p.receipt_no
    if (isThis) { ctx.fillStyle = C.stripe; ctx.fillRect(X, y + 2, R - X, rowH - 2) }
    font(isThis ? 700 : 400, 21)
    text(fmtDate(e.date) || '-', X + 12, y + 26)
    text(modeText(e), X + 200, y + 26)
    text(rupees(e.amount), R - 12, y + 26, C.ink, 'right')
    y += rowH
  }
  hline(y + 2, X, R)
  y += 38
  const sumRow = (label, value, bold = false) => {
    font(bold ? 700 : 400, bold ? 25 : 22)
    text(label, X, y)
    text(value, R, y, C.ink, 'right')
    y += 34
  }
  if (r.total > 0) sumRow('Total cost', rupees(r.total))
  sumRow('Received so far', rupees(r.received), r.total <= 0)
  if (r.balance != null) sumRow('Balance', rupees(r.balance), true)

  // Footer: notes + customer's signature (office copy) on the left,
  // our signatory on the right.
  const sigY = PH - 66
  font(700, 23)
  text(`For ${COMPANY.name}`, R, PH - 170, C.ink, 'right')
  hline(sigY, R - 330, R, C.ink, 2)
  font(400, 20)
  text('Authorised signatory', R, sigY + 30, C.muted, 'right')
  if (copy === OFFICE_COPY) {
    hline(sigY, M, M + 330, C.ink, 2)
    text("Customer's signature", M, sigY + 30, C.muted)
  }
  if (p.mode === 'cheque') {
    font(400, 20, 'italic')
    text('Cheque payments are subject to realisation.', M, copy === OFFICE_COPY ? sigY - 62 : sigY + 30, C.muted)
  }
  return canvas
}

// Both copies, ready for printCanvases(..., { layout: 'halves' }).
export function printReceiptCanvases(r, { duplicate = false } = {}) {
  return [CUSTOMER_COPY, OFFICE_COPY].map((copy) =>
    drawPrintReceipt(document.createElement('canvas'), r, { copy, duplicate }))
}

export function receiptPrintTitle(r) {
  return receiptFileName(r).replace(/\.jpg$/, '')
}
