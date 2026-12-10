import { useState, useEffect, useCallback, useRef } from 'react'
import { TrendingUp, TrendingDown, RefreshCw, AlertCircle, CalendarRange } from 'lucide-react'
import { getSalesSummary } from '../api/sales'
import { useCatalog } from '../context/CatalogContext'
import { fmtINR, fmtDate } from '../utils/format'

// Admin Sales page. Every number is totalled by the server (GET /api/sales/summary);
// the page only lays it out. Answers are kept for this visit, so switching back
// to a period or filter already seen costs no request (Refresh fetches again).

const PERIODS = [
  { key: 'month', label: 'This month' },
  { key: 'quarter', label: 'Quarter' },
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

// Job stages in order of progress: one green, light → dark (gray = not started).
const STAGES = [
  { key: 'not_started', label: 'Not started', fill: 'bg-gray-300 dark:bg-white/20' },
  { key: 'in_progress', label: 'Work in progress', fill: 'bg-emerald-200 dark:bg-emerald-900' },
  { key: 'installed', label: 'Installed, net meter pending', fill: 'bg-emerald-400 dark:bg-emerald-700' },
  { key: 'net_meter', label: 'Net meter done, subsidy pending', fill: 'bg-emerald-600 dark:bg-emerald-500' },
  { key: 'subsidy', label: 'Subsidy received', fill: 'bg-emerald-800 dark:bg-emerald-300' },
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

const card = 'bg-white dark:bg-[#16201b] rounded-xl border border-gray-200 dark:border-white/10'
const muted = 'text-gray-500 dark:text-gray-400'
const control = 'h-9 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-lg text-[13px] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'
const activeTint = '!border-amber-400 bg-amber-50/60 dark:!border-amber-400/60 dark:bg-amber-500/10'

// A card with a title row (and an optional note on the right).
function Panel({ title, note, children, className = '' }) {
  return (
    <section className={`${card} ${className}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 px-4 sm:px-5 pt-4 pb-3">
        <h2 className="text-[14px] font-semibold text-gray-900 dark:text-gray-100">{title}</h2>
        {note && <div className={`text-[12px] ${muted}`}>{note}</div>}
      </div>
      <div className="px-4 sm:px-5 pb-4 sm:pb-5">{children}</div>
    </section>
  )
}

function Delta({ now, before, label }) {
  if (before === null || before === undefined) return null
  if (!before) return <p className={`text-[11.5px] mt-1 ${muted}`}>nothing in {label}</p>
  const change = Math.round(((now - before) / before) * 100)
  const up = change >= 0
  const Icon = up ? TrendingUp : TrendingDown
  return (
    <p className="text-[11.5px] mt-1 flex items-center gap-1 min-w-0">
      <span className={`inline-flex items-center gap-0.5 px-1.5 py-px rounded font-semibold ${up
        ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300'
        : 'bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300'}`}
      >
        <Icon className="w-3 h-3" />{up ? '+' : ''}{change}%
      </span>
      <span className={`${muted} truncate`}>vs {label}</span>
    </p>
  )
}

// One headline figure in the strip at the top.
function Kpi({ label, value, sub, children, danger, big }) {
  return (
    <div className="bg-white dark:bg-[#16201b] px-4 sm:px-5 py-4 min-w-0">
      <p className={`text-[11px] font-medium uppercase tracking-wide ${muted}`}>{label}</p>
      <p className={`mt-1 ${big ? 'text-[26px]' : 'text-[20px]'} leading-tight font-bold tracking-tight tabular-nums truncate ${danger ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100'}`}>
        {value}
      </p>
      {sub && <p className={`text-[11.5px] mt-0.5 ${muted} truncate`}>{sub}</p>}
      {children}
    </div>
  )
}

// Ranked rows: name and figure on one line, a thin bar scaled to the largest,
// the details under it.
function BarList({ rows, value, main, detail, empty = 'No sales in this period' }) {
  if (!rows?.length) return <p className={`text-[13px] ${muted}`}>{empty}</p>
  const max = Math.max(...rows.map(value), 1)
  return (
    <ol className="space-y-3">
      {rows.map((r, i) => (
        <li key={r.name ?? `blank-${i}`} className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-2">
          <span className={`text-[11px] font-semibold tabular-nums leading-5 ${muted}`}>{i + 1}</span>
          <div className="min-w-0">
            <div className="flex items-baseline justify-between gap-3 text-[13px]">
              <span className={`truncate ${r.name ? 'font-medium text-gray-800 dark:text-gray-100' : `${muted} italic`}`}>{r.name || 'Not set'}</span>
              <span className="font-semibold tabular-nums whitespace-nowrap text-gray-900 dark:text-gray-100">{main(r)}</span>
            </div>
            <div className="h-1.5 mt-1.5 rounded-full bg-gray-100 dark:bg-white/5">
              <div className="h-1.5 rounded-full bg-emerald-600 dark:bg-emerald-500" style={{ width: `${Math.max((value(r) / max) * 100, 1)}%` }} />
            </div>
            {detail && <p className={`mt-1 text-[11.5px] tabular-nums ${muted} truncate`}>{detail(r)}</p>}
          </div>
        </li>
      ))}
    </ol>
  )
}

// Round the chart's top up to 1, 2, 2.5 or 5 × 10ⁿ so the four gridlines land on clean values.
function niceMax(v) {
  const p = 10 ** Math.floor(Math.log10(v))
  return [1, 2, 2.5, 5, 10].map((f) => f * p).find((n) => n >= v)
}

// A bar with its top corners rounded and its foot square on the baseline.
function barPath(x, top, w, base, r) {
  const h = base - top
  if (h <= 0) return ''
  const rr = Math.min(r, w / 2, h)
  return `M${x},${base}V${top + rr}Q${x},${top} ${x + rr},${top}H${x + w - rr}Q${x + w},${top} ${x + w},${top + rr}V${base}Z`
}

// Booked (bars) vs payments received (dashed line) per month, drawn as SVG.
// Drawn at the box's real width (not scaled), so its text stays 11 px on every screen.
function useWidth(fallback) {
  const ref = useRef(null)
  const [width, setWidth] = useState(fallback)
  useEffect(() => {
    const el = ref.current
    if (!el) return undefined
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(280, Math.round(e.contentRect.width))))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, width]
}

function MonthlyChart({ months }) {
  const [hover, setHover] = useState(null)
  const [box, W] = useWidth(720)
  if (!months?.length) return <p className={`text-[13px] ${muted}`}>No sales in this period</p>
  const H = W < 500 ? 220 : 280, L = 52, B = 26, T = 12
  const plotW = W - L - 8, plotH = H - B - T
  const max = niceMax(Math.max(...months.map((m) => Math.max(m.value, m.collected)), 1))
  const step = plotW / months.length
  const bw = Math.min(32, step * 0.56)
  const y = (v) => T + plotH - (v / max) * plotH
  const x = (i) => L + step * i + step / 2
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => max * f)
  const everyNth = Math.ceil(months.length / Math.max(2, Math.floor(plotW / 56)))
  const line = months.map((m, i) => `${i ? 'L' : 'M'}${x(i)},${y(m.collected)}`).join(' ')
  const h = hover !== null ? months[hover] : null
  // The tooltip sits beside the hovered month, flipping left past the middle.
  const tipLeft = hover !== null ? (x(hover) / W) * 100 : 0

  return (
    <div ref={box} className="relative">
      <svg viewBox={`0 0 ${W} ${H}`} width={W} height={H} className="block max-w-full" role="img"
        aria-label="Monthly sales booked and payments received" onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={L} x2={W - 8} y1={y(t)} y2={y(t)} className={t === 0 ? 'stroke-gray-300 dark:stroke-white/20' : 'stroke-gray-100 dark:stroke-white/[0.06]'} />
            <text x={L - 8} y={y(t) + 4} textAnchor="end" className="fill-gray-400 dark:fill-gray-500 text-[11px] tabular-nums">{fmtShort(t).replace('₹', '')}</text>
          </g>
        ))}
        {hover !== null && (
          <rect x={L + step * hover} y={T} width={step} height={plotH} className="fill-gray-100/70 dark:fill-white/[0.04]" />
        )}
        {months.map((m, i) => (
          <g key={m.month} onMouseEnter={() => setHover(i)}>
            <rect x={L + step * i} y={T} width={step} height={plotH + B} fill="transparent" />
            <path d={barPath(x(i) - bw / 2, y(m.value), bw, T + plotH, 4)}
              className={hover === null || hover === i ? 'fill-emerald-600 dark:fill-emerald-500' : 'fill-emerald-600/45 dark:fill-emerald-500/45'} />
            {i % everyNth === 0 && (
              <text x={x(i)} y={H - 8} textAnchor="middle" className={`text-[11px] ${hover === i ? 'fill-gray-700 dark:fill-gray-200 font-semibold' : 'fill-gray-400 dark:fill-gray-500'}`}>{monthLabel(m.month)}</text>
            )}
          </g>
        ))}
        <path d={line} fill="none" strokeWidth="2" strokeDasharray="5 4" strokeLinejoin="round" className="stroke-orange-600 pointer-events-none" />
        {months.map((m, i) => (
          <circle key={m.month} cx={x(i)} cy={y(m.collected)} r={hover === i ? 5 : 4} strokeWidth="2"
            className="fill-orange-600 stroke-white dark:stroke-[#16201b] pointer-events-none" />
        ))}
      </svg>
      {h && (
        <div
          className="absolute top-1 pointer-events-none text-[12px] bg-white dark:bg-[#0e1512] border border-gray-200 dark:border-white/10 rounded-lg px-3 py-2 shadow-lg min-w-[11rem]"
          style={tipLeft > 55 ? { right: `${100 - tipLeft + 3}%` } : { left: `${tipLeft + 3}%` }}
        >
          <p className="font-semibold text-gray-900 dark:text-gray-100 mb-1">{monthLabel(h.month)}</p>
          <p className="flex items-center justify-between gap-4">
            <span className={`flex items-center gap-1.5 ${muted}`}><span className="w-2 h-2 rounded-sm bg-emerald-600 dark:bg-emerald-500" />Booked</span>
            <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">{fmtINR(h.value)}</span>
          </p>
          <p className="flex items-center justify-between gap-4">
            <span className={`flex items-center gap-1.5 ${muted}`}><span className="w-2 h-2 rounded-full bg-orange-600" />Received</span>
            <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">{fmtINR(h.collected)}</span>
          </p>
          <p className={`mt-1 pt-1 border-t border-gray-100 dark:border-white/10 tabular-nums ${muted}`}>{h.customers} customers · {fmtNum(h.kw)} kW</p>
        </div>
      )}
    </div>
  )
}

// Where the period's jobs stand: one segmented bar, then the counts.
function StageBar({ stages, total }) {
  if (!total) return <p className={`text-[13px] ${muted}`}>No sales in this period</p>
  return (
    <>
      <div className="flex h-3 rounded-full overflow-hidden gap-0.5 bg-white dark:bg-[#16201b]">
        {STAGES.filter((s) => stages[s.key]).map((s) => (
          <div key={s.key} className={`${s.fill} first:rounded-l-full last:rounded-r-full`} style={{ width: `${(stages[s.key] / total) * 100}%` }}
            title={`${s.label}: ${stages[s.key]}`} />
        ))}
      </div>
      <ul className="mt-4 space-y-2 text-[13px]">
        {STAGES.map((s) => (
          <li key={s.key} className="flex items-center gap-2.5">
            <span className={`w-2.5 h-2.5 rounded-sm flex-shrink-0 ${s.fill}`} />
            <span className="flex-1 min-w-0 truncate text-gray-700 dark:text-gray-200">{s.label}</span>
            <span className="tabular-nums font-semibold text-gray-900 dark:text-gray-100">{stages[s.key]}</span>
            <span className={`w-10 text-right tabular-nums text-[12px] ${muted}`}>{pct(stages[s.key], total)}%</span>
          </li>
        ))}
      </ul>
    </>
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

  const filtersOn = Boolean(dealer || district || period !== 'fy')

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <div className="flex items-baseline gap-3 flex-1 min-w-[200px]">
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Sales</h1>
          <p className={`text-[13px] ${muted} truncate`}>
            {data?.period?.from
              ? `${fmtDate(data.period.from)} to ${fmtDate(data.period.to)} · by registered date`
              : 'By registered date'}
          </p>
        </div>
        <button
          onClick={() => load(true)}
          title="Fetch the latest numbers"
          className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors"
        >
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      {/* Filters: period, dealer, district — one bar */}
      <div className={`${card} flex flex-wrap items-center gap-2 px-3 py-2.5 mb-4`}>
        <div role="tablist" aria-label="Period" className="flex flex-wrap gap-0.5 p-0.5 rounded-lg bg-gray-100 dark:bg-white/5">
          {PERIODS.map((p) => (
            <button
              key={p.key}
              role="tab"
              aria-selected={period === p.key}
              onClick={() => setPeriod(p.key)}
              className={`h-8 px-3 rounded-md text-[13px] font-medium transition-colors ${period === p.key
                ? 'bg-white dark:bg-[#16201b] text-gray-900 dark:text-gray-100 shadow-sm ring-1 ring-gray-200 dark:ring-white/10'
                : 'text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100'}`}
            >
              {p.label}
            </button>
          ))}
        </div>
        {period === 'custom' && (
          <span className="flex items-center gap-1.5">
            <CalendarRange className="w-4 h-4 text-gray-400" />
            <input type="date" className={`${control} px-2.5`} value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From" />
            <span className={`text-[12px] ${muted}`}>to</span>
            <input type="date" className={`${control} px-2.5`} value={to} onChange={(e) => setTo(e.target.value)} aria-label="To" />
          </span>
        )}
        <span className="hidden lg:block flex-1" />
        <select className={`${control} pl-2.5 pr-7 flex-1 min-w-0 sm:flex-none sm:max-w-[13rem] ${dealer ? activeTint : ''}`} value={dealer} onChange={(e) => setDealer(e.target.value)} aria-label="Dealer">
          <option value="">All dealers</option>
          {values('dealer', { includeInactive: true }).map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
        <select className={`${control} pl-2.5 pr-7 flex-1 min-w-0 sm:flex-none sm:max-w-[13rem] ${district ? activeTint : ''}`} value={district} onChange={(e) => setDistrict(e.target.value)} aria-label="District">
          <option value="">All districts</option>
          {values('district', { includeInactive: true }).map((v) => <option key={v} value={v}>{v}</option>)}
        </select>
        {filtersOn && (
          <button
            onClick={() => { setDealer(''); setDistrict(''); setPeriod('fy') }}
            className={`text-[13px] font-semibold ${muted} hover:text-gray-900 dark:hover:text-gray-100 px-1`}
            title="Back to this FY, every dealer and district"
          >
            Reset
          </button>
        )}
      </div>

      {error && (
        <div className="flex items-center gap-2 mb-4 text-[13px] text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 rounded-xl px-4 py-3">
          <AlertCircle className="w-4 h-4 flex-shrink-0" /> {error}
        </div>
      )}
      {period === 'custom' && (!from || !to) && !data && (
        <div className={`${card} p-10 text-center text-[13px] ${muted}`}>Choose a from and to date.</div>
      )}

      {data && (
        <div className={`space-y-4 transition-opacity ${loading ? 'opacity-60' : ''}`}>
          {/* Headline figures */}
          <div className={`${card} overflow-hidden`}>
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-px bg-gray-100 dark:bg-white/5">
              <div className="col-span-2 lg:col-span-1">
                <Kpi big label="Sales booked" value={fmtShort(t.sales_value)} sub={fmtINR(t.sales_value)}>
                  <Delta now={t.sales_value} before={prev?.sales_value} label={prevLabel} />
                </Kpi>
              </div>
              <Kpi label="Customers" value={fmtNum(t.customers)}
                sub={t.customers ? `avg ${fmtINR(Math.round(t.sales_value / t.customers))}` : 'No sales'}>
                <Delta now={t.customers} before={prev?.customers} label={prevLabel} />
              </Kpi>
              <Kpi label="Capacity sold" value={`${fmtNum(t.capacity_kw)} kW`}
                sub={`${t.customers ? `avg ${fmtNum(t.capacity_kw / t.customers)} kW · ` : ''}${fmtNum(t.panels)} panels`} />
              <Kpi label="Received" value={fmtShort(t.received)} sub={`${pct(t.received, t.sales_value)}% of booked`}>
                <div className="mt-2 h-1.5 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden">
                  <div className="h-full rounded-full bg-emerald-500" style={{ width: `${pct(t.received, t.sales_value)}%` }} />
                </div>
              </Kpi>
              <Kpi label="Outstanding" value={fmtShort(t.outstanding)} danger={t.outstanding > 0}
                sub={`from ${t.due_customers} customers${t.no_cost_customers ? ` · ${t.no_cost_customers} without a cost` : ''}`} />
            </div>
          </div>

          <Panel
            title="Sales booked vs payments received"
            note={(
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span className="flex items-center gap-1.5"><span className="w-2.5 h-2.5 rounded-sm bg-emerald-600 dark:bg-emerald-500" />Booked (registered month)</span>
                <span className="flex items-center gap-1.5"><span className="w-4 border-t-2 border-dashed border-orange-600" />Received (payment date)</span>
                <span>In period: <b className="font-semibold tabular-nums text-gray-800 dark:text-gray-100">{fmtINR(data.collected)}</b></span>
              </div>
            )}
          >
            <MonthlyChart months={data.months} />
          </Panel>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Panel title="Top dealers" note={`${data.dealers.length} shown`}>
              <BarList rows={data.dealers} value={(r) => r.value} main={(r) => fmtShort(r.value)}
                detail={(r) => (
                  <>
                    {r.customers} customers · {fmtNum(r.kw)} kW
                    {r.outstanding ? <span className="text-red-600 dark:text-red-400"> · due {fmtShort(r.outstanding)}</span> : null}
                  </>
                )} />
            </Panel>
            <Panel title="By district">
              <BarList rows={data.districts} value={(r) => r.value} main={(r) => fmtShort(r.value)}
                detail={(r) => `${r.customers} customers · ${fmtNum(r.kw)} kW`} />
            </Panel>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <Panel title="Where these jobs are" note={`${stageTotal} jobs`}>
              <StageBar stages={data.stages} total={stageTotal} />
            </Panel>
            <Panel title="System sizes">
              <BarList rows={data.sizes.map((s) => ({ ...s, name: s.band }))} value={(r) => r.customers}
                main={(r) => r.customers} detail={(r) => `${fmtNum(r.kw)} kW`} />
            </Panel>
            <Panel title="Bank loans" note={`${t.loan_customers} of ${t.customers} (${pct(t.loan_customers, t.customers)}%)`}>
              <BarList rows={data.banks} value={(r) => r.customers} main={(r) => r.customers} empty="No bank loans" />
            </Panel>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Panel title="Inverter makes">
              <BarList rows={data.inverters} value={(r) => r.customers}
                main={(r) => `${r.customers} · ${pct(r.customers, t.customers)}%`} empty="No inverter makes set" />
            </Panel>
            <Panel title="Panel companies">
              <BarList rows={data.panels} value={(r) => r.panels}
                main={(r) => `${fmtNum(r.panels)} panels`} detail={(r) => `${r.customers} customers`} empty="No panel companies set" />
            </Panel>
          </div>

          <section className={`${card} overflow-hidden`}>
            <div className="flex items-baseline justify-between gap-3 px-4 sm:px-5 pt-4 pb-3">
              <h2 className="text-[14px] font-semibold text-gray-900 dark:text-gray-100">Largest outstanding balances</h2>
              {data.outstanding.length > 0 && <span className={`text-[12px] ${muted}`}>Top {data.outstanding.length}</span>}
            </div>
            {data.outstanding.length === 0 ? (
              <p className={`px-4 sm:px-5 pb-5 text-[13px] ${muted}`}>Nothing outstanding on these sales.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-[13px]">
                  <thead>
                    <tr className={`text-left text-[11px] uppercase tracking-wide ${muted} bg-gray-50 dark:bg-white/[0.03] border-y border-gray-100 dark:border-white/5`}>
                      <th className="py-2 pl-4 sm:pl-5 pr-3 font-semibold">Customer</th>
                      <th className="py-2 pr-3 font-semibold">Dealer</th>
                      <th className="py-2 pr-3 font-semibold text-right">Cost</th>
                      <th className="py-2 pr-3 font-semibold text-right min-w-[9rem]">Received</th>
                      <th className="py-2 pr-4 sm:pr-5 font-semibold text-right">Due</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                    {data.outstanding.map((r) => (
                      <tr key={r.id} className="hover:bg-gray-50/70 dark:hover:bg-white/[0.02]">
                        <td className="py-2.5 pl-4 sm:pl-5 pr-3">
                          <span className="font-medium text-gray-900 dark:text-gray-100">{r.name}</span>
                          {r.kw ? <span className={muted}> · {fmtNum(r.kw)} kW</span> : null}
                        </td>
                        <td className={`py-2.5 pr-3 ${muted} whitespace-nowrap`}>{r.dealer || '—'}</td>
                        <td className="py-2.5 pr-3 text-right tabular-nums text-gray-700 dark:text-gray-300 whitespace-nowrap">{fmtINR(r.cost)}</td>
                        <td className="py-2.5 pr-3 text-right tabular-nums text-gray-700 dark:text-gray-300 whitespace-nowrap">
                          {fmtINR(r.received)} <span className={`text-[11.5px] ${muted}`}>{pct(r.received, r.cost)}%</span>
                        </td>
                        <td className="py-2.5 pr-4 sm:pr-5 text-right tabular-nums font-semibold text-red-600 dark:text-red-400 whitespace-nowrap">{fmtINR(r.due)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
