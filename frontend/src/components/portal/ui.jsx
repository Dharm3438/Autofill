import { ChevronDown, ChevronRight } from 'lucide-react'

// Shared pieces of the Portal page's tabs (pages/PortalPage.jsx); classes in ./styles.js.

import { muted, card, linkBtn } from './styles'

export function Tile({ label, value, sub, tone }) {
  const tones = {
    main: 'bg-[#1a3a2a] text-white border-transparent dark:bg-emerald-700',
    amber: `${card} [&_b]:text-amber-700 dark:[&_b]:text-amber-300`,
    red: `${card} [&_b]:text-red-700 dark:[&_b]:text-red-300`,
    plain: `${card} [&_b]:text-[#1a3a2a] dark:[&_b]:text-emerald-300`,
  }
  const main = tone === 'main'
  return (
    <div className={`rounded-xl border p-4 ${tones[tone]}`}>
      <div className={`text-[13px] ${main ? 'text-white/85' : muted}`}>{label}</div>
      <b className="block text-[30px] leading-tight font-bold mt-1">{value}</b>
      {sub && <div className={`text-[12px] mt-0.5 ${main ? 'text-white/85' : muted}`}>{sub}</div>}
    </div>
  )
}

export function Fold({ title, count, hint, open, onToggle, tone, children }) {
  return (
    <section className={card}>
      <button onClick={onToggle} aria-expanded={open}
        className="w-full flex items-center gap-2 px-4 py-3 text-left">
        {open ? <ChevronDown className="w-4 h-4 flex-shrink-0" /> : <ChevronRight className="w-4 h-4 flex-shrink-0" />}
        <span className={`text-[15px] font-bold ${tone === 'red' ? 'text-red-700 dark:text-red-300' : 'text-gray-900 dark:text-gray-100'}`}>
          {title} · {count}
        </span>
        {hint && <span className={`text-[12.5px] ${muted} hidden sm:inline`}>{hint}</span>}
      </button>
      {open && <div className="px-4 pb-4 overflow-x-auto">{children}</div>}
    </section>
  )
}

// The customer's name (opens Manage) with city / dealer under it.
export function NameCell({ row: r, onOpen, sub }) {
  return (
    <div className="min-w-0">
      {r.customer_id ? (
        <button onClick={() => onOpen({ id: r.customer_id, CONSUMER_NAME: r.name })} className={linkBtn}>
          {r.name || r.portal_name}
        </button>
      ) : (
        <span className="font-semibold">{r.portal_name || r.name}</span>
      )}
      {r.on_hold && (
        <span className="ml-1.5 rounded-full bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300 text-[11px] font-semibold px-1.5 py-px">On hold</span>
      )}
      {sub !== undefined ? sub : <div className={`text-[12px] ${muted}`}>{[r.city, r.dealer].filter(Boolean).join(' · ')}</div>}
    </div>
  )
}
