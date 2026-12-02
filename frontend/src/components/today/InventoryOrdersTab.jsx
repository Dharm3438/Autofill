import { useCallback, useEffect, useMemo, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import toast from 'react-hot-toast'
import { getInventoryOrders } from '../../api/inventory'
import { card, muted, select, chip, TONE } from './shared'

// Today page → Inventory & Orders tab (admin: inventory:manage).
// GET /api/inventory/orders. No stock is kept: Required = panels / inverters
// for customers whose structure is done and whose panels / inverter aren't
// installed yet; payments play no part. Marking the step done (Today or
// Installations) takes the customer, and their units, off this list.

const th = `px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide ${muted} whitespace-nowrap`
const td = 'px-3 py-2.5 text-sm text-gray-800 dark:text-gray-200'
const keyOf = (r) => `${r.category}|${r.company}|${r.spec}`
const what = (l) => (l.category === 'panel' ? 'panels' : 'inverter')

function dmy(iso) {
  if (!iso) return '—'
  const [y, m, d] = iso.split('-')
  return `${d}-${m}-${y}`
}

export default function InventoryOrdersTab({ onOpen, reloadSignal }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [lineFilter, setLineFilter] = useState('')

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
  const people = useMemo(() => {
    const list = data?.customers || []
    if (!lineFilter) return list
    return list.filter((c) => c.panel?.label === lineFilter || c.inverter?.label === lineFilter)
  }, [data, lineFilter])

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

  const tiles = [
    ['Panels required', data.totals.panel],
    ['Inverters required', data.totals.inverter],
    ['Customers waiting', data.waiting],
  ]

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className={`text-sm ${muted}`}>
          Customers whose <b className="text-gray-800 dark:text-gray-200">structure is done</b> and whose panels / inverter
          aren't installed yet. Mark the step done and it comes off this list.
        </p>
        <button onClick={load} className={`${select} inline-flex items-center gap-1.5`} title="Fetch the latest">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      {/* Tiles */}
      <div className="grid grid-cols-3 gap-3">
        {tiles.map(([label, n]) => (
          <div key={label} className={`${card} p-4`}>
            <p className={`text-xs font-semibold ${muted}`}>{label}</p>
            <p className="mt-1 text-3xl font-extrabold tabular-nums text-gray-900 dark:text-gray-100">{n}</p>
          </div>
        ))}
      </div>

      {/* Required now */}
      <section className={`${card} p-4 sm:p-5 space-y-3`}>
        <div>
          <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">Required now</h2>
          <p className={`text-xs ${muted}`}>What to order and install, by make and size.</p>
        </div>
        {lines.length === 0 ? (
          <p className={`py-4 text-sm ${muted}`}>Nobody with the structure up is waiting for panels or an inverter.</p>
        ) : (
          <ul className="divide-y divide-gray-100 dark:divide-white/5">
            {lines.map((l) => (
              <li key={keyOf(l)} className="py-2.5 flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                    {l.label} <span className={`font-normal ${muted}`}>{what(l)}</span>
                  </p>
                  <button
                    onClick={() => setLineFilter(l.label)}
                    className={`text-xs ${muted} hover:text-[#1a3a2a] dark:hover:text-emerald-400 hover:underline`}
                  >
                    {l.customers} customer{l.customers === 1 ? '' : 's'}
                  </button>
                </div>
                <p className="text-right whitespace-nowrap">
                  <span className="text-xl font-bold tabular-nums text-gray-900 dark:text-gray-100">{l.need}</span>
                  <span className={`text-xs ${muted}`}> {l.category === 'panel' ? (l.need === 1 ? 'panel' : 'panels') : (l.need === 1 ? 'inverter' : 'inverters')}</span>
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Who needs what */}
      <section className={`${card} p-4 sm:p-5 space-y-3`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">Who needs what</h2>
            <p className={`text-xs ${muted}`}>Every customer with the structure done, longest waiting first.</p>
          </div>
          <select className={select} value={lineFilter} onChange={(e) => setLineFilter(e.target.value)} aria-label="Show customers for">
            <option value="">All</option>
            {lines.map((l) => <option key={keyOf(l)} value={l.label}>{l.label} {what(l)}</option>)}
          </select>
        </div>
        {people.length === 0 ? (
          <p className={`py-4 text-sm ${muted}`}>Nobody here right now.</p>
        ) : (
          <div className="overflow-x-auto -mx-4 sm:mx-0">
            <table className="w-full min-w-[680px]">
              <thead className="border-b border-gray-200 dark:border-white/10">
                <tr><th className={th}>Customer</th><th className={th}>Town</th><th className={th}>Dealer</th><th className={th}>Panels</th>
                  <th className={th}>Inverter</th><th className={th}>Structure done</th></tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                {people.map((c) => {
                  const wait = c.wait
                  const waitTone = wait > 14 ? 'text-red-600 dark:text-red-400' : wait > 7 ? 'text-amber-600 dark:text-amber-400' : muted
                  const part = (x, cat) => {
                    if (x) return <span className="font-medium">{cat === 'panel' ? `${x.qty} × ` : ''}{x.label}</span>
                    if (c.missing.includes(cat)) return <span className={`${chip} ${TONE.warn}`}>Make not set</span>
                    return <span className={muted}>Installed</span>
                  }
                  return (
                    <tr key={c.id}>
                      <td className={td}>
                        <button onClick={() => onOpen(c.id, c.name)} className="font-semibold text-[#1a3a2a] dark:text-emerald-400 hover:underline text-left">{c.name}</button>
                      </td>
                      <td className={td}>{c.town || '—'}</td>
                      <td className={td}>{c.dealer || '—'}</td>
                      <td className={td}>{part(c.panel, 'panel')}</td>
                      <td className={td}>{part(c.inverter, 'inverter')}</td>
                      <td className={`${td} whitespace-nowrap`}>
                        {dmy(c.structure_on)}{wait != null && <span className={`font-semibold ${waitTone}`}> · {wait} d</span>}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
