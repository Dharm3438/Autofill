// Shared classes of the Portal page's tabs (pages/PortalPage.jsx).

export const muted = 'text-gray-500 dark:text-gray-400'
export const card = 'bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl'
export const th = 'px-3 py-2 text-left text-[12px] font-semibold text-gray-600 dark:text-gray-300 bg-gray-50 dark:bg-white/5 border-b border-gray-200 dark:border-white/10'
export const td = 'px-3 py-2.5 text-[13px] text-gray-800 dark:text-gray-100 border-b border-gray-100 dark:border-white/5 align-middle'
export const linkBtn = 'font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline text-left'

export const plural = (n, word, many) => `${n} ${n === 1 ? word : (many || `${word}s`)}`
