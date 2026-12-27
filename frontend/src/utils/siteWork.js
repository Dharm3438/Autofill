// Shared by the Site work list and its review panel.

export const PART_LABELS = {
  structure: 'Structure', grouting: 'Cement grouting', painting: 'Colour', panels: 'Panels', inverter: 'Inverter', wiring: 'Wiring',
}

// The job boxes on a row, in work order, with their short codes.
export const CHIP_PARTS = [
  ['structure', 'St'], ['grouting', 'Gr'], ['painting', 'Co'], ['wiring', 'Wi'], ['inverter', 'In'], ['panels', 'Pa'],
]

export const when = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '')
export const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '')
export const ddmm = (ymd) => (ymd ? ymd.split('-').reverse().join('-') : '')

// "Today 11:40" / "Yesterday 17:22" / "13 Dec".
export function ago(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  const now = new Date()
  const time = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const sameDay = (a, b) => a.toDateString() === b.toDateString()
  if (sameDay(d, now)) return `Today ${time}`
  const y = new Date(now)
  y.setDate(now.getDate() - 1)
  if (sameDay(d, y)) return `Yesterday ${time}`
  return day(iso)
}

// What a job's box means: back (photos sent), manage (step ticked without a
// send), out (link sent / opened), assigned (no link sent yet) or none.
export function chipState(j) {
  if (j.status === 'sent') return 'back'
  if (j.step) return 'manage'
  if (j.status === 'link_sent' || j.status === 'opened') return 'out'
  if (j.status === 'assigned') return 'assigned'
  return 'none'
}

export const CHIP_STYLE = {
  back: 'bg-emerald-600 text-white border-emerald-600',
  manage: 'bg-white text-emerald-700 border-emerald-600 dark:bg-transparent dark:text-emerald-300 dark:border-emerald-500',
  out: 'bg-amber-50 text-amber-800 border-amber-500 dark:bg-amber-500/10 dark:text-amber-200 dark:border-amber-400',
  assigned: 'bg-white text-gray-600 border-gray-400 border-dashed dark:bg-transparent dark:text-gray-300 dark:border-gray-500',
  none: 'bg-gray-100 text-gray-500 border-gray-100 dark:bg-white/5 dark:text-gray-400 dark:border-transparent',
}

export const CHIP_LEGEND = [
  ['back', 'Photos back'], ['manage', 'Ticked in Manage'], ['out', 'Link out'], ['assigned', 'Assigned, link not sent'], ['none', 'Not given'],
]

// One job's state in words, with a text colour (review panel, box tooltips).
export function jobStateText(j) {
  if (j.status === 'sent') return [`Photos back ${day(j.sent?.sent_at)}${sentText(j.part, j.sent) ? ` · ${sentText(j.part, j.sent)}` : ''}`, 'text-emerald-700 dark:text-emerald-400']
  // Ticked, but the job is still out on a link: only the photos are missing.
  const out = j.status === 'opened' ? ' · link opened, photos not in' : j.status === 'link_sent' ? ' · link sent, photos not in' : ''
  if (j.step) return [`Ticked in Manage ${ddmm(j.step.date)}${j.step.by ? ` by ${j.step.by}` : ''}${!j.step.all ? ' (part)' : ''}${out}`, 'text-emerald-700 dark:text-emerald-400']
  if (j.status === 'opened') return [`Link opened ${day(j.opened_at)}`, 'text-amber-700 dark:text-amber-400']
  if (j.status === 'link_sent') return [`Link sent ${day(j.link_sent_at)}, not opened`, 'text-amber-700 dark:text-amber-400']
  if (j.status === 'assigned') return ['Assigned, link not sent', 'text-gray-500 dark:text-gray-400']
  return ['Not given', 'text-gray-400']
}

export function chipTitle(j) {
  const [text] = jobStateText(j)
  const who = j.worker ? ` (${j.worker})` : ''
  const step = j.step && j.status === 'sent' ? ` · step done ${ddmm(j.step.date)}${j.step.by ? ` by ${j.step.by}` : ''}${!j.step.all ? ' (part)' : ''}` : ''
  return `${PART_LABELS[j.part]}${who}: ${text}${step}`
}

export function sentText(part, s) {
  if (!s) return ''
  if (part === 'panels') return `${s.read}/${s.serials} serials`
  if (part === 'inverter') return s.serial ? 'serial' : 'no serial'
  return s.photos ? `${s.photos} photo${s.photos === 1 ? '' : 's'}` : ''
}

// India's day as YYYY-MM-DD from the browser's own date parts (never
// toISOString, which is UTC).
export function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// The Team summary's periods → [from, to] (today inclusive).
export function periodRange(key, custom = {}) {
  const today = new Date()
  const t = ymd(today)
  if (key === 'week') {
    const start = new Date(today)
    start.setDate(today.getDate() - ((today.getDay() + 6) % 7))   // Monday
    return [ymd(start), t]
  }
  if (key === 'last_month') {
    const start = new Date(today.getFullYear(), today.getMonth() - 1, 1)
    const end = new Date(today.getFullYear(), today.getMonth(), 0)
    return [ymd(start), ymd(end)]
  }
  if (key === 'fy') {
    const y = today.getMonth() >= 3 ? today.getFullYear() : today.getFullYear() - 1
    return [`${y}-04-01`, t]
  }
  if (key === 'custom') return [custom.from || t, custom.to || t]
  return [`${t.slice(0, 8)}01`, t]   // this month
}

// "DCR done" for WhatsApp (Site work → Upload DCR, once it is uploaded); blank details are left out.
export function dcrDoneMessage(c) {
  const lines = [['Name', c.name], ['Consumer no', c.consumer_no], ['City', c.city], ['Dealer', c.dealer]]
    .filter(([, v]) => v).map(([label, v]) => `*${label}:* ${v}`)
  return ['*DCR DONE*', '', 'The DCR is done for this customer:', '', ...lines].join('\n')
}

// The page's controls and table cells, shared by its views.
export const control = 'h-9 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-lg text-[13px] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'
export const selectCls = (active) => `${control} pl-2.5 pr-7 ${active ? '!border-amber-400 bg-amber-50/60 dark:!border-amber-400/60 dark:bg-amber-500/10' : ''}`
export const th = 'px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 bg-gray-50/80 dark:bg-white/[.03] border-b border-gray-200 dark:border-white/10'
export const td = 'px-3 py-2.5 align-middle border-b border-gray-100 dark:border-white/5'
