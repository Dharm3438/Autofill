// The site page's "Share on WhatsApp": every photo the site link has sent for
// this customer, plus one message with the customer's details (the same lines
// the Today page's WhatsApp gave the worker) and the serial numbers.
//
// A web page can hand files to WhatsApp only through the phone's share menu:
// the worker picks the group or chat there. WhatsApp keeps the text as the
// photos' caption on most phones but drops it on some (iPhone), so the
// message is also copied first: if it's missing, long-press → Paste.
//
// navigator.share() must run within a few seconds of the tap, so the photos
// are fetched beforehand (`loadSharePhotos`, straight from R2: free) and the
// tap only opens the menu.

const PART_LABEL = {
  structure: 'Structure', grouting: 'Cement grouting', painting: 'Colour',
  panels: 'Panel installation', inverter: 'Inverter', wiring: 'Wiring',
}
const PART_ORDER = ['structure', 'grouting', 'painting', 'panels', 'inverter', 'wiring']
// Photo slots in the order they are shared. Panels' per-serial label snaps
// (label_<n>) are left out: the serials are in the message, and one close-up
// per panel would flood the chat.
const SLOT_ORDER = {
  structure: ['photo_1', 'photo_2', 'extra_1', 'extra_2'],
  grouting: ['photo_1', 'extra_1', 'extra_2'],
  painting: ['photo_1', 'extra_1', 'extra_2'],
  panels: ['installation'],
  inverter: ['inverter', 'label'],
  wiring: ['gen_meter', 'acdb_dcdb', 'acdb', 'dcdb', 'earthing', 'other_1', 'other_2', 'other_3'],
}

const ddmmyyyy = (iso) => {
  if (!iso) return ''
  const d = new Date(iso)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()}`
}

// The parts of this link that have been sent, in page order.
export function sentParts(info) {
  return PART_ORDER.filter((p) => info?.parts?.[p]?.sent_at)
}

// [{part, slot, url, name}] for every sent photo, in share order.
export function sharePhotoList(info) {
  const safe = (info?.customer?.name || 'Customer').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'Customer'
  const out = []
  for (const part of sentParts(info)) {
    const photos = info.parts[part].photos || {}
    const slots = SLOT_ORDER[part].filter((s) => photos[s])
    slots.forEach((slot, i) => {
      const n = slots.length > 1 ? `_${i + 1}` : ''
      out.push({ part, slot, url: photos[slot], name: `${safe}_${PART_LABEL[part].replace(/ /g, '_')}${n}.jpg` })
    })
  }
  return out
}

export function shareMessage(info) {
  const c = info.customer || {}
  const place = [c.city, c.district].filter(Boolean).join(', ')
  const address = [c.address, place, c.pin].filter(Boolean).join(', ')
  const panels = [c.panel_company, c.panel_watt && `${c.panel_watt} W`].filter(Boolean).join(' ')
  const inverter = [c.inverter_make, c.inverter_capacity && `${c.inverter_capacity} kW`].filter(Boolean).join(' ')
  const lines = [`*${c.name || 'Customer'}*`]
  if (c.phone) lines.push(`Phone: ${c.phone}`)
  if (address) lines.push(`Address: ${address}`)
  if (c.panels || panels) lines.push(`Panels: ${[c.panels && `${c.panels} ×`, panels].filter(Boolean).join(' ')}`)
  if (inverter) lines.push(`Inverter: ${inverter}`)
  if (c.dealer) lines.push(`Dealer: ${c.dealer}`)

  const parts = sentParts(info)
  lines.push('', '*Work done*')
  for (const p of parts) {
    const s = info.parts[p]
    lines.push(`✓ ${PART_LABEL[p]} · ${ddmmyyyy(s.sent_at)}${s.worker ? ` · ${s.worker}` : ''}`)
  }

  const panelSerials = info.parts.panels?.sent_at ? (info.parts.panels.serials || []) : []
  if (panelSerials.length) {
    lines.push('', `*Panel serial numbers (${panelSerials.length})*`)
    panelSerials.forEach((s, i) => lines.push(`${i + 1}. ${s?.value || '(label photo sent, office to type)'}`))
  }
  const inv = info.parts.inverter?.sent_at ? info.parts.inverter.serial : null
  if (inv) lines.push('', `*Inverter serial:* ${inv.value || '(label photo sent, office to type)'}`)
  else if (info.parts.inverter?.sent_at) lines.push('', '*Inverter serial:* not sent yet')

  const count = sharePhotoList(info).length
  if (count) lines.push('', `Photos: ${count}`)
  return lines.join('\n')
}

// Fetch every photo as a File (in parallel). Photos that fail are skipped and
// counted in `failed`.
export async function loadSharePhotos(info) {
  const list = sharePhotoList(info)
  const res = await Promise.all(list.map(async (p) => {
    try {
      const r = await fetch(p.url)
      if (!r.ok) throw new Error(String(r.status))
      const blob = await r.blob()
      return new File([blob], p.name, { type: blob.type || 'image/jpeg' })
    } catch {
      return null
    }
  }))
  const files = res.filter(Boolean)
  return { files, failed: list.length - files.length }
}

export function canShareFiles(files) {
  try {
    return !!files.length && !!navigator.canShare && navigator.canShare({ files })
  } catch {
    return false
  }
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
