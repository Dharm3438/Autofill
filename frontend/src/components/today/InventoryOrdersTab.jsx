import { useCallback, useEffect, useMemo, useState } from 'react'
import { RefreshCw, Pencil, Check, Plus, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { getInventoryOrders, setInventoryStock } from '../../api/inventory'
import { useCatalog } from '../../context/CatalogContext'
import { card, muted, select, chip, TONE, btnPrimary, btnPlain } from './shared'

// Today page → Inventory & Orders tab (admin: inventory:manage).
// GET /api/inventory/orders. Need = customers whose structure is done and
// whose panels / inverter aren't in yet; payments play no part. Stock goes to
// the longest-waiting customers first, which gives each one's status.

const STATUS = {
  in_stock: ['In stock', TONE.ok],
  order_panel: ['Order panels', TONE.bad],
  order_inverter: ['Order inverter', TONE.warn],
  order_both: ['Order panels + inverter', TONE.bad],
  details_missing: ['Make not set', TONE.plain],
}
const MISSING = { panel: 'Panel make not set', inverter: 'Inverter make not set' }
const CATEGORY_NAME = { panel: 'Panels', inverter: 'Inverters' }

// The add-stock form's pickers; options come from the Dropdown Lists.
const ADD_FIELDS = {
  panel: { company: ['Company', 'panel_company'], spec: ['Watt', 'panel_watt'] },
  inverter: { company: ['Make', 'inverter_make'], spec: ['Capacity', 'inverter_capacity'] },
}
const keyOf = (r) => `${r.category}|${r.company}|${r.spec}`
const th = `px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wide ${muted} whitespace-nowrap`
const td = 'px-3 py-2.5 text-sm text-gray-800 dark:text-gray-200'

function dmy(iso) {
  if (!iso) return '—'
  const [y, m, d] = iso.split('-')
  return `${d}-${m}-${y}`
}

export default function InventoryOrdersTab({ onOpen, reloadSignal }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [lineFilter, setLineFilter] = useState('')
  const [editing, setEditing] = useState(false)
  const [drafts, setDrafts] = useState({})
  const [adding, setAdding] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await getInventoryOrders()
      setData(res.data.data)
    } catch {
      toast.error("Couldn't load inventory")
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => { load() }, [load, reloadSignal])

  const lines = useMemo(() => data?.lines || [], [data])
  const needed = lines.filter((l) => l.need > 0)
  const people = useMemo(() => {
    const list = data?.customers || []
    if (!lineFilter) return list
    return list.filter((c) => c.panel?.label === lineFilter || c.inverter?.label === lineFilter)
  }, [data, lineFilter])

  async function saveStock(row, value) {
    const stock = parseInt(value, 10)
    if (Number.isNaN(stock) || stock < 0) { toast.error('Enter a quantity of 0 or more'); return false }
    try {
      await setInventoryStock({ category: row.category, company: row.company, spec: row.spec, stock })
      return true
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Couldn't save stock")
      return false
    }
  }

  async function finishEditing() {
    const changed = lines.filter((l) => drafts[keyOf(l)] !== undefined && drafts[keyOf(l)] !== String(l.base_stock))
    for (const l of changed) {
      if (!(await saveStock(l, drafts[keyOf(l)]))) return
    }
    if (changed.length) toast.success('Stock saved')
    setEditing(false)
    setDrafts({})
    if (changed.length) load()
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
        Couldn't load inventory.{' '}
        <button onClick={load} className="font-semibold text-[#1a3a2a] dark:text-emerald-400 underline">Try again</button>
      </div>
    )
  }

  const tiles = [
    ['Panels to order', data.totals.panel.order, `${data.totals.panel.short_lines} line${data.totals.panel.short_lines === 1 ? '' : 's'} short`, data.totals.panel.order > 0],
    ['Inverters to order', data.totals.inverter.order, `${data.totals.inverter.short_lines} line${data.totals.inverter.short_lines === 1 ? '' : 's'} short`, data.totals.inverter.order > 0],
    ['Structure up, waiting', data.waiting, 'customers', false],
    ['Fully covered by stock', data.covered, `of ${data.waiting} customers`, false],
  ]

  return (
    <div className="space-y-5">
      <p className={`text-sm ${muted}`}>
        Orders count only customers whose <b className="text-gray-800 dark:text-gray-200">structure is done</b> and whose
        panels / inverter aren't in yet. Payments don't matter here.
      </p>

      {/* Tiles */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {tiles.map(([label, n, sub, bad]) => (
          <div key={label} className={`${card} p-4 ${bad ? 'border-red-200 dark:border-red-500/30' : ''}`}>
            <p className={`text-xs font-semibold ${muted}`}>{label}</p>
            <p className={`mt-1 text-3xl font-extrabold tabular-nums ${bad ? 'text-red-700 dark:text-red-400' : 'text-gray-900 dark:text-gray-100'}`}>{n}</p>
            <p className={`text-xs ${muted}`}>{sub}</p>
          </div>
        ))}
      </div>

      {/* Order now */}
      <section className={`${card} p-4 sm:p-5 space-y-4`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">Order now</h2>
            <p className={`text-xs ${muted}`}>Need = customers with structure done. Stock goes to whoever has waited longest.</p>
          </div>
          <div className="flex gap-4 text-xs text-gray-600 dark:text-gray-300">
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-emerald-700" />In stock</span>
            <span className="inline-flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm bg-red-600" />To order</span>
          </div>
        </div>
        {needed.length === 0 ? (
          <p className={`py-4 text-sm ${muted}`}>Nobody with the structure up is waiting for panels or an inverter.</p>
        ) : needed.map((l) => {
          const top = Math.max(l.need, l.in_stock, 1)
          const covered = Math.min(Math.max(l.in_stock, 0), l.need)
          return (
            <div key={keyOf(l)} className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[13rem_minmax(0,1fr)_7rem] gap-x-4 gap-y-1 items-center">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">
                  {l.label} <span className={`font-normal ${muted}`}>{l.category === 'panel' ? 'panels' : 'inverter'}</span>
                </p>
                <p className={`text-xs ${muted}`}>{l.customers} customer{l.customers === 1 ? '' : 's'}</p>
              </div>
              <p className={`sm:order-last text-right text-sm font-bold tabular-nums ${l.order ? 'text-red-700 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'}`}>
                {l.order ? `Order ${l.order}` : 'Enough'}
              </p>
              <div className="col-span-2 sm:col-span-1">
                <div className="h-5 rounded-md bg-gray-100 dark:bg-white/5 flex overflow-hidden" role="img"
                  aria-label={`Need ${l.need}, have ${Math.max(l.in_stock, 0)}`}>
                  <div className="bg-emerald-700" style={{ width: `${(covered / top) * 100}%` }} />
                  <div className="bg-red-600" style={{ width: `${(l.order / top) * 100}%` }} />
                </div>
                <p className={`text-[11px] ${muted} mt-0.5`}>need {l.need} · have {Math.max(l.in_stock, 0)}</p>
              </div>
            </div>
          )
        })}
      </section>

      {/* Who needs what */}
      <section className={`${card} p-4 sm:p-5 space-y-3`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">Who needs what</h2>
            <p className={`text-xs ${muted}`}>Every customer with the structure done, longest waiting first.</p>
          </div>
          <select className={select} value={lineFilter} onChange={(e) => setLineFilter(e.target.value)} aria-label="Show customers for">
            <option value="">All lines</option>
            {needed.map((l) => <option key={keyOf(l)} value={l.label}>{l.label} {l.category === 'panel' ? 'panels' : 'inverter'}</option>)}
          </select>
        </div>
        {people.length === 0 ? (
          <p className={`py-4 text-sm ${muted}`}>Nobody here right now.</p>
        ) : (
          <div className="overflow-x-auto -mx-4 sm:mx-0">
            <table className="w-full min-w-[760px]">
              <thead className="border-b border-gray-200 dark:border-white/10">
                <tr><th className={th}>Customer</th><th className={th}>Town</th><th className={th}>Dealer</th><th className={th}>Panels</th>
                  <th className={th}>Inverter</th><th className={th}>Structure done</th><th className={th}>Status</th></tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                {people.map((c) => {
                  const [label, tone] = STATUS[c.status] || STATUS.details_missing
                  const wait = c.wait == null ? null : c.wait
                  const waitTone = wait > 14 ? 'text-red-600 dark:text-red-400' : wait > 7 ? 'text-amber-600 dark:text-amber-400' : muted
                  const part = (x, cat) => (x
                    ? <span className={x.in_stock ? '' : 'text-red-700 dark:text-red-400 font-medium'}>{cat === 'panel' ? `${x.qty} × ` : ''}{x.label}</span>
                    : <span className={muted}>{c.missing.includes(cat) ? 'Not set' : 'Installed'}</span>)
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
                      <td className={td}>
                        <span className={`${chip} ${tone} whitespace-nowrap`}>{label}</span>
                        {c.missing.map((m) => <span key={m} className={`${chip} ${TONE.plain} ml-1 whitespace-nowrap`}>{MISSING[m]}</span>)}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Inventory */}
      <section className={`${card} p-4 sm:p-5 space-y-3`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">Inventory</h2>
            <p className={`text-xs ${muted}`}>Stock goes down as panels / inverters are marked installed.</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {editing ? (
              <>
                <button onClick={() => { setEditing(false); setDrafts({}) }} className={btnPlain}>Cancel</button>
                <button onClick={finishEditing} className={`${btnPrimary} inline-flex items-center gap-1.5`}><Check className="w-3.5 h-3.5" /> Save stock</button>
              </>
            ) : (
              <>
                <button onClick={() => { setEditing(true); setAdding(false) }} className={`${btnPlain} inline-flex items-center gap-1.5`}><Pencil className="w-3.5 h-3.5" /> Edit stock</button>
                <button onClick={() => setAdding((v) => !v)} className={`${btnPrimary} inline-flex items-center gap-1.5`}><Plus className="w-3.5 h-3.5" /> Add stock line</button>
              </>
            )}
          </div>
        </div>
        {adding && <AddStockForm onCancel={() => setAdding(false)} onSaved={() => { setAdding(false); load() }} save={saveStock} />}
        <div className="overflow-x-auto -mx-4 sm:mx-0">
          <table className="w-full min-w-[640px]">
            <thead className="border-b border-gray-200 dark:border-white/10">
              <tr><th className={th}>Item</th><th className={`${th} text-right`}>Stocked</th><th className={`${th} text-right`}>Used</th>
                <th className={`${th} text-right`}>In stock</th><th className={`${th} text-right`}>Need now (structure up)</th>
                <th className={`${th} text-right`}>Booked, structure not up</th></tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-white/5">
              {lines.length === 0 && (
                <tr><td colSpan={6} className={`${td} ${muted}`}>No stock lines yet. Add one above.</td></tr>
              )}
              {lines.map((l) => (
                <tr key={keyOf(l)}>
                  <td className={`${td} font-semibold`}>
                    {l.label} <span className={`font-normal text-xs ${muted}`}>{CATEGORY_NAME[l.category]}</span>
                  </td>
                  <td className={`${td} text-right tabular-nums`}>
                    {editing ? (
                      <input
                        type="number" min="0" inputMode="numeric"
                        value={drafts[keyOf(l)] ?? String(l.base_stock)}
                        onChange={(e) => setDrafts((d) => ({ ...d, [keyOf(l)]: e.target.value }))}
                        aria-label={`Stocked units of ${l.label}`}
                        className="w-20 px-2 py-1 text-sm text-right rounded-md border border-gray-300 dark:border-white/15 bg-white dark:bg-white/5"
                      />
                    ) : l.base_stock}
                  </td>
                  <td className={`${td} text-right tabular-nums`}>{l.consumed}</td>
                  <td className={`${td} text-right tabular-nums font-bold ${l.in_stock < 0 ? 'text-red-700 dark:text-red-400' : 'text-emerald-700 dark:text-emerald-400'}`}>{l.in_stock}</td>
                  <td className={`${td} text-right tabular-nums font-bold ${l.order ? 'text-red-700 dark:text-red-400' : ''}`}>{l.need}</td>
                  <td className={`${td} text-right tabular-nums ${muted}`}>{l.later}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}

function AddStockForm({ onCancel, onSaved, save }) {
  const { values } = useCatalog()
  const [form, setForm] = useState({ category: 'panel', company: '', spec: '', stock: '' })
  const fields = ADD_FIELDS[form.category]
  const set = (k) => (e) => setForm((f) => ({ ...f, [k]: e.target.value, ...(k === 'category' ? { company: '', spec: '' } : {}) }))
  async function submit() {
    if (!form.company) { toast.error(`Select a ${fields.company[0].toLowerCase()}`); return }
    if (!form.spec) { toast.error(`Select a ${fields.spec[0].toLowerCase()}`); return }
    if (await save(form, form.stock)) { toast.success('Stock line added'); onSaved() }
  }
  return (
    <div className="flex flex-wrap items-center gap-2 p-3 rounded-xl border border-dashed border-gray-300 dark:border-white/15 bg-gray-50 dark:bg-white/[0.03]">
      <select className={select} value={form.category} onChange={set('category')} aria-label="Item">
        <option value="panel">Panels</option>
        <option value="inverter">Inverter</option>
      </select>
      <select className={select} value={form.company} onChange={set('company')} aria-label={fields.company[0]}>
        <option value="">{fields.company[0]}…</option>
        {values(fields.company[1]).map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
      <select className={select} value={form.spec} onChange={set('spec')} aria-label={fields.spec[0]}>
        <option value="">{fields.spec[0]}…</option>
        {values(fields.spec[1]).map((o) => <option key={o} value={o}>{o}{form.category === 'panel' ? ' W' : ''}</option>)}
      </select>
      <input
        type="number" min="0" inputMode="numeric" placeholder="Qty in stock" value={form.stock}
        onChange={set('stock')} onKeyDown={(e) => e.key === 'Enter' && submit()}
        className={`${select} w-32`} aria-label="Quantity in stock"
      />
      <button onClick={submit} className={btnPrimary}>Add</button>
      <button onClick={onCancel} className={`${btnPlain} inline-flex items-center`} aria-label="Cancel"><X className="w-3.5 h-3.5" /></button>
    </div>
  )
}
