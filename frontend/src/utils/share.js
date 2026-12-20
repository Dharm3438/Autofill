// Helpers for sending a file to a customer on WhatsApp (Quotations, payment
// receipts). Nothing free does it in one tap: a wa.me link opens the
// customer's chat by number (no saved contact needed) with a message but
// can't carry a file; the share menu carries the file but can't pick the chat
// and WhatsApp drops its text. So it's two steps: message first, then the file.

// 10-digit Indian mobile -> "91XXXXXXXXXX" for wa.me; anything else as digits.
export function waNumber(phone) {
  const d = (phone || '').replace(/\D/g, '')
  return d.length === 10 ? `91${d}` : d
}

// Opens the WhatsApp chat with that number (or WhatsApp's contact picker if
// there is none) with the message typed. Call it inside the click handler, or
// the browser blocks it as a pop-up.
export function openWhatsApp(phone, message) {
  window.open(`https://wa.me/${waNumber(phone)}?text=${encodeURIComponent(message)}`, '_blank', 'noopener')
}

// WhatsApp a message that needs a server call first (e.g. a link made on
// Send): the tab is opened on the tap itself, so the browser doesn't block it,
// and pointed at WhatsApp once the message is ready. If making it fails, the
// tab is closed and the error is thrown.
export async function openWhatsAppWhenReady(phone, makeMessage) {
  const win = window.open('', '_blank')
  try {
    const message = await makeMessage()
    const url = `https://wa.me/${waNumber(phone)}?text=${encodeURIComponent(message)}`
    if (win && !win.closed) {
      win.opener = null
      win.location.href = url
    } else {
      window.open(url, '_blank', 'noopener')
    }
  } catch (err) {
    if (win && !win.closed) win.close()
    throw err
  }
}

// Whether this browser can put a file of this kind in the share menu (phones;
// laptops with the WhatsApp app).
export function canShareFile(file) {
  try {
    return typeof navigator !== 'undefined' && !!navigator.canShare && navigator.canShare({ files: [file] })
  } catch {
    return false
  }
}

// The browser's share sheet can hold only one request at a time, and on Windows
// it is the system Share window: asking again while it is open (a second tap,
// or a share left open behind the browser) can leave it frozen. So there is
// one share at a time, and computers (no touch screen) download the file
// instead of opening that window. Returns 'shared' | 'downloaded' | 'busy'.
let sharing = false
export function isTouchDevice() {
  return typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(pointer: coarse)').matches
}
export async function shareOrDownload(file) {
  if (sharing) return 'busy'
  if (!isTouchDevice() || !canShareFile(file)) {
    downloadFile(file)
    return 'downloaded'
  }
  sharing = true
  try {
    await navigator.share({ files: [file] })
    return 'shared'
  } finally {
    sharing = false
  }
}

export function downloadFile(file) {
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = file.name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
