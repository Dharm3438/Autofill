import { CheckCircle2, Clock, Circle, Layers } from 'lucide-react'

// Shared installation summary cards, used on the Installations page and Dashboard.
// `status` = the card's status-filter value ('' for Total Customers).
const CARDS = [
  { key: 'completed', status: 'completed', label: 'Completed', Icon: CheckCircle2,
    cls: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300' },
  { key: 'in_progress', status: 'in_progress', label: 'In Progress', Icon: Clock,
    cls: 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300' },
  { key: 'not_started', status: 'not_started', label: 'Not Started', Icon: Circle,
    cls: 'bg-gray-100 text-gray-500 dark:bg-white/5 dark:text-gray-400' },
  { key: 'total_customers', status: '', label: 'Total Customers', Icon: Layers,
    cls: 'bg-[#1a3a2a]/10 text-[#1a3a2a] dark:bg-emerald-500/15 dark:text-emerald-400' },
]

// With `onSelect` (the Installations page) the cards are buttons that set the
// status filter; `activeStatus` marks the chosen one. `filtered` adds a
// "matching filters" note so it's clear the counts follow the filters.
export default function InstallationStats({ summary, onSelect, activeStatus = '', filtered = false }) {
  const s = summary || {}
  return (
    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
      {CARDS.map(({ key, status, label, Icon, cls }) => {
        const active = onSelect && activeStatus === status
        const body = (
          <div className="flex items-center gap-3">
            <div className={`w-10 h-10 rounded-xl flex items-center justify-center flex-shrink-0 ${cls}`}>
              <Icon className="w-5 h-5" />
            </div>
            <div className="text-left">
              <p className="text-2xl font-bold text-gray-900 dark:text-gray-100 leading-none">
                {s[key] ?? 0}
              </p>
              <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                {label}{filtered && <span className="text-gray-400 dark:text-gray-500"> · matching filters</span>}
              </p>
            </div>
          </div>
        )
        const base = 'bg-white dark:bg-[#16201b] rounded-2xl border p-5 shadow-sm'
        if (!onSelect) {
          return (
            <div key={key} className={`${base} border-gray-200 dark:border-white/10`}>{body}</div>
          )
        }
        return (
          <button
            key={key}
            type="button"
            onClick={() => onSelect(active && status ? '' : status)}
            aria-pressed={active}
            title={status ? `Show only ${label}` : 'Show every status'}
            className={`${base} w-full transition-colors ${
              active
                ? 'border-[#1a3a2a] ring-2 ring-[#1a3a2a]/20 dark:border-emerald-500/60 dark:ring-emerald-500/20'
                : 'border-gray-200 dark:border-white/10 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/30'
            }`}
          >
            {body}
          </button>
        )
      })}
    </div>
  )
}
