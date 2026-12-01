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

// Whether this browser can put a file of this kind in the share menu (phones;
// laptops with the WhatsApp app).
export function canShareFile(file) {
  try {
    return typeof navigator !== 'undefined' && !!navigator.canShare && navigator.canShare({ files: [file] })
  } catch {
    return false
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
