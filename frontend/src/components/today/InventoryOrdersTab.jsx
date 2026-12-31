import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, ClipboardList, LayoutGrid, RefreshCw, Search, X, Zap } from 'lucide-react'
import CommercialBadge from '../CommercialBadge'
import SimilarBadge from '../SimilarBadge'
import toast from 'react-hot-toast'
import { getInventoryOrders } from '../../api/inventory'
import { filterBySearch, onlySimilar } from '../../utils/search'
import { card, muted, chip, TONE } from './shared'

// Today page → Inventory & Orders tab (admin: inventory:manage).
// GET /api/inventory/orders. No stock is kept: Required = panels / inverters
// for customers whose structure is done and whose panels / inverter aren't
// installed yet; payments play no part in who is listed. Marking the step done
// (Today or Installations) takes the customer, and their units, off this list.
// Payments users (data.show_money) also see each customer's money: received of
// the total, and what is still owed of their own share (total − subsidy) — the
// part to collect before the panels go up — else the balance left.

const control = 'h-9 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-lg text-[13px] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'
const activeTint = '!border-amber-400 bg-amber-50/60 dark:!border-amber-400/60 dark:bg-amber-500/10'
const th = `px-4 py-2 text-left text-[11px] font-semibold uppercase tracking-wide ${muted} whitespace-nowrap`
const td = 'px-4 py-2.5 text-[13px] text-gray-800 dark:text-gray-200 align-top'

const keyOf = (l) => `${l.category}|${l.company}|${l.spec}`
const unit = (category, n) => (category === 'panel' ? (n === 1 ? 'panel' : 'panels') : (n === 1 ? 'inverter' : 'inverters'))
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

// Waiting since the structure went up: amber after a week, red after two.
const WAITS = [['', 'All'], ['7', '7+ days'], ['14', '14+ days']]
const waitTone = (d) => (d > 14 ? TONE.bad : d > 7 ? TONE.warn : TONE.plain)

const GROUPS = [
  { category: 'panel', title: 'Panels', icon: LayoutGrid },
  { category: 'inverter', title: 'Inverters', icon: Zap },
]

function dmy(iso) {
  if (!iso) return '—'
  const [y, m, d] = iso.split('-')
  return `${d}-${m}-${y}`
}

const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`

// One customer's money (only sent to payments users).
function Pay({ p }) {
  if (!p) return null
  if (p.total == null) {
    return (
      <span className="inline-flex flex-col items-start gap-0.5">
        <span className={`${chip} ${TONE.warn}`}>Cost not set</span>
        {p.received !== 0 && <span className={`text-[11.5px] tabular-nums ${muted}`}>{rupees(p.received)} received</span>}
      </span>
    )
  }
  const tone = p.own_due > 0 ? TONE.bad : p.balance > 0 ? TONE.ok : TONE.acc
  const text = p.own_due > 0 ? `${rupees(p.own_due)} own share due`
    : p.balance > 0 ? 'Own share paid' : 'Fully paid'
  return (
    <span className="inline-flex flex-col items-start gap-0.5">
      <span className="tabular-nums whitespace-nowrap">
        <b className="font-semibold">{rupees(p.received)}</b><span className={muted}> of {rupees(p.total)}</span>
      </span>
      <span className={`${chip} ${tone} whitespace-nowrap tabular-nums`}>{text}</span>
      {p.balance > 0 && (
        <span className={`text-[11.5px] tabular-nums whitespace-nowrap ${muted}`}
          title={`Subsidy counted: ${rupees(p.subsidy)}`}>{rupees(p.balance)} balance</span>
      )}
    </span>
  )
}

function Kpi({ label, value, sub, warn }) {
  return (
    <div className="bg-white dark:bg-[#16201b] px-4 py-3.5 min-w-0">
      <p className={`text-[11px] font-medium uppercase tracking-wide ${muted}`}>{label}</p>
      <p className="mt-1 text-[20px] leading-tight font-bold tracking-tight tabular-nums truncate text-gray-900 dark:text-gray-100">{value}</p>
      {sub && <p className={`text-[11.5px] mt-0.5 truncate ${warn ? 'text-amber-700 dark:text-amber-300 font-medium' : muted}`}>{sub}</p>}
    </div>
  )
}

// One make + size in Required now: how many, a bar against the group's total,
// and a tap to list who needs it.
function LineRow({ l, total, on, onClick }) {
  const [make, size] = l.label.split(' · ')
  return (
    <button onClick={onClick} aria-pressed={on}
      className={`w-full text-left px-2 sm:px-3 py-2 sm:py-2.5 rounded-lg transition-colors ${on
        ? 'bg-emerald-50 ring-1 ring-[#1a3a2a]/30 dark:bg-emerald-500/10 dark:ring-emerald-400/40'
        : 'hover:bg-gray-50 dark:hover:bg-white/5'}`}>
      <span className="flex items-baseline gap-2">
        <span className="flex-1 min-w-0 truncate text-[13px] font-semibold text-gray-900 dark:text-gray-100">
          {make}{size && <span className={`font-normal ${muted}`}> · {size}</span>}
        </span>
        <span className="text-[17px] font-bold tabular-nums text-gray-900 dark:text-gray-100">{l.need}</span>
      </span>
      <span className="block mt-1.5 h-1 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden">
        <span className="block h-full rounded-full bg-emerald-500" style={{ width: `${Math.max(4, (l.need / (total || 1)) * 100)}%` }} />
      </span>
      <span className={`block mt-1 text-[11.5px] ${muted}`}>
        {plural(l.customers, 'customer')}
      </span>
    </button>
  )
}

// What one customer still needs of one kind.
function Part({ c, category, line }) {
  const x = c[category]
  if (x) {
    const hit = line && line.category === category && line.label === x.label
    return (
      <span className={hit ? 'font-semibold text-[#1a3a2a] dark:text-emerald-300' : 'font-medium'}>
        {category === 'panel' ? `${x.qty} × ` : ''}{x.label}
      </span>
    )
  }
  if (c.missing.includes(category)) return <span className={`${chip} ${TONE.warn}`}>Make not set</span>
  return <span className={`inline-flex items-center gap-1 ${muted}`}><Check className="w-3.5 h-3.5" /> Installed</span>
}

function WaitPill({ days }) {
  if (days == null) return null
  return <span className={`${chip} ${waitTone(days)} whitespace-nowrap tabular-nums`}>{plural(days, 'day')}</span>
}

function orderText(data, lines) {
  const out = [`Required now (${dmy(data.today)})`]
  for (const g of GROUPS) {
    const list = lines.filter((l) => l.category === g.category)
    if (!list.length) continue
    out.push('', `${g.title}: ${data.totals[g.category]}`)
    for (const l of list) out.push(`• ${l.label.replace(' · ', ' ')} — ${l.need} ${unit(l.category, l.need)} (${plural(l.customers, 'customer')})`)
  }
  const unset = (data.customers || []).filter((c) => c.missing.length).length
  if (unset) out.push('', `Make not set for ${plural(unset, 'customer')}: not counted above.`)
  return out.join('\n')
}

export default function InventoryOrdersTab({ onOpen, reloadSignal }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [lineKey, setLineKey] = useState('')
  const [query, setQuery] = useState('')
  const [minWait, setMinWait] = useState('')
  const [unsetOnly, setUnsetOnly] = useState(false)
  const [dueOnly, setDueOnly] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await getInventoryOrders()
      setData(res.data.data)
    } catch {
      toast.error("Couldn't load what's required")
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => { load() }, [load, reloadSignal])

  const lines = useMemo(() => data?.lines || [], [data])
  const all = useMemo(() => data?.customers || [], [data])
  // A picked line that's gone after a refresh simply stops filtering.
  const line = lines.find((l) => keyOf(l) === lineKey) || null

  const stats = useMemo(() => {
    const per = { panel: 0, inverter: 0 }
    for (const l of lines) per[l.category] += l.customers
    return {
      per,
      unset: all.filter((c) => c.missing.length).length,
      longest: all.reduce((m, c) => Math.max(m, c.wait ?? 0), 0),
      late: all.filter((c) => c.wait > 14).length,
      due: all.filter((c) => c.pay?.own_due > 0).length,
    }
  }, [lines, all])

  const people = useMemo(() => {
    let list = all
    if (line) list = list.filter((c) => c[line.category]?.label === line.label)
    if (minWait) list = list.filter((c) => (c.wait ?? 0) >= Number(minWait))
    if (unsetOnly) list = list.filter((c) => c.missing.length)
    if (dueOnly) list = list.filter((c) => c.pay?.own_due > 0)
    return filterBySearch(list, query, (c) => [c.name, c.town, c.dealer])
  }, [all, line, minWait, unsetOnly, dueOnly, query])

  const money = !!data?.show_money
  const filtered = !!(line || minWait || unsetOnly || dueOnly || query.trim())
  function reset() { setLineKey(''); setMinWait(''); setUnsetOnly(false); setDueOnly(false); setQuery('') }
  const pickLine = (l) => setLineKey((k) => (k === keyOf(l) ? '' : keyOf(l)))

  async function copyOrder() {
    try {
      await navigator.clipboard.writeText(orderText(data, lines))
      toast.success('Order list copied')
    } catch {
      toast.error("Couldn't copy. Try again.")
    }
  }

  if (loading && !data) {
    return (
      <div className="flex justify-center py-16">
        <RefreshCw className="w-6 h-6 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
      </div>
    )
  }
  if (!data) {
    return (
      <div className={`${card} p-10 text-center text-sm ${muted}`}>
        Couldn't load what's required.{' '}
        <button onClick={load} className="font-semibold text-[#1a3a2a] dark:text-emerald-400 underline">Try again</button>
      </div>
    )
  }

  const btn = 'inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors disabled:opacity-50'

  return (
    <div className="space-y-4">
      {/* What this is + actions */}
      <div className="flex items-center gap-2">
        <p className={`flex-1 min-w-0 text-[13px] ${muted}`}>
          Customers whose <b className="font-semibold text-gray-800 dark:text-gray-200">structure is up</b> and whose panels or
          inverter aren&apos;t in yet. Mark the step done and they come off.
        </p>
        <button onClick={copyOrder} disabled={!lines.length} className={btn} title="Copy the order list to paste on WhatsApp">
          <ClipboardList className="w-4 h-4" /><span className="hidden sm:inline">Copy order list</span>
        </button>
        <button onClick={load} className={btn} title="Fetch the latest" aria-label="Refresh">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /><span className="hidden sm:inline">Refresh</span>
        </button>
      </div>

      {/* Headline figures */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-px bg-gray-100 dark:bg-white/10 rounded-xl overflow-hidden border border-gray-200 dark:border-white/10">
        <Kpi label="Panels required" value={data.totals.panel} sub={`for ${plural(stats.per.panel, 'customer')}`} />
        <Kpi label="Inverters required" value={data.totals.inverter} sub={`for ${plural(stats.per.inverter, 'customer')}`} />
        <Kpi label="Customers waiting" value={data.waiting}
          sub={stats.late ? `${stats.late} over 14 days` : data.waiting ? `longest ${plural(stats.longest, 'day')}` : 'nobody'}
          warn={stats.late > 0} />
        <Kpi label="Make not set" value={stats.unset}
          sub={stats.unset ? 'not counted in the figures' : 'every make is filled in'} warn={stats.unset > 0} />
      </div>

      <div className="grid gap-4 lg:grid-cols-[19rem_minmax(0,1fr)] items-start">
        {/* Required now, by make and size */}
        <section className={`${card} lg:sticky lg:top-4`}>
          <div className="px-4 pt-3.5 pb-2">
            <h2 className="text-[15px] font-bold text-gray-900 dark:text-gray-100">Required now</h2>
            <p className={`text-[12px] ${muted}`}>By make and size. Tap one to see who needs it.</p>
          </div>
          {lines.length === 0 ? (
            <p className={`px-4 pb-4 text-[13px] ${muted}`}>Nobody with the structure up is waiting for panels or an inverter.</p>
          ) : (
            <div className="grid grid-cols-2 lg:grid-cols-1 gap-x-1 sm:gap-x-2 px-1 sm:px-1.5 pb-2">
              {GROUPS.map((g) => {
                const list = lines.filter((l) => l.category === g.category)
                if (!list.length) return null
                const Icon = g.icon
                return (
                  <div key={g.category} className="pb-1">
                    <p className={`flex items-center gap-1.5 px-2.5 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wide ${muted}`}>
                      <Icon className="w-3.5 h-3.5" /> {g.title}
                      <span className="ml-auto tabular-nums">{data.totals[g.category]}</span>
                    </p>
                    {list.map((l) => (
                      <LineRow key={keyOf(l)} l={l} total={data.totals[g.category]} on={lineKey === keyOf(l)} onClick={() => pickLine(l)} />
                    ))}
                  </div>
                )
              })}
            </div>
          )}
        </section>

        {/* Who needs what */}
        <section className={`${card} overflow-hidden min-w-0`}>
          <div className="px-4 pt-3.5 pb-3 space-y-3">
            <div className="flex items-baseline justify-between gap-3">
              <h2 className="text-[15px] font-bold text-gray-900 dark:text-gray-100 whitespace-nowrap">Who needs what</h2>
              <p className={`text-[12px] ${muted} truncate`}>
                {filtered ? `${people.length} of ${all.length}` : plural(all.length, 'customer')}<span className="hidden sm:inline"> · longest waiting first</span>
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className={`${control} flex items-center gap-2 px-2.5 basis-full sm:basis-auto flex-1 min-w-[12rem] ${query.trim() ? activeTint : ''}`}>
                <Search className={`w-4 h-4 shrink-0 ${muted}`} />
                <span className="sr-only">Search customers</span>
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Name, town or dealer"
                  className="flex-1 min-w-0 bg-transparent outline-none placeholder:text-gray-400" />
                {query && <button onClick={() => setQuery('')} aria-label="Clear search"><X className={`w-3.5 h-3.5 ${muted}`} /></button>}
              </label>
              <select value={lineKey} onChange={(e) => setLineKey(e.target.value)} aria-label="Show customers needing"
                className={`${control} lg:hidden pl-2.5 pr-7 flex-1 min-w-0 sm:flex-none sm:max-w-[14rem] ${line ? activeTint : ''}`}>
                <option value="">Every make</option>
                {lines.map((l) => <option key={keyOf(l)} value={keyOf(l)}>{l.label} {unit(l.category, 2)}</option>)}
              </select>
              <div role="group" aria-label="Waiting" className="inline-flex p-0.5 rounded-lg bg-gray-100 dark:bg-white/5">
                {WAITS.map(([v, label]) => (
                  <button key={v} onClick={() => setMinWait(v)} aria-pressed={minWait === v}
                    className={`h-8 px-2.5 rounded-md text-[12.5px] font-medium whitespace-nowrap transition-colors ${minWait === v
                      ? 'bg-white dark:bg-[#16201b] text-gray-900 dark:text-gray-100 shadow-sm'
                      : 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100'}`}>
                    {label}
                  </button>
                ))}
              </div>
              {stats.unset > 0 && (
                <button onClick={() => setUnsetOnly((v) => !v)} aria-pressed={unsetOnly}
                  className={`${control} inline-flex items-center gap-1.5 px-3 font-medium ${unsetOnly ? activeTint : 'text-gray-600 dark:text-gray-300'}`}>
                  Make not set <span className={`${chip} ${TONE.warn}`}>{stats.unset}</span>
                </button>
              )}
              {money && stats.due > 0 && (
                <button onClick={() => setDueOnly((v) => !v)} aria-pressed={dueOnly}
                  title="Own share (total − subsidy) not fully received yet"
                  className={`${control} inline-flex items-center gap-1.5 px-3 font-medium ${dueOnly ? activeTint : 'text-gray-600 dark:text-gray-300'}`}>
                  Own share due <span className={`${chip} ${TONE.bad}`}>{stats.due}</span>
                </button>
              )}
              {filtered && (
                <button onClick={reset} className="h-9 px-2 text-[13px] font-semibold text-[#1a3a2a] dark:text-emerald-400 hover:underline">Reset</button>
              )}
            </div>
          </div>

          {people.length === 0 ? (
            <p className={`px-4 py-10 text-center text-[13px] ${muted} border-t border-gray-100 dark:border-white/5`}>
              {all.length ? 'Nobody matches these filters.' : 'Nobody is waiting right now.'}
              {filtered && <> <button onClick={reset} className="font-semibold text-[#1a3a2a] dark:text-emerald-400 underline">Show everyone</button></>}
            </p>
          ) : (
            <>
              {/* Desktop: table */}
              <table className="hidden md:table w-full border-t border-gray-100 dark:border-white/5">
                <thead className="bg-gray-50/70 dark:bg-white/[0.03]">
                  <tr><th className={th}>Customer</th><th className={th}>Panels</th><th className={th}>Inverter</th>{money && <th className={th}>Payment</th>}<th className={`${th} !text-right`}>Structure up</th></tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                  {people.map((c) => (
                    <tr key={c.id} className="hover:bg-gray-50/60 dark:hover:bg-white/[0.02]">
                      <td className={td}>
                        <button onClick={() => onOpen(c.id, c.name)} className="font-semibold text-[#1a3a2a] dark:text-emerald-400 hover:underline text-left">{c.name}</button> <CommercialBadge type={c.type} />
                        {onlySimilar(query, [c.name, c.town, c.dealer]) && <span className="ml-1.5 align-middle"><SimilarBadge similar shape="tag" /></span>}
                        <p className={`text-[11.5px] ${muted}`}>{[c.town, c.dealer].filter(Boolean).join(' · ') || '—'}</p>
                      </td>
                      <td className={td}><Part c={c} category="panel" line={line} /></td>
                      <td className={td}><Part c={c} category="inverter" line={line} /></td>
                      {money && <td className={td}><Pay p={c.pay} /></td>}
                      <td className={`${td} text-right whitespace-nowrap`}>
                        <WaitPill days={c.wait} />
                        <p className={`text-[11.5px] mt-0.5 tabular-nums ${muted}`}>{dmy(c.structure_on)}</p>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              {/* Phones: one card per customer */}
              <ul className="md:hidden divide-y divide-gray-100 dark:divide-white/5 border-t border-gray-100 dark:border-white/5">
                {people.map((c) => (
                  <li key={c.id} className="px-4 py-3">
                    <div className="flex items-start gap-2">
                      <div className="flex-1 min-w-0">
                        <button onClick={() => onOpen(c.id, c.name)} className="font-semibold text-[13.5px] text-[#1a3a2a] dark:text-emerald-400 hover:underline text-left">{c.name}</button> <CommercialBadge type={c.type} />
                        {onlySimilar(query, [c.name, c.town, c.dealer]) && <span className="ml-1.5 align-middle"><SimilarBadge similar shape="tag" /></span>}
                        <p className={`text-[11.5px] ${muted} truncate`}>{[c.town, c.dealer].filter(Boolean).join(' · ') || '—'}</p>
                      </div>
                      <WaitPill days={c.wait} />
                    </div>
                    <dl className="mt-2 grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-2 gap-y-1 text-[12.5px] text-gray-800 dark:text-gray-200">
                      <dt className={muted}>Panels</dt><dd><Part c={c} category="panel" line={line} /></dd>
                      <dt className={muted}>Inverter</dt><dd><Part c={c} category="inverter" line={line} /></dd>
                      {money && <><dt className={muted}>Payment</dt><dd><Pay p={c.pay} /></dd></>}
                      <dt className={muted}>Structure</dt><dd className="tabular-nums">{dmy(c.structure_on)}</dd>
                    </dl>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      </div>
    </div>
  )
}
