// Shared bits for the Today page (pages/TodayPage.jsx).

export const card = 'bg-white dark:bg-[#16201b] rounded-xl border border-gray-200 dark:border-white/10'
export const muted = 'text-gray-500 dark:text-gray-400'
export const select = 'px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25'
export const chip = 'text-[11px] font-medium px-2 py-0.5 rounded-full'
export const TONE = {
  bad: 'bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300',
  warn: 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300',
  ok: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300',
  plain: 'bg-gray-100 text-gray-600 dark:bg-white/5 dark:text-gray-300',
  acc: 'bg-emerald-50 text-[#1a3a2a] dark:bg-emerald-500/10 dark:text-emerald-300',
}
export const btnPrimary = 'px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 whitespace-nowrap'
export const btnPlain = 'px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:border-[#1a3a2a] dark:hover:border-emerald-500/50 disabled:opacity-50 whitespace-nowrap'

export const ACTION_LABEL = {
  structure: 'Structure done',
  cement_grouting: 'Grouting done',
  painting: 'Colour done',
  'group:wiring': 'Wiring done',
  inverter: 'Inverter done',
  panels: 'Panels done',
  dcr_ready: 'DCR ready',
  rts_upload: 'RTS uploaded',
  document_upload: 'Documents ready',
  net_meter: 'Net meter done',
  subsidy_received: 'Subsidy received',
}

export function dateLine(iso) {
  if (!iso) return ''
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })
}

export async function copyText(text, toast) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success('Copied. Paste it in the team\'s WhatsApp group.')
  } catch {
    toast.error('Select the text and copy it.')
  }
}

// Also used by Installations → Manage's Assign / Send (components/InstallationModal.jsx).

// One customer's details for a worker: name, phone, address, panels,
// inverter and dealer (no kW, map link or consumer no).
export function customerLines(p, n) {
  const place = [p.city, p.district].filter(Boolean).join(', ')
  const address = [p.address, place, p.pin].filter(Boolean).join(', ')
  const out = [`*${n}. ${p.name}*`]
  if (p.phone) out.push(`Phone: ${p.phone}`)
  if (address) out.push(`Address: ${address}`)
  if (p.panels) out.push(`Panels: ${p.panels}`)
  if (p.inverter) out.push(`Inverter: ${p.inverter}`)
  if (p.dealer) out.push(`Dealer: ${p.dealer}`)
  return out
}

// Today's site jobs that have a site link (backend routers/site.LINK_JOBS).
// Sending one of these lists makes the worker's link; Office papers and Net
// meter are sent without one. "wiring" is Wiring & inverter: one job, one
// assignment, both parts on the link (JOB_PARTS).
export const SITE_LINK_JOBS = new Set(['structure', 'grouting', 'painting', 'wiring', 'panels'])
export const JOB_NAME = { structure: 'Structure', grouting: 'Cement grouting', painting: 'Colour', wiring: 'Wiring & inverter', panels: 'Panels' }
// The site-link parts a job covers (routers/site.PART_JOB, the other way).
export const JOB_PARTS = { wiring: ['wiring', 'inverter'] }
const PART_NAME = { wiring: 'Wiring', inverter: 'Inverter' }
export const jobParts = (job) => JOB_PARTS[job] || [job]
// Every part of the job sent from the site (by anyone): nothing left for a link.
export const jobAllSent = (p, job) => jobParts(job).every((part) => p.site_sent?.[part])
// Send made no link: the page is older than a tick or a reassignment.
export const noLinkText = (job, worker) =>
  `No link sent: ${JOB_NAME[job]} is already ticked, or no longer assigned to ${worker}.`
export const shortDay = (iso) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '')
// A row's site-link status for its job's worker: photos sent / link sent
// (opened or not) / not sent yet. Null when the list has no site link.
export function linkStatus(p, job, who) {
  if (!SITE_LINK_JOBS.has(job) || !who) return null
  const parts = jobParts(job)
  const mine = parts.map((part) => p.site_sent?.[part]).filter((s) => s && s[1] === who)
  if (mine.length) {
    const last = mine.map((s) => s[0]).sort().pop()
    const all = mine.length === parts.length
    return { tone: 'ok', text: `${all ? 'Photos sent' : `${mine.length} of ${parts.length} sent`} ${shortDay(last)}` }
  }
  // A part someone else sent (the panels worker may send wiring / inverter).
  const others = parts.filter((part) => p.site_sent?.[part] && p.site_sent[part][1] !== who)
    .map((part) => `${PART_NAME[part] || part} sent by ${p.site_sent[part][1]}`)
  const pre = others.length ? `${others.join(', ')} · ` : ''
  const link = p.links?.[who]
  if (!link) return { tone: others.length ? 'ok' : 'plain', text: `${pre}Link not sent` }
  return { tone: 'acc', text: `${pre}Link sent ${shortDay(link.sent_at)} · ${link.opened_at ? 'opened' : 'not opened yet'}`, url: link.url }
}
