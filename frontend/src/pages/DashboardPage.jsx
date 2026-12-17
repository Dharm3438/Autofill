import { useState, useEffect, useMemo, useRef } from 'react'
import { useNavigate, Link } from 'react-router-dom'
import { UserPlus, Receipt, FileText, ArrowRight, ArrowUpRight, ArrowDownRight } from 'lucide-react'
import { useAuth } from '../context/AuthContext'
import { getInstallationOverview } from '../api/installations'
import { getSalesSummary } from '../api/sales'
import { getActivity } from '../api/activity'
import PaymentReceiptModal from '../components/PaymentReceiptModal'
import { PERM, CUSTOMERS_VIEW } from '../utils/access'
import { fmtINR } from '../utils/format'

// Everything here counts "new" customers not on hold, like Sales, Request
// payments and the Installations default. Each block shows only for someone
// whose role can read its data (the server refuses the rest anyway).

const PERIODS = [
  { key: 'month', label: 'This month', prev: 'same days last month' },
  { key: 'quarter', label: 'Quarter', prev: 'same stretch last quarter' },
  { key: 'fy', label: 'This FY', prev: 'same stretch last FY' },
]

const card = 'bg-white dark:bg-[#16201b] rounded-xl border border-gray-200 dark:border-white/10'
const muted = 'text-gray-500 dark:text-gray-400'

// ₹ in lakh / crore for tiles and charts: 1842500 -> "₹18.4 L".
function fmtLakh(n) {
  const v = Number(n) || 0
  if (Math.abs(v) >= 1e7) return `₹${(v / 1e7).toFixed(2)} Cr`
  if (Math.abs(v) >= 1e5) return `₹${(v / 1e5).toFixed(1)} L`
  return fmtINR(v)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const monthLabel = (ym) => MONTHS[Number(String(ym).slice(5, 7)) - 1] || ym

function greeting() {
  const h = new Date().getHours()
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'
}

const todayText = () => new Date().toLocaleDateString('en-IN', {
  weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
})

// Change against the previous stretch, as a small ▲/▼ line.
function Delta({ now, before, suffix }) {
  if (before === undefined || before === null) return <span className={muted}>&nbsp;</span>
  if (!before) return <span className={muted}>{before === 0 && now === 0 ? 'None yet' : `vs 0 ${suffix}`}</span>
  const pct = Math.round(((now - before) / before) * 100)
  const up = pct >= 0
  const Icon = up ? ArrowUpRight : ArrowDownRight
  return (
    <span className={`inline-flex items-center gap-0.5 ${up ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-600 dark:text-red-400'}`}>
      <Icon className="w-3.5 h-3.5" />{Math.abs(pct)}% <span className={`ml-1 ${muted}`}>vs {suffix}</span>
    </span>
  )
}

function Tile({ label, value, note, onClick }) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag onClick={onClick} className={`${card} px-4 py-3.5 text-left ${onClick ? 'hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors' : ''}`}>
      <p className={`text-[13px] font-medium ${muted}`}>{label}</p>
      <p className="mt-1 text-2xl font-bold tracking-tight text-gray-900 dark:text-gray-100 tabular-nums">{value ?? '—'}</p>
      <p className="mt-0.5 text-xs truncate">{note}</p>
    </Tag>
  )
}

function Section({ title, sub, action, className = '', children }) {
  return (
    <section className={`${card} p-4 sm:p-5 ${className}`}>
      <div className="flex items-baseline gap-3 mb-3">
        <h2 className="text-[15px] font-semibold text-gray-900 dark:text-gray-100">{title}</h2>
        {sub && <span className={`text-xs ${muted} truncate`}>{sub}</span>}
        {action && <span className="ml-auto flex-shrink-0">{action}</span>}
      </div>
      {children}
    </section>
  )
}

function MoreLink({ to, children }) {
  return (
    <Link to={to} className="inline-flex items-center gap-1 text-[13px] font-semibold text-[#1a3a2a] dark:text-emerald-400 hover:underline">
      {children}<ArrowRight className="w-3.5 h-3.5" />
    </Link>
  )
}

export default function DashboardPage() {
  const navigate = useNavigate()
  const { user, can } = useAuth()
  const canInstall = can(PERM.INSTALLATIONS_READ)
  const canSales = can(PERM.SALES_VIEW)
  const canPayments = can(PERM.PAYMENTS_MANAGE)
  const canHold = can(PERM.CUSTOMERS_HOLD)
  const canActivity = can(PERM.ACTIVITY_VIEW)

  const [period, setPeriod] = useState('month')
  const [overview, setOverview] = useState(null)     // { summary, steps }
  const [counts, setCounts] = useState({})           // missing / no_cost / on_hold
  const [sales, setSales] = useState({})             // period key -> summary
  const [activity, setActivity] = useState(null)
  const [showReceipts, setShowReceipts] = useState(false)

  // Installation counts, the step list, and three "needs attention" counts:
  // each one small aggregation (rows=false), no customer rows.
  useEffect(() => {
    if (!canInstall) return
    const countOf = (params) => getInstallationOverview({ rows: false, meta: false, ...params })
      .then((res) => res.data.summary?.total_customers ?? 0)
      .catch(() => null)
    getInstallationOverview({ rows: false, category: 'new' })
      .then((res) => setOverview({ summary: res.data.summary, steps: res.data.steps || [] }))
      .catch(() => {})
    Promise.all([
      countOf({ category: 'new', missing: 'any' }),
      canPayments ? countOf({ category: 'new', payment: 'no_cost' }) : null,
      canHold ? countOf({ category: 'on_hold' }) : null,
    ]).then(([missing, noCost, onHold]) => setCounts({ missing, noCost, onHold }))
  }, [canInstall, canPayments, canHold])

  // Sales totals for the chosen period, plus the whole FY for the chart.
  // Answers are kept for the visit, so switching periods back is instant.
  const asked = useRef(new Set())
  useEffect(() => {
    if (!canSales) return
    for (const key of new Set([period, 'fy'])) {
      if (asked.current.has(key)) continue
      asked.current.add(key)
      getSalesSummary({ period: key })
        .then((res) => setSales((s) => ({ ...s, [key]: res.data.data })))
        .catch(() => asked.current.delete(key))
    }
  }, [canSales, period])

  useEffect(() => {
    if (!canActivity) return
    getActivity()
      .then((res) => setActivity(res.data.data))
      .catch(() => {})
  }, [canActivity])

  const s = overview?.summary
  const now = sales[period]
  const fy = sales.fy
  const periodInfo = PERIODS.find((p) => p.key === period)

  // Progress by step: how many new customers have each step done.
  const stepRows = useMemo(() => {
    if (!s) return []
    const total = s.total_customers || 0
    return overview.steps.map((st) => {
      const pending = s.per_step_pending?.[st.key] ?? 0
      const done = total - pending
      return { key: st.key, label: st.label, pending, done, pct: total ? Math.round((done / total) * 100) : 0 }
    })
  }, [overview, s])

  const recent = useMemo(() => (activity?.entries || [])
    .filter((e) => e.category !== 'login')
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 7), [activity])

  const attention = [
    canInstall && { label: 'Customer details missing', count: counts.missing, to: '/installations', tone: 'amber' },
    canPayments && { label: 'System cost not set', count: counts.noCost, to: '/payments', tone: 'amber' },
    canInstall && { label: 'Work not started yet', count: s?.not_started, to: '/installations', tone: 'gray' },
    canPayments && now && { label: `Customers with balance due · ${periodInfo.label.toLowerCase()}`, count: now.totals.due_customers, to: '/payments', tone: 'blue' },
    canHold && { label: 'On hold', count: counts.onHold, to: '/installations', tone: 'gray' },
  ].filter(Boolean)

  const TONE = {
    amber: 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300',
    blue: 'bg-blue-50 text-blue-700 dark:bg-blue-500/10 dark:text-blue-300',
    gray: 'bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-300',
  }
  const DOT = { amber: 'bg-amber-500', blue: 'bg-blue-500', gray: 'bg-gray-400' }

  const months = fy?.months || []
  const maxMonth = Math.max(1, ...months.map((m) => m.customers))

  const STAGES = [
    ['not_started', 'Not started', 'bg-gray-300 dark:bg-white/20'],
    ['in_progress', 'In progress', 'bg-amber-500'],
    ['installed', 'Installed', 'bg-sky-500'],
    ['net_meter', 'Net meter', 'bg-emerald-500'],
    ['subsidy', 'Subsidy received', 'bg-[#1a3a2a] dark:bg-emerald-300'],
  ]
  const stageTotal = now ? STAGES.reduce((n, [k]) => n + (now.stages?.[k] || 0), 0) : 0

  const actionBtn = 'inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold transition-colors'
  const secondary = `${actionBtn} bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40`

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-5 sm:py-6 space-y-4 max-w-[1800px]">
      {/* Header: greeting, period, quick actions */}
      <div className="flex flex-wrap items-end gap-x-4 gap-y-3">
        <div className="flex-1 min-w-[220px]">
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">
            {greeting()}, {(user?.name || 'there').split(' ')[0]}
          </h1>
          <p className={`text-[13px] ${muted}`}>{todayText()} · new customers, not on hold</p>
        </div>
        {canSales && (
          <div role="group" aria-label="Period" className="flex p-0.5 rounded-lg bg-gray-200/70 dark:bg-white/10">
            {PERIODS.map((p) => (
              <button
                key={p.key}
                onClick={() => setPeriod(p.key)}
                aria-pressed={period === p.key}
                className={`h-8 px-3 rounded-md text-[13px] font-semibold transition-colors ${period === p.key
                  ? 'bg-white dark:bg-[#16201b] text-gray-900 dark:text-gray-100 shadow-sm'
                  : 'text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white'}`}
              >
                {p.label}
              </button>
            ))}
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          {canPayments && (
            <button onClick={() => setShowReceipts(true)} className={secondary}><Receipt className="w-4 h-4" />Payment receipt</button>
          )}
          {can(PERM.QUOTATIONS_MANAGE) && (
            <button onClick={() => navigate('/quotations')} className={secondary}><FileText className="w-4 h-4" />New quotation</button>
          )}
          {can(PERM.CUSTOMERS_CREATE) && (
            <button onClick={() => navigate('/customers?add=1')} className={`${actionBtn} bg-[#1a3a2a] text-white hover:bg-[#2d5a3d]`}>
              <UserPlus className="w-4 h-4" />Add customer
            </button>
          )}
        </div>
      </div>

      {/* Headline numbers */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
        {canSales && <>
          <Tile label={`Registered · ${periodInfo.label.toLowerCase()}`} value={now?.totals.customers}
            note={now && <Delta now={now.totals.customers} before={now.previous?.customers} suffix={periodInfo.prev} />} />
          <Tile label="Sale value" value={now && fmtLakh(now.totals.sales_value)}
            note={now && <Delta now={now.totals.sales_value} before={now.previous?.sales_value} suffix={periodInfo.prev} />} />
          <Tile label="Collected" value={now && fmtLakh(now.collected)}
            note={<span className={muted}>payments dated {periodInfo.label.toLowerCase()}</span>} />
        </>}
        {canInstall && <>
          <Tile label="Installations in progress" value={s?.in_progress} onClick={() => navigate('/installations')}
            note={<span className={muted}>{s ? `${s.not_started} not started · ${s.rts_subsidy ?? 0} at RTS & subsidy` : ' '}</span>} />
          <Tile label="Completed" value={s?.completed} onClick={() => navigate('/installations')}
            note={<span className={muted}>{s ? `of ${s.total_customers} new customers` : ' '}</span>} />
        </>}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-3 gap-4">
        {/* Progress by step */}
        {canInstall && (
          <Section
            className="xl:col-span-2"
            title="Installation progress by step"
            sub={s ? `${s.total_customers} new customers` : ''}
            action={<MoreLink to="/installations">Installations</MoreLink>}
          >
            {!s ? <Loading rows={8} /> : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-1">
                {stepRows.map((r) => (
                  <Link key={r.key} to="/installations" className="group flex items-center gap-3 py-1.5 rounded-md">
                    <span className="w-36 sm:w-44 flex-shrink-0 text-[13px] text-gray-700 dark:text-gray-200 truncate group-hover:text-[#1a3a2a] dark:group-hover:text-emerald-300">{r.label}</span>
                    <span className="flex-1 h-2 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden">
                      <span className="block h-full rounded-full bg-[#1a3a2a] dark:bg-emerald-400" style={{ width: `${r.pct}%` }} />
                    </span>
                    <span className="w-20 sm:w-24 flex-shrink-0 text-right text-xs tabular-nums">
                      <b className="text-gray-900 dark:text-gray-100">{r.pending}</b> <span className={muted}>to do</span>
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </Section>
        )}

        {/* Needs attention */}
        {attention.length > 0 && (
          <Section title="Needs attention">
            <ul className="-mx-2">
              {attention.map((a) => (
                <li key={a.label}>
                  <Link to={a.to} className="flex items-center gap-3 px-2 py-2.5 rounded-lg hover:bg-gray-50 dark:hover:bg-white/5">
                    <span className={`w-2 h-2 rounded-full flex-shrink-0 ${DOT[a.tone]}`} />
                    <span className="flex-1 text-[13px] text-gray-800 dark:text-gray-200">{a.label}</span>
                    <span className={`min-w-[2rem] text-center text-xs font-bold px-2 py-0.5 rounded-full tabular-nums ${TONE[a.tone]}`}>
                      {a.count ?? '…'}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {/* Month by month (FY) */}
        {canSales && (
          <Section
            className="xl:col-span-2"
            title="Registrations by month"
            sub="this financial year · ₹ = payments collected that month"
            action={<MoreLink to="/sales">Sales</MoreLink>}
          >
            {!fy ? <Loading rows={5} /> : (
              <div className="flex items-end gap-1.5 sm:gap-3 h-48 pt-4">
                {months.map((m) => (
                  <div key={m.month} className="flex-1 min-w-0 h-full flex flex-col items-center justify-end gap-1">
                    <span className="text-xs font-semibold tabular-nums text-gray-800 dark:text-gray-100">{m.customers || ''}</span>
                    <div
                      title={`${m.customers} registered · ${fmtINR(m.collected)} collected`}
                      className="w-full max-w-[44px] rounded-t-md bg-[#1a3a2a] dark:bg-emerald-400/80"
                      style={{ height: `${Math.max(2, (m.customers / maxMonth) * 120)}px` }}
                    />
                    <span className={`text-xs ${muted}`}>{monthLabel(m.month)}</span>
                    <span className="text-[11px] tabular-nums text-emerald-700 dark:text-emerald-400 truncate max-w-full">{m.collected ? fmtLakh(m.collected) : '—'}</span>
                  </div>
                ))}
              </div>
            )}
          </Section>
        )}

        {/* Money for the period's sales */}
        {canSales && (
          <Section
            title="Money"
            sub={`sales registered ${periodInfo.label.toLowerCase()}`}
            action={canPayments && <MoreLink to="/payments">Request</MoreLink>}
          >
            {!now ? <Loading rows={4} /> : (() => {
              const t = now.totals
              const pct = t.sales_value ? Math.min(100, Math.round((t.received / t.sales_value) * 100)) : 0
              return (
                <div className="space-y-3">
                  <div>
                    <p className="text-[26px] font-bold tracking-tight tabular-nums text-gray-900 dark:text-gray-100">{fmtINR(t.outstanding)}</p>
                    <p className={`text-xs ${muted}`}>still to collect from {t.due_customers} customers</p>
                  </div>
                  <div className="h-2 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden">
                    <span className="block h-full bg-emerald-500" style={{ width: `${pct}%` }} />
                  </div>
                  <Row label="Sale value" value={fmtINR(t.sales_value)} />
                  <Row label={`Received (${pct}%)`} value={fmtINR(t.received)} />
                  <Row label="Cost not set" value={`${t.no_cost_customers} customers`} />
                  <Row label="Solar capacity" value={`${t.capacity_kw} kW`} />
                </div>
              )
            })()}
          </Section>
        )}

        {/* Recent activity */}
        {canActivity && (
          <Section
            className="xl:col-span-2"
            title="Today's activity"
            sub={activity ? `${activity.entries?.filter((e) => e.category !== 'login').length || 0} changes so far` : ''}
            action={<MoreLink to="/activity">All activity</MoreLink>}
          >
            {!activity ? <Loading rows={5} /> : recent.length === 0 ? (
              <p className={`text-sm ${muted} py-6 text-center`}>Nobody has changed anything yet today.</p>
            ) : (
              <ul className="divide-y divide-gray-100 dark:divide-white/10">
                {recent.map((e, i) => (
                  <li key={`${e.at}-${i}`} className="flex items-center gap-3 py-2.5">
                    <span className="w-8 h-8 rounded-full bg-[#1a3a2a]/10 dark:bg-emerald-500/15 text-[#1a3a2a] dark:text-emerald-300 flex items-center justify-center text-xs font-bold flex-shrink-0">
                      {(e.who || '?')[0].toUpperCase()}
                    </span>
                    <p className="flex-1 min-w-0 text-[13px] text-gray-700 dark:text-gray-200 truncate">
                      <b className="font-semibold text-gray-900 dark:text-gray-100">{e.who}</b> {e.verb}{' '}
                      {e.subject && <b className="font-semibold text-[#1a3a2a] dark:text-emerald-300">{e.subject}</b>}
                    </p>
                    <span className={`text-xs tabular-nums flex-shrink-0 ${muted}`}>{e.time}</span>
                  </li>
                ))}
              </ul>
            )}
          </Section>
        )}

        {/* Where this period's sales are */}
        {canSales && (
          <Section title="Work stage" sub={`sales registered ${periodInfo.label.toLowerCase()}`}>
            {!now ? <Loading rows={4} /> : (
              <div className="space-y-3">
                <div className="flex h-2.5 rounded-full overflow-hidden bg-gray-100 dark:bg-white/10">
                  {STAGES.map(([k, , color]) => (now.stages?.[k] ? (
                    <span key={k} className={color} style={{ flex: now.stages[k] }} />
                  ) : null))}
                </div>
                {STAGES.map(([k, label, color]) => (
                  <div key={k} className="flex items-center gap-2.5 text-[13px]">
                    <span className={`w-2.5 h-2.5 rounded-sm ${color}`} />
                    <span className="flex-1 text-gray-700 dark:text-gray-200">{label}</span>
                    <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">{now.stages?.[k] || 0}</span>
                    <span className={`w-10 text-right text-xs tabular-nums ${muted}`}>
                      {stageTotal ? `${Math.round(((now.stages?.[k] || 0) / stageTotal) * 100)}%` : ''}
                    </span>
                  </div>
                ))}
                {now.dealers?.length > 0 && (
                  <div className="pt-3 mt-1 border-t border-gray-100 dark:border-white/10">
                    <p className={`text-xs font-semibold uppercase tracking-wider mb-2 ${muted}`}>Top dealers</p>
                    {now.dealers.slice(0, 4).map((d) => (
                      <div key={d.name || 'none'} className="flex items-center gap-2 py-1 text-[13px]">
                        <span className="flex-1 truncate text-gray-700 dark:text-gray-200">{d.name || 'No dealer'}</span>
                        <span className={`tabular-nums ${muted}`}>{d.customers}</span>
                        <span className="w-20 text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100">{fmtLakh(d.value)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Section>
        )}
      </div>

      {!canInstall && !canSales && can(CUSTOMERS_VIEW) && (
        <div className={`${card} p-6 text-sm ${muted}`}>
          <MoreLink to="/customers">Go to customers</MoreLink>
        </div>
      )}

      {showReceipts && <PaymentReceiptModal onClose={() => setShowReceipts(false)} />}
    </div>
  )
}

function Row({ label, value }) {
  return (
    <div className="flex items-center justify-between text-[13px]">
      <span className={muted}>{label}</span>
      <span className="font-semibold tabular-nums text-gray-900 dark:text-gray-100">{value}</span>
    </div>
  )
}

function Loading({ rows }) {
  return (
    <div className="space-y-2.5 animate-pulse" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-3.5 rounded bg-gray-100 dark:bg-white/10" style={{ width: `${90 - ((i * 13) % 40)}%` }} />
      ))}
    </div>
  )
}
