import { useState, useEffect, useCallback, useRef } from 'react'
import { TrendingUp, TrendingDown, RefreshCw, IndianRupee, Users, Zap, Wallet, AlertCircle } from 'lucide-react'
import { getSalesSummary } from '../api/sales'
import { useCatalog } from '../context/CatalogContext'
import { fmtINR, fmtDate } from '../utils/format'

// Admin Sales page. Every number is totalled by the server (GET /api/sales/summary);
// the page only lays it out. Answers are kept for this visit, so switching back
// to a period or filter already seen costs no request (Refresh fetches again).

const PERIODS = [
  { key: 'month', label: 'This month' },
  { key: 'quarter', label: 'This quarter' },
  { key: 'fy', label: 'This FY' },
  { key: 'last_fy', label: 'Last FY' },
  { key: 'all', label: 'All time' },
  { key: 'custom', label: 'Custom' },
]

const PREV_LABEL = {
  month: 'same days last month',
  quarter: 'same days last quarter',
  fy: 'same days last FY',
  last_fy: 'the FY before',
}

const STAGES = [
  { key: 'not_started', label: 'Not started' },
  { key: 'in_progress', label: 'Work in progress' },
  { key: 'installed', label: 'Installed, net meter pending' },
  { key: 'net_meter', label: 'Net meter done, subsidy pending' },
  { key: 'subsidy', label: 'Subsidy received' },
]

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

const cache = new Map()

// ₹ in lakh / crore for big headline numbers: 18460000 -> "₹1.85 Cr", 524000 -> "₹5.24 L".
function fmtShort(n) {
  const v = Number(n) || 0
  if (Math.abs(v) >= 1e7) return `₹${(v / 1e7).toFixed(2)} Cr`
  if (Math.abs(v) >= 1e5) return `₹${(v / 1e5).toFixed(2)} L`
  return fmtINR(v)
}
const fmtNum = (n) => Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })
const monthLabel = (ym) => {
  const [y, m] = ym.split('-')
  return `${MONTHS[Number(m) - 1]} ${y.slice(2)}`
}
const pct = (part, whole) => (whole > 0 ? Math.round((part / whole) * 100) : 0)

const card = 'bg-white dark:bg-[#16201b] rounded-2xl border border-gray-200 dark:border-white/10 p-5 shadow-sm'
const heading = 'text-sm font-semibold text-gray-800 dark:text-gray-100 mb-3'
const muted = 'text-gray-500 dark:text-gray-400'
const select = 'h-9 px-3 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-sm text-gray-700 dark:text-gray-200'

function Delta({ now, before, label }) {
  if (before === null || before === undefined) return null
  if (!before) return <p className={`text-xs mt-1 ${muted}`}>nothing in {label}</p>
  const change = Math.round(((now - before) / before) * 100)
  const up = change >= 0
  const Icon = up ? TrendingUp : TrendingDown
  return (
    <p className={`text-xs mt-1 flex items-center gap-1 ${up ? 'text-emerald-600 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
      <Icon className="w-3.5 h-3.5" />
      {up ? '+' : ''}{change}% vs {label}
    </p>
  )
}

function Kpi({ Icon, label, value, sub, children, danger }) {
  return (
    <div className={card}>
      <div className={`flex items-center gap-2 text-xs ${muted}`}>
        <Icon className="w-4 h-4" />
        {label}
      </div>
      <p className={`text-2xl font-bold mt-2 leading-none tabular-nums ${danger ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100'}`}>
        {value}
      </p>
      {sub && <p className={`text-xs mt-1 ${muted}`}>{sub}</p>}
      {children}
    </div>
  )
}

// One horizontal bar row: name, bar scaled to the list's largest value, figures.
function BarList({ rows, value, right, empty = 'No sales in this period' }) {
  if (!rows?.length) return <p className={`text-sm ${muted}`}>{empty}</p>
  const max = Math.max(...rows.map(value), 1)
  return (
    <ul className="space-y-2.5">
      {rows.map((r, i) => (
        <li key={r.name ?? `blank-${i}`} className="text-sm">
          <div className="flex justify-between gap-3">
            <span className={`truncate ${r.name ? 'text-gray-800 dark:text-gray-200' : `${muted} italic`}`}>{r.name || 'Not set'}</span>
            <span className="text-gray-600 dark:text-gray-300 tabular-nums whitespace-nowrap">{right(r)}</span>
          </div>
          <div className="h-1.5 mt-1 rounded-full bg-gray-100 dark:bg-white/5">
            <div className="h-1.5 rounded-full bg-emerald-600 dark:bg-emerald-500" style={{ width: `${(value(r) / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  )
}

// Round the chart's top up to 1, 2, 2.5 or 5 × 10ⁿ so the four gridlines land on clean values.
function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v))
  return [1, 2, 2.5, 5, 10].map((f) => f * p).find((n) => n >= v)
}

// Booked (bars) vs payments received (dashed line) per month, drawn as SVG.
function MonthlyChart({ months }) {
  const [hover, setHover] = useState(null)
  if (!months?.length) return <p className={`text-sm ${muted}`}>No sales in this period</p>
  const W = 720, H = 220, L = 52, B = 26, T = 10
  const plotW = W - L - 8, plotH = H - B - T
  const max = niceMax(Math.max(...months.map((m) => Math.max(m.value, m.collected)), 1))
  const step = plotW / months.length
  const bw = Math.min(28, step * 0.6)
  const y = (v) => T + plotH - (v / max) * plotH
  const x = (i) => L + step * i + step / 2
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => max * f)
  const everyNth = Math.ceil(months.length / 12)
  const line = months.map((m, i) => `${i ? 'L' : 'M'}${x(i)},${y(m.collected)}`).join(' ')
  const h = hover !== null ? months[hover] : null

  return (
    <div className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-auto" role="img"
        aria-label="Monthly sales booked and payments received" onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - 8} y1={y(t)} y2={y(t)} className="stroke-gray-200 dark:stroke-white/10" />
            <text x={L - 6} y={y(t) + 4} textAnchor="end" className="fill-gray-400 text-[11px]">{fmtShort(t).replace('₹', '')}</text>
          </g>
        ))}
        {months.map((m, i) => (
          <g key={m.month} onMouseEnter={() => setHover(i)}>
            <rect x={L + step * i} y={T} width={step} height={plotH} fill="transparent" />
            <rect x={x(i) - bw / 2} y={y(m.value)} width={bw} height={Math.max(0, T + plotH - y(m.value))} rx="3"
              className={hover === i ? 'fill-emerald-700 dark:fill-emerald-400' : 'fill-emerald-600 dark:fill-emerald-500'} />
            {i % everyNth === 0 && (
              <text x={x(i)} y={H - 8} textAnchor="middle" className="fill-gray-400 text-[11px]">{monthLabel(m.month)}</text>
            )}
          </g>
        ))}
        <path d={line} fill="none" strokeWidth="2" strokeDasharray="5 4" className="stroke-orange-500 pointer-events-none" />
        {months.map((m, i) => (
          <circle key={m.month} cx={x(i)} cy={y(m.collected)} r="3" className="fill-orange-500 pointer-events-none" />
        ))}
      </svg>
      {h && (
        <div className="absolute top-0 right-0 text-xs bg-white dark:bg-[#0e1512] border border-gray-200 dark:border-white/10 rounded-lg px-3 py-2 shadow-sm">
          <p className="font-semibold text-gray-800 dark:text-gray-100">{monthLabel(h.month)}</p>
          <p className={muted}>Booked {fmtINR(h.value)} · {h.customers} customers · {fmtNum(h.kw)} kW</p>
          <p className={muted}>Received {fmtINR(h.collected)}</p>
        </div>
      )}
    </div>
  )
}

export default function SalesPage() {
  const { values } = useCatalog()
  const [period, setPeriod] = useState('fy')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [dealer, setDealer] = useState('')
  const [district, setDistrict] = useState('')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const latest = useRef(0)

  const load = useCallback(async (fresh = false) => {
    if (period === 'custom' && (!from || !to)) return
    const params = { period, dealer: dealer || undefined, district: district || undefined }
    if (period === 'custom') Object.assign(params, { from, to })
    const key = JSON.stringify(params)
    // A newer choice always wins: an older request still in flight must not
    // overwrite it when it comes back (including when this one is a cache hit).
    const ticket = ++latest.current
    if (!fresh && cache.has(key)) {
      setData(cache.get(key))
      setError('')
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const res = await getSalesSummary(params)
      cache.set(key, res.data.data)
      if (ticket === latest.current) { setData(res.data.data); setError('') }
    } catch (err) {
      if (ticket === latest.current) setError(err?.response?.data?.detail || "Couldn't load sales. Try again.")
    } finally {
      if (ticket === latest.current) setLoading(false)
    }
  }, [period, from, to, dealer, district])

  useEffect(() => { load() }, [load])

  const t = data?.totals
  const prev = data?.previous
  const prevLabel = PREV_LABEL[data?.period?.key]
  const stageTotal = data ? Object.values(data.stages).reduce((a, b) => a + b, 0) : 0

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-[#0e1512]">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100 flex items-center gap-2">
              <TrendingUp className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-400" /> Sales
            </h1>
            {data?.period?.from && (
              <p className={`text-xs mt-0.5 ${muted}`}>
                {fmtDate(data.period.from)} to {fmtDate(data.period.to)} · by application date
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select className={select} value={dealer} onChange={(e) => setDealer(e.target.value)} aria-label="Dealer">
              <option value="">All dealers</option>
              {values('dealer', { includeInactive: true }).map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
            <select className={select} value={district} onChange={(e) => setDistrict(e.target.value)} aria-label="District">
              <option value="">All districts</option>
              {values('district', { includeInactive: true }).map((v) => <option key={v} value={v}>{v}</option>)}
            </select>
            <button onClick={() => load(true)} className={`${select} inline-flex items-center gap-1.5`} title="Fetch the latest numbers">
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {PERIODS.map((p) => (
            <button key={p.key} onClick={() => setPeriod(p.key)}
              className={`px-3 py-1.5 rounded-lg text-sm font-medium border transition-colors ${
                period === p.key
                  ? 'bg-[#1a3a2a] text-white border-[#1a3a2a] dark:bg-emerald-600 dark:border-emerald-600'
                  : 'bg-white dark:bg-[#16201b] text-gray-600 dark:text-gray-300 border-gray-200 dark:border-white/10 hover:border-gray-300'
              }`}>
              {p.label}
            </button>
          ))}
          {period === 'custom' && (
            <span className="flex items-center gap-2 text-sm">
              <input type="date" className={select} value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
              <span className={muted}>to</span>
              <input type="date" className={select} value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
            </span>
          )}
        </div>

        {error && (
          <div className="flex items-center gap-2 text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 rounded-xl px-4 py-3">
            <AlertCircle className="w-4 h-4" /> {error}
          </div>
        )}
        {period === 'custom' && (!from || !to) && !data && (
          <p className={`text-sm ${muted}`}>Choose a from and to date.</p>
        )}

        {data && (
          <div className={`space-y-5 transition-opacity ${loading ? 'opacity-60' : ''}`}>
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
              <Kpi Icon={IndianRupee} label="Sales booked" value={fmtShort(t.sales_value)}>
                <Delta now={t.sales_value} before={prev?.sales_value} label={prevLabel} />
              </Kpi>
              <Kpi Icon={Users} label="Customers" value={fmtNum(t.customers)}
                sub={t.customers ? `avg ${fmtINR(Math.round(t.sales_value / t.customers))}` : ''}>
                <Delta now={t.customers} before={prev?.customers} label={prevLabel} />
              </Kpi>
              <Kpi Icon={Zap} label="Capacity sold" value={`${fmtNum(t.capacity_kw)} kW`}
                sub={`${t.customers ? `avg ${fmtNum(t.capacity_kw / t.customers)} kW · ` : ''}${fmtNum(t.panels)} panels`} />
              <Kpi Icon={Wallet} label="Received on these sales" value={fmtShort(t.received)}
                sub={`${pct(t.received, t.sales_value)}% of booked`} />
              <Kpi Icon={AlertCircle} label="Outstanding" value={fmtShort(t.outstanding)} danger={t.outstanding > 0}
                sub={`from ${t.due_customers} customers${t.no_cost_customers ? ` · ${t.no_cost_customers} without a cost` : ''}`} />
            </div>

            <div className={card}>
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <p className={heading.replace('mb-3', '')}>Sales booked vs payments received</p>
                <div className={`flex items-center gap-4 text-xs ${muted}`}>
                  <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-600" />Booked (application month)</span>
                  <span className="flex items-center gap-1.5"><span className="w-3 border-t-2 border-dashed border-orange-500" />Received (payment date)</span>
                  <span>Total received in period: <b className="text-gray-700 dark:text-gray-200">{fmtINR(data.collected)}</b></span>
                </div>
              </div>
              <MonthlyChart months={data.months} />
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className={card}>
                <p className={heading}>Top dealers</p>
                <BarList rows={data.dealers} value={(r) => r.value}
                  right={(r) => `${fmtShort(r.value)} · ${r.customers} · ${fmtNum(r.kw)} kW${r.outstanding ? ` · due ${fmtShort(r.outstanding)}` : ''}`} />
              </div>
              <div className={card}>
                <p className={heading}>By district</p>
                <BarList rows={data.districts} value={(r) => r.value}
                  right={(r) => `${fmtShort(r.value)} · ${r.customers} · ${fmtNum(r.kw)} kW`} />
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
              <div className={card}>
                <p className={heading}>Where these jobs are</p>
                <ul className="space-y-2 text-sm">
                  {STAGES.map((s) => (
                    <li key={s.key} className="flex justify-between gap-3">
                      <span className={s.key === 'subsidy' ? 'text-emerald-700 dark:text-emerald-400' : 'text-gray-700 dark:text-gray-300'}>{s.label}</span>
                      <span className="tabular-nums text-gray-600 dark:text-gray-300">
                        {data.stages[s.key]} <span className={muted}>({pct(data.stages[s.key], stageTotal)}%)</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              <div className={card}>
                <p className={heading}>System sizes</p>
                <BarList rows={data.sizes.map((s) => ({ ...s, name: s.band }))} value={(r) => r.customers}
                  right={(r) => `${r.customers} · ${fmtNum(r.kw)} kW`} />
              </div>
              <div className={card}>
                <p className={heading}>Bank loans</p>
                <p className={`text-sm mb-3 ${muted}`}>
                  {t.loan_customers} of {t.customers} customers ({pct(t.loan_customers, t.customers)}%)
                </p>
                <BarList rows={data.banks} value={(r) => r.customers} right={(r) => r.customers} empty="No bank loans" />
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className={card}>
                <p className={heading}>Inverter makes</p>
                <BarList rows={data.inverters} value={(r) => r.customers}
                  right={(r) => `${r.customers} (${pct(r.customers, t.customers)}%)`} empty="No inverter makes set" />
              </div>
              <div className={card}>
                <p className={heading}>Panel companies</p>
                <BarList rows={data.panels} value={(r) => r.panels}
                  right={(r) => `${fmtNum(r.panels)} panels · ${r.customers} customers`} empty="No panel companies set" />
              </div>
            </div>

            <div className={card}>
              <p className={heading}>Largest outstanding balances</p>
              {data.outstanding.length === 0 ? (
                <p className={`text-sm ${muted}`}>Nothing outstanding on these sales.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className={`text-left text-xs ${muted} border-b border-gray-100 dark:border-white/10`}>
                        <th className="py-2 pr-3 font-medium">Customer</th>
                        <th className="py-2 pr-3 font-medium">Dealer</th>
                        <th className="py-2 pr-3 font-medium text-right">Cost</th>
                        <th className="py-2 pr-3 font-medium text-right">Received</th>
                        <th className="py-2 font-medium text-right">Due</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.outstanding.map((r) => (
                        <tr key={r.id} className="border-b last:border-0 border-gray-100 dark:border-white/5">
                          <td className="py-2 pr-3 text-gray-800 dark:text-gray-200">
                            {r.name}{r.kw ? <span className={muted}> · {fmtNum(r.kw)} kW</span> : null}
                          </td>
                          <td className={`py-2 pr-3 ${muted}`}>{r.dealer || '—'}</td>
                          <td className="py-2 pr-3 text-right tabular-nums text-gray-700 dark:text-gray-300">{fmtINR(r.cost)}</td>
                          <td className="py-2 pr-3 text-right tabular-nums text-gray-700 dark:text-gray-300">
                            {fmtINR(r.received)} <span className={muted}>({pct(r.received, r.cost)}%)</span>
                          </td>
                          <td className="py-2 text-right tabular-nums font-medium text-red-600 dark:text-red-400">{fmtINR(r.due)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
