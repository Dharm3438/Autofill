// Class names and wording shared by the Worker payments pieces.
export const btn = 'inline-flex items-center justify-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold disabled:opacity-50 disabled:cursor-not-allowed'
export const primary = `${btn} bg-[#1a3a2a] hover:bg-[#2d5a3d] text-white`
export const secondary = `${btn} border border-gray-200 dark:border-white/10 bg-white dark:bg-transparent text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/10`
export const input = 'w-full h-10 px-3 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#0e1512] text-sm text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30'
export const label = 'block text-[12.5px] font-semibold text-gray-700 dark:text-gray-300 mb-1'
export const muted = 'text-[12.5px] text-gray-500 dark:text-gray-400'
export const strong = 'text-gray-900 dark:text-gray-100'
export const due = 'text-amber-700 dark:text-amber-400'
export const good = 'text-emerald-700 dark:text-emerald-400'

export const MODES = [['cash', 'Cash'], ['online', 'Online'], ['cheque', 'Cheque']]
export const modeName = (m) => MODES.find(([k]) => k === m)?.[1] || m

export const errorText = (e, fallback) => e.response?.data?.detail || fallback
