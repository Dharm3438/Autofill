// Shared bits for the Today page (pages/TodayPage.jsx).

export const card = 'bg-white dark:bg-[#16201b] rounded-2xl border border-gray-200 dark:border-white/10 shadow-sm'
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
  document_upload: 'Documents uploaded',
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
