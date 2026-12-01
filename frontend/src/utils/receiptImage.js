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

  // Header band
  ctx.fillStyle = C.band
  ctx.fillRect(0, 0, W, 200)
  font(700, 66)
  text(COMPANY.name, W / 2, 92, C.white, 'center')
  font(600, 25)
  text(COMPANY.address, W / 2, 140, C.white, 'center')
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
