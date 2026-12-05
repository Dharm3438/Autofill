import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  HandCoins, RefreshCw, ChevronDown, ChevronRight, Phone, ExternalLink, MessageCircle,
  Copy, X, Construction, SunMedium, Landmark, AlertCircle, IndianRupee, Save, Check, Search,
  Clock3, CheckCircle2,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { getPaymentsDue } from '../api/payments'
import { updateCustomer } from '../api/customers'
import { useCatalog } from '../context/CatalogContext'
import ComboBox from '../components/ComboBox'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR, fmtDate } from '../utils/format'
import { searchWords, searchPlan, matchesWords } from '../utils/search'
import InstallationModal from '../components/InstallationModal'

// Admin Request payments page. The server (GET /api/payments/due) decides who
// owes what in which stage; this page groups by dealer, filters, and builds the
// WhatsApp message for a dealer.

const STAGES = [
  {
    key: 'before_panels', n: 1, label: 'Structure done, pay to start panels', short: 'Before panels',
    heading: 'Payment needed to start panel installation', since: 'structure',
    Icon: Construction,
    tag: 'bg-sky-50 dark:bg-sky-500/10 text-sky-700 dark:text-sky-300 border-sky-200 dark:border-sky-500/30',
  },
  {
    key: 'installed', n: 2, label: 'Panels installed, own share due', short: 'Installed',
    heading: 'Installation done, payment pending', since: 'installed',
    Icon: SunMedium,
    tag: 'bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/30',
  },
  {
    // Subsidy Received ticked, or panels in with the own share paid and only the
    // subsidy part left (subsidyPending: nobody has ticked Subsidy Received yet).
    key: 'balance', n: 3, label: 'Subsidy / balance due', short: 'Balance',
    heading: 'Balance pending (subsidy amount)', since: 'subsidy',
    Icon: Landmark,
    tag: 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-500/30',
  },
]
// The five cards: every customer is in exactly one (the server's `stage`), so a
// month's cards add up to that month's registrations. Only stages 1–3 owe money
// now and go into the dealer message.
const NOT_STARTED = {
  key: 'not_started', n: 0, label: 'Not started', short: 'Not started',
  Icon: Clock3, mark: '–',
  tag: 'bg-gray-50 dark:bg-white/5 text-gray-600 dark:text-gray-300 border-gray-200 dark:border-white/15',
}
const PAID_UP = {
  key: 'paid_up', n: 4, label: 'Paid up for now', short: 'Paid up',
  Icon: CheckCircle2, mark: '✓',
  tag: 'bg-teal-50 dark:bg-teal-500/10 text-teal-700 dark:text-teal-300 border-teal-200 dark:border-teal-500/30',
}
const CARDS = [NOT_STARTED, ...STAGES, PAID_UP]
// Not a card of its own: customers (in any card) without a system cost.
const NO_COST = 'no_cost'
const NO_COST_TAG = 'bg-rose-50 dark:bg-rose-500/10 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-500/30'
const WORK_LABEL = { not_started: 'Not started', structure: 'Structure done', panels: 'Panels installed', subsidy: 'Subsidy received' }
const STAGE = Object.fromEntries(CARDS.map((s) => [s.key, s]))
const CARD_HELP = {
  not_started: 'No work ticked yet (no structure, wiring, panels or subsidy). Nothing is asked for yet; advance payments show here.',
  before_panels: 'Structure done: their own share (cost − subsidy) is needed to start the panels.',
  installed: 'Panels installed and their own share is not fully paid yet.',
  balance: 'Subsidy received, or own share paid and the subsidy part still owed.',
  paid_up: 'Work started and nothing is owed right now (fully paid, or own share paid before the panels).',
}
const SINCE_FOR_WORK = { structure: 'structure', panels: 'installed', subsidy: 'subsidy' }
const isMoneyStage = (key) => STAGES.some((s) => s.key === key)
const cardMark = (s) => s.mark || s.n

// Totals of a set of rows, for tracking a month: sale value, received, balance
// (of customers with a cost) and what is due now.
function monthSummary(rows) {
  const s = { count: rows.length, value: 0, received: 0, balance: 0, due: 0, noCost: 0 }
  for (const c of rows) {
    s.received += c.received
    s.due += c.due
    if (c.cost_set) { s.value += c.total; s.balance += c.balance } else s.noCost += 1
  }
  return s
}
const NO_DEALER = '__none__'
const dealerKey = (name) => name ?? NO_DEALER

const card = 'bg-white dark:bg-[#16201b] rounded-2xl border border-gray-200 dark:border-white/10 shadow-sm'
const muted = 'text-gray-500 dark:text-gray-400'
const select = 'px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const monthLabel = (ym) => `${MONTHS[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`
const PERIOD_KEY = 'payments.period'
// The page lists new customers only (registered from 1 April 2026), so the
// month filter runs from April 2026 to the current month.
const FIRST_MONTH = '2026-04'
function monthsSinceStart() {
  const now = new Date()
  const last = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
  const out = []
  let [y, m] = FIRST_MONTH.split('-').map(Number)
  for (;;) {
    const ym = `${y}-${String(m).padStart(2, '0')}`
    if (ym > last) break
    out.push(ym)
    m += 1
    if (m > 12) { m = 1; y += 1 }
  }
  return out.reverse()   // newest first
}

// Registered-date filter: '' = every month, 'YYYY-MM' = that month, 'custom' = from/to.
function inPeriod(c, period, from, to) {
  if (!period) return true
  const d = c.registered || ''
  if (period === 'custom') return (!from || d >= from) && (!to || (d && d <= to))
  return d.slice(0, 7) === period
}

// The search box looks in these (same fields as the Customers / Today search,
// plus the dealer's name).
const searchable = (c) => [c.name, c.phone, c.consumer_no, c.subsidy_app_no, c.app_no, c.dealer]

// Small green tick before the name of a customer whose Subsidy Received step is
// ticked (same colours as a done circle on the Installations page). In the
// balance stage that's everyone except the panels-done, subsidy-pending ones.
function SubsidyTick() {
  return (
    <span
      title="Subsidy received"
      aria-label="Subsidy received"
      className="inline-flex items-center justify-center w-4 h-4 mr-1.5 align-[-2px] rounded-full flex-shrink-0 bg-emerald-100 text-emerald-700 border border-emerald-300 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30"
    >
      <Check className="w-2.5 h-2.5" strokeWidth={3.5} />
    </span>
  )
}

function waNumber(phone) {
  const d = (phone || '').replace(/\D/g, '')
  return d.length === 10 ? `91${d}` : d
}

// One WhatsApp message for a dealer: customers grouped by stage, then a total.
function dealerMessage(dealer, customers) {
  const lines = [`Namaste ${dealer || 'Sir'},`, '']
  let total = 0
  for (const s of STAGES) {
    const rows = customers.filter((c) => c.stage === s.key)
    if (!rows.length) continue
    lines.push(`*${s.heading}*`)
    rows.forEach((c, i) => {
      const bits = [c.name]
      if (c.phone) bits.push(`(${c.phone})`)
      const kw = c.kw ? ` ${c.kw} kW` : ''
      const pending = c.subsidy_pending ? ' (subsidy pending)' : ''
      lines.push(`${i + 1}. ${bits.join(' ')}${kw}: ${fmtINR(c.due)}${pending}`)
      total += c.due
    })
    lines.push('')
  }
  lines.push(`Total: ${fmtINR(total)}`)
  lines.push('Kindly arrange the payments. Thank you.')
  return lines.join('\n')
}

export default function PaymentsPage() {
  const { can } = useAuth()
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [stage, setStage] = useState('')          // '' = all stages
  const [dealer, setDealer] = useState('')        // '' = all dealers, else dealerKey
  const [open, setOpen] = useState({})            // dealerKey -> expanded
  const [messageFor, setMessageFor] = useState(null)  // dealerKey with the message panel open
  const [manageCustomer, setManageCustomer] = useState(null)
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')         // `search`, once typing pauses
  // Registered month / custom range, remembered on this device.
  const [period, setPeriod] = useState(() => {
    const none = { period: '', from: '', to: '' }
    try {
      const p = JSON.parse(localStorage.getItem(PERIOD_KEY)) || none
      // A month remembered from before April 2026 isn't offered any more.
      return /^\d{4}-\d{2}$/.test(p.period) && p.period < FIRST_MONTH ? none : p
    } catch { return none }
  })
  const setPeriodPart = (part) => setPeriod((p) => {
    const next = { ...p, ...part }
    try { localStorage.setItem(PERIOD_KEY, JSON.stringify(next)) } catch { /* private mode */ }
    return next
  })

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await getPaymentsDue()
      setData(res.data.data)
    } catch {
      toast.error('Failed to load payments')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    const t = setTimeout(() => setQuery(search), 150)
    return () => clearTimeout(t)
  }, [search])
  // Every new customer not on hold, each in one card (c.stage).
  const allCustomers = useMemo(() => data?.customers || [], [data])
  // Words found nowhere on the page are matched loosely (misspelt names).
  const words = useMemo(
    () => searchPlan(searchWords(query), allCustomers.map(searchable)),
    [query, allCustomers],
  )
  const searching = words.length > 0
  const clearSearch = () => { setSearch(''); setQuery('') }
  // April 2026 → this month, newest first, with how many customers registered in each.
  const monthOptions = useMemo(() => {
    const m = new Map(monthsSinceStart().map((ym) => [ym, 0]))
    for (const c of allCustomers) {
      const ym = (c.registered || '').slice(0, 7)
      if (m.has(ym)) m.set(ym, m.get(ym) + 1)
    }
    return [...m.entries()]
  }, [allCustomers])
  // A search looks at every month (like the Customers page's search ignores
  // the category); otherwise the month / date range applies.
  const keep = useCallback(
    (c) => (searching ? matchesWords(words, searchable(c)) : inPeriod(c, period.period, period.from, period.to)),
    [searching, words, period],
  )
  const customers = useMemo(() => allCustomers.filter(keep), [allCustomers, keep])
  // "System cost not set" cuts across the cards: started or not.
  const noCost = useMemo(() => customers.filter((c) => !c.cost_set), [customers])
  const shownNoCost = noCost.filter((c) => !dealer || dealerKey(c.dealer) === dealer)
  // Card totals and dealers follow the month filter (or the search).
  const stageTotals = useMemo(() => {
    const t = Object.fromEntries(CARDS.map((s) => [s.key, { due: 0, count: 0, received: 0, balance: 0 }]))
    for (const c of customers) {
      const x = t[c.stage]
      if (!x) continue
      x.due += c.due; x.count += 1; x.received += c.received; x.balance += c.balance || 0
    }
    return t
  }, [customers])
  const totalDue = customers.reduce((a, c) => a + c.due, 0)
  const owingCount = customers.filter((c) => c.due > 0).length
  const dealers = useMemo(() => {
    const keys = new Set(customers.map((c) => dealerKey(c.dealer)))
    return (data?.dealers || []).filter((d) => keys.has(dealerKey(d.dealer)))
  }, [data, customers])

  // Customers grouped by dealer, after the card filter.
  const byDealer = useMemo(() => {
    const m = new Map()
    for (const c of customers) {
      if (stage && c.stage !== stage) continue
      const k = dealerKey(c.dealer)
      if (!m.has(k)) m.set(k, [])
      m.get(k).push(c)
    }
    return m
  }, [customers, stage])

  const shownDealers = dealers.filter((d) => {
    const k = dealerKey(d.dealer)
    return byDealer.has(k) && (!dealer || dealer === k)
  })
  // Month tracking for what is shown (card + dealer filters).
  const shownRows = shownDealers.flatMap((d) => byDealer.get(dealerKey(d.dealer)))
  const summary = monthSummary(shownRows)

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-[#0e1512]">
      <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100 flex items-center gap-2">
              <HandCoins className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-400" /> Request payments
            </h1>
            <p className={`text-xs mt-0.5 ${muted}`}>
              {data
                ? `${customers.length} customers · ${owingCount} owe now · ${dealers.length} dealers · ${fmtINR(totalDue)} to collect${searching || period.period ? ` (of ${fmtINR(data.total_due)} in all)` : ''}`
                : 'Loading…'}
            </p>
          </div>
          <div className="flex items-center gap-2 w-full sm:w-auto">
            <div className="relative flex-1 sm:w-72">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 dark:text-gray-500 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape') clearSearch() }}
                placeholder="Search name, phone, consumer no, dealer…"
                aria-label="Search customers"
                className={`${select} w-full pl-9 pr-8 ${searching ? 'ring-2 ring-[#1a3a2a]/25 dark:ring-emerald-500/30' : ''}`}
              />
              {search && (
                <button
                  onClick={clearSearch}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                  aria-label="Clear search" title="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <button onClick={load} className={`${select} inline-flex items-center gap-1.5 flex-shrink-0`} title="Fetch the latest numbers">
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
        </div>

        {/* The five cards (every customer is in one) + Cost not set — click to filter */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 sm:gap-3">
          {CARDS.map((s) => {
            const t = stageTotals[s.key]
            const active = stage === s.key
            const money = isMoneyStage(s.key)
            return (
              <button
                key={s.key}
                onClick={() => setStage(active ? '' : s.key)}
                className={`${card} p-3 sm:p-4 text-left min-w-0 transition-colors ${active ? 'ring-2 ring-[#1a3a2a] dark:ring-emerald-500' : 'hover:border-gray-300 dark:hover:border-white/20'}`}
                title={CARD_HELP[s.key]}
              >
                <div className={`flex items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs ${muted}`}>
                  <span className={`inline-flex items-center justify-center w-5 h-5 rounded-md border text-[11px] font-bold flex-shrink-0 ${s.tag}`}>{cardMark(s)}</span>
                  <span className="truncate">{s.short}</span>
                </div>
                {money ? (
                  <>
                    <p className="mt-1.5 sm:mt-2 text-sm sm:text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums break-all">{fmtINR(t.due)}</p>
                    <p className={`text-[11px] sm:text-xs ${muted}`}>{t.count} customer{t.count === 1 ? '' : 's'}</p>
                  </>
                ) : (
                  <>
                    <p className="mt-1.5 sm:mt-2 text-sm sm:text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums">
                      {t.count} <span className={`text-xs font-normal ${muted}`}>customer{t.count === 1 ? '' : 's'}</span>
                    </p>
                    <p className={`text-[11px] sm:text-xs ${muted} truncate`}>
                      {s.key === 'not_started' ? `${fmtINR(t.received)} advance` : `${fmtINR(t.balance)} later`}
                    </p>
                  </>
                )}
              </button>
            )
          })}
          <button
            onClick={() => setStage(stage === NO_COST ? '' : NO_COST)}
            className={`${card} p-3 sm:p-4 text-left min-w-0 transition-colors border-rose-200 dark:border-rose-500/30 ${stage === NO_COST ? 'ring-2 ring-rose-500' : 'hover:border-rose-300 dark:hover:border-rose-500/50'}`}
            title="Customers (started or not) with no system cost saved: nothing can be worked out for them. Set the cost to track them."
          >
            <div className={`flex items-center gap-1.5 sm:gap-2 text-[11px] sm:text-xs ${muted}`}>
              <span className={`inline-flex items-center justify-center w-5 h-5 rounded-md border flex-shrink-0 ${NO_COST_TAG}`}>
                <IndianRupee className="w-3 h-3" />
              </span>
              <span className="truncate">Cost not set</span>
            </div>
            <p className="mt-1.5 sm:mt-2 text-sm sm:text-xl font-bold text-rose-600 dark:text-rose-400 tabular-nums">{noCost.length}</p>
            <p className={`text-[11px] sm:text-xs ${muted}`}>customer{noCost.length === 1 ? '' : 's'} to set</p>
          </button>
        </div>

        {/* Filters */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <div className="flex items-center gap-2 overflow-x-auto -mx-4 px-4 sm:mx-0 sm:px-0 pb-1 sm:pb-0">
          <span className={`text-xs flex-shrink-0 ${muted}`}>Stage</span>
          {[{ key: '', short: `All (${customers.length})` }, ...CARDS, { key: NO_COST, short: `Cost not set (${noCost.length})` }].map((s) => (
            <button
              key={s.key || 'all'}
              onClick={() => setStage(s.key)}
              className={`flex-shrink-0 whitespace-nowrap px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors ${
                stage === s.key
                  ? 'bg-[#1a3a2a] border-[#1a3a2a] text-white'
                  : 'border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-white dark:hover:bg-white/5'
              }`}
            >
              {STAGE[s.key] ? `${cardMark(s)} · ${s.short}` : s.short}
            </button>
          ))}
          </div>
          <span className="hidden sm:block flex-1" />
          <select
            className={`${select} w-full sm:w-auto`}
            value={period.period}
            onChange={(e) => setPeriodPart({ period: e.target.value })}
            aria-label="Registered month"
            title={searching ? 'A search looks at every month' : 'Registered date (portal date)'}
            disabled={searching}
          >
            <option value="">All months</option>
            {monthOptions.map(([ym, n]) => <option key={ym} value={ym}>{monthLabel(ym)} ({n})</option>)}
            {period.period && period.period !== 'custom' && !monthOptions.some(([ym]) => ym === period.period) && (
              <option value={period.period}>{monthLabel(period.period)} (0)</option>
            )}
            <option value="custom">Custom dates…</option>
          </select>
          {period.period === 'custom' && !searching && (
            <div className="flex items-center gap-2">
              <input type="date" className={`${select} flex-1 sm:flex-none`} value={period.from} max={period.to || undefined}
                onChange={(e) => setPeriodPart({ from: e.target.value })} aria-label="Registered from" />
              <span className={`text-xs ${muted}`}>to</span>
              <input type="date" className={`${select} flex-1 sm:flex-none`} value={period.to} min={period.from || undefined}
                onChange={(e) => setPeriodPart({ to: e.target.value })} aria-label="Registered to" />
            </div>
          )}
          <select className={`${select} w-full sm:w-auto`} value={dealer} onChange={(e) => setDealer(e.target.value)} aria-label="Dealer">
            <option value="">All dealers</option>
            {dealers.map((d) => (
              <option key={dealerKey(d.dealer)} value={dealerKey(d.dealer)}>{d.dealer || 'No dealer'}</option>
            ))}
          </select>
        </div>

        {/* Dealer list (or, on the 4th card, the customers to set a cost for) */}
        {stage === NO_COST && data ? (
          <NoCostList rows={shownNoCost} searching={searching} onSaved={load} onOpen={(c) => setManageCustomer({ id: c.id, CONSUMER_NAME: c.name })} />
        ) : loading && !data ? (
          <div className="flex justify-center py-16">
            <RefreshCw className="w-6 h-6 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
          </div>
        ) : shownDealers.length === 0 ? (
          <div className={`${card} p-10 text-center text-sm ${muted}`}>
            {searching ? (
              <>
                <p>Nobody here matches “{query.trim()}”{stage ? ' in this stage' : ''}{dealer ? ' for this dealer' : ''}.</p>
                <FoundIn stageTotals={stageTotals} noCost={noCost.length} stage={stage} onPick={(k) => { setStage(k); setDealer('') }} />
                <p className="mt-2 text-xs">
                  Only new customers (registered from 1 April 2026) who are not on hold are on this page.
                </p>
              </>
            ) : (
              <>Nobody{stage ? ` in “${STAGE[stage]?.short}”` : ''}{period.period ? ' registered in this period' : ''}{dealer ? ' for this dealer' : ''}.</>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <MonthSummary s={summary} />
            <div className={`hidden md:flex items-center gap-3 px-4 text-[11px] ${muted}`}>
              <span className="flex-1">Dealer</span>
              {STAGES.map((s) => <span key={s.key} className="w-28 text-right">Stage {s.n}</span>)}
              <span className="w-28 text-right">Due now</span>
              <span className="w-36" />
            </div>
            {shownDealers.map((d) => {
              const k = dealerKey(d.dealer)
              const rows = byDealer.get(k)
              const owing = rows.filter((c) => c.due > 0)
              const total = owing.reduce((a, c) => a + c.due, 0)
              // While searching every dealer with a match opens, so the customer shows.
              const isOpen = open[k] ?? (searching || shownDealers.length === 1)
              return (
                <div key={k} className={`${card} overflow-hidden`}>
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => setOpen((o) => ({ ...o, [k]: !isOpen }))}
                    onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), setOpen((o) => ({ ...o, [k]: !isOpen })))}
                    className="flex flex-wrap md:flex-nowrap items-center gap-x-3 gap-y-2 px-4 py-3 cursor-pointer hover:bg-gray-50 dark:hover:bg-white/[0.03]"
                  >
                    {isOpen ? <ChevronDown className="w-4 h-4 text-gray-400 flex-shrink-0" /> : <ChevronRight className="w-4 h-4 text-gray-400 flex-shrink-0" />}
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-bold text-gray-900 dark:text-gray-100 truncate">{d.dealer || 'No dealer'}</p>
                      <p className={`text-[11px] ${muted}`}>
                        {rows.length} customer{rows.length === 1 ? '' : 's'}
                        {owing.length !== rows.length && ` · ${owing.length} owe now`}
                        {d.dealer && (d.phone ? ` · ${d.phone}` : ' · no mobile saved')}
                      </p>
                      <div className="md:hidden flex flex-wrap gap-1 mt-1">
                        {STAGES.map((s) => {
                          const sub = owing.filter((c) => c.stage === s.key)
                          if (!sub.length) return null
                          return (
                            <span key={s.key} className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-semibold ${s.tag}`}>
                              {s.n} · {fmtINR(sub.reduce((a, c) => a + c.due, 0))}
                            </span>
                          )
                        })}
                      </div>
                    </div>
                    {STAGES.map((s) => {
                      const sub = owing.filter((c) => c.stage === s.key)
                      const amt = sub.reduce((a, c) => a + c.due, 0)
                      return (
                        <div key={s.key} className="hidden md:block w-28 text-right">
                          {sub.length ? (
                            <>
                              <p className="text-sm text-gray-800 dark:text-gray-100">{fmtINR(amt)}</p>
                              <p className={`text-[10px] ${muted}`}>{sub.length}</p>
                            </>
                          ) : <p className="text-sm text-gray-300 dark:text-gray-600">—</p>}
                        </div>
                      )
                    })}
                    <div className="flex-shrink-0 md:w-28 text-right">
                      <p className={`text-sm font-bold tabular-nums ${total ? 'text-red-600 dark:text-red-400' : 'text-gray-300 dark:text-gray-600'}`}>{total ? fmtINR(total) : '—'}</p>
                    </div>
                    <div className="w-full md:w-36 md:flex-shrink-0 text-right">
                      {owing.length > 0 && <button
                        onClick={(e) => { e.stopPropagation(); setMessageFor(messageFor === k ? null : k) }}
                        className="w-full md:w-auto justify-center inline-flex items-center gap-1.5 px-3 py-2 md:py-1.5 text-xs font-semibold rounded-lg border border-emerald-200 dark:border-emerald-500/30 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-500/10"
                      >
                        <MessageCircle className="w-3.5 h-3.5" /> Message dealer
                      </button>}
                    </div>
                  </div>

                  {messageFor === k && owing.length > 0 && (
                    <MessagePanel
                      dealer={d}
                      customers={owing}
                      stageFilter={isMoneyStage(stage) ? stage : ''}
                      onClose={() => setMessageFor(null)}
                    />
                  )}

                  {isOpen && (
                    <ul className="border-t border-gray-100 dark:border-white/10 divide-y divide-gray-100 dark:divide-white/10">
                      {rows
                        .slice()
                        .sort((a, b) => STAGE[a.stage].n - STAGE[b.stage].n || b.due - a.due || a.name.localeCompare(b.name))
                        .map((c) => (
                          <CustomerRow key={c.id} c={c} onOpen={() => setManageCustomer({ id: c.id, CONSUMER_NAME: c.name })} />
                        ))}
                    </ul>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {manageCustomer && (
        <InstallationModal
          customer={manageCustomer}
          canPayments={can(PERM.PAYMENTS_MANAGE)}
          canHold={can(PERM.CUSTOMERS_HOLD)}
          onClose={() => setManageCustomer(null)}
          onChanged={load}
        />
      )}
    </div>
  )
}

// One line of month tracking over what is shown: sale value, received, balance, due now.
function MonthSummary({ s }) {
  const items = [
    ['Customers', s.count],
    ['Sale value', fmtINR(s.value)],
    ['Received', fmtINR(s.received)],
    ['Balance', fmtINR(s.balance)],
    ['Due now', fmtINR(s.due)],
  ]
  return (
    <div className={`${card} px-4 py-3`}>
      <div className="grid grid-cols-2 sm:grid-cols-5 gap-x-4 gap-y-2">
        {items.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <p className={`text-[11px] ${muted}`}>{label}</p>
            <p className={`text-sm font-bold tabular-nums truncate ${label === 'Due now' && s.due ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100'}`}>{value}</p>
          </div>
        ))}
      </div>
      {s.noCost > 0 && (
        <p className="mt-2 text-[11px] text-rose-600 dark:text-rose-400">
          {s.noCost} customer{s.noCost === 1 ? '' : 's'} without a system cost {s.noCost === 1 ? 'is' : 'are'} not in Sale value / Balance.
        </p>
      )}
    </div>
  )
}

// After a search finds nobody in the picked stage: where the matches are.
function FoundIn({ stageTotals, noCost, stage, onPick }) {
  const places = [
    ...CARDS.filter((s) => s.key !== stage && stageTotals[s.key].count).map((s) => ({ key: s.key, label: `${cardMark(s)} · ${s.short}`, n: stageTotals[s.key].count })),
    ...(stage !== NO_COST && noCost ? [{ key: NO_COST, label: 'Cost not set', n: noCost }] : []),
  ]
  if (!places.length) return null
  return (
    <p className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
      <span>Found in:</span>
      {places.map((p) => (
        <button key={p.key} onClick={() => onPick(p.key)} className="px-2 py-1 text-xs font-semibold rounded-lg border border-gray-200 dark:border-white/10 text-[#1a3a2a] dark:text-emerald-300 hover:bg-gray-50 dark:hover:bg-white/5">
          {p.label} ({p.n})
        </button>
      ))}
    </p>
  )
}

function NoCostList({ rows, onSaved, onOpen, searching }) {
  if (!rows.length) {
    return (
      <div className={`${card} p-10 text-center text-sm ${muted}`}>
        {searching ? 'Nobody without a system cost matches the search.' : 'Every customer in this period has a system cost.'}
      </div>
    )
  }
  return (
    // No overflow-hidden here: it would clip each row's dealer pick-list.
    <div className={card}>
      <p className={`px-4 py-3 text-xs border-b border-gray-100 dark:border-white/10 ${muted}`}>
        No system cost is saved for these customers (started or not), so the page can&apos;t work out what they owe.
        Pick the dealer and type the cost, then Save (either one can be saved on its own). Once the cost is saved
        they leave this list (they stay in their card); then add their payments in Manage to see what is still owed.
      </p>
      <ul className="divide-y divide-gray-100 dark:divide-white/10">
        {rows.map((c) => <NoCostRow key={c.id} c={c} onSaved={onSaved} onOpen={() => onOpen(c)} />)}
      </ul>
    </div>
  )
}

function NoCostRow({ c, onSaved, onOpen }) {
  const { values } = useCatalog()
  const [cost, setCost] = useState('')
  const [dealerName, setDealerName] = useState(c.dealer || '')
  const [saving, setSaving] = useState(false)
  const value = Number(cost)
  const costOk = /^\d+$/.test(cost) && value > 0
  const dealerOptions = values('dealer', { keep: c.dealer || undefined })
  // Only a dealer from the list (half-typed text isn't one yet).
  const dealerChanged = dealerOptions.includes(dealerName) && dealerName !== (c.dealer || '')
  // Either one may be saved on its own.
  const ok = costOk || dealerChanged

  async function save() {
    if (!ok || saving) return
    const body = {}
    if (costOk) body.SYSTEM_COST = value
    if (dealerChanged) body.DEALER_NAME = dealerName
    setSaving(true)
    try {
      await updateCustomer(c.id, body)
      const what = [dealerChanged && 'Dealer', costOk && 'system cost'].filter(Boolean).join(' and ')
      toast.success(`${what.charAt(0).toUpperCase()}${what.slice(1)} saved for ${c.name}`)
      setSaving(false)
      setCost('')
      onSaved()
    } catch (err) {
      toast.error(err?.response?.data?.detail || 'Could not save')
      setSaving(false)
    }
  }

  return (
    <li className="flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-gray-800 dark:text-gray-100 break-words">{c.work === 'subsidy' && <SubsidyTick />}{c.name}</p>
        <p className={`text-[11px] ${muted}`}>
          {[c.dealer || 'No dealer', c.kw ? `${c.kw} kW` : null, WORK_LABEL[c.work],
            c.registered ? `registered ${fmtDate(c.registered)}` : null,
            c.received ? `${fmtINR(c.received)} received` : null].filter(Boolean).join(' · ')}
        </p>
      </div>
      <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 w-full sm:w-auto">
        <div className="w-full sm:w-48">
          <ComboBox
            value={dealerName}
            onChange={setDealerName}
            options={dealerOptions}
            placeholder="Dealer"
            className={`${select} w-full`}
          />
        </div>
        <div className="relative flex-1 sm:flex-none">
          <span className={`absolute left-2.5 top-1/2 -translate-y-1/2 text-sm ${muted}`}>₹</span>
          <input
            inputMode="numeric"
            value={cost}
            onChange={(e) => setCost(e.target.value.replace(/\D/g, ''))}
            onKeyDown={(e) => e.key === 'Enter' && save()}
            placeholder="System cost"
            aria-label={`System cost for ${c.name}`}
            className={`${select} w-full sm:w-36 pl-6`}
          />
        </div>
        <button
          onClick={save}
          disabled={!ok || saving}
          className="inline-flex items-center gap-1 px-3 py-2 text-xs font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-40"
        >
          <Save className="w-3.5 h-3.5" /> {saving ? 'Saving…' : 'Save'}
        </button>
        {c.phone ? (
          <a href={`tel:+${waNumber(c.phone)}`} title={`Call ${c.phone}`} className="p-1.5 rounded-lg text-[#1a3a2a] dark:text-emerald-400 hover:bg-gray-100 dark:hover:bg-white/5">
            <Phone className="w-4 h-4" />
          </a>
        ) : <span className="hidden sm:block w-7" aria-hidden="true" />}
        <button onClick={onOpen} title="Open installation" className="p-1.5 rounded-lg text-[#1a3a2a] dark:text-emerald-400 hover:bg-gray-100 dark:hover:bg-white/5">
          <ExternalLink className="w-4 h-4" />
        </button>
      </div>
    </li>
  )
}

function CustomerRow({ c, onOpen }) {
  const s = STAGE[c.stage]
  const paidPct = c.target ? Math.min(c.received / c.target, 1) * 100 : 0
  const sinceLabel = c.subsidy_pending ? 'installed' : (s.since || SINCE_FOR_WORK[c.work])
  // Right-hand column: what is due now, else where they stand.
  const status = c.due > 0 ? null
    : !c.cost_set ? ['Cost not set', 'text-rose-600 dark:text-rose-400']
      : c.stage === 'not_started' ? ['Not started', muted]
        : c.balance > 0 ? ['Share paid', 'text-teal-700 dark:text-teal-300']
          : ['Fully paid', 'text-teal-700 dark:text-teal-300']
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] sm:grid-cols-[auto_minmax(0,1fr)_11rem_6rem_auto] items-center gap-x-3 gap-y-1.5 px-4 py-3 sm:py-2.5 sm:pl-11">
      <span className={`inline-flex items-center justify-center w-5 h-5 rounded-md border text-[11px] font-bold flex-shrink-0 ${s.tag}`} title={s.label}>
        {cardMark(s)}
      </span>
      <div className="min-w-0">
        <p className="text-sm font-medium text-gray-800 dark:text-gray-100 break-words sm:truncate">{c.stage === 'balance' && !c.subsidy_pending && <SubsidyTick />}{c.name}</p>
        <p className={`text-[11px] ${muted} truncate`}>
          {c.kw ? `${c.kw} kW` : ''}
          {c.since ? `${c.kw ? ' · ' : ''}${sinceLabel} ${fmtDate(c.since)}` : ''}
          {c.subsidy_pending ? ' · subsidy pending' : ''}
          {c.registered ? `${c.kw || c.since ? ' · ' : ''}registered ${fmtDate(c.registered)}` : ''}
        </p>
      </div>
      <div className="min-w-0 col-start-2 order-4 sm:order-none sm:col-start-auto">
        <div className="h-1 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden">
          <div className="h-full bg-emerald-500" style={{ width: `${paidPct}%` }} />
        </div>
        {c.cost_set ? (
          <p className={`text-[10px] mt-0.5 ${muted}`}>
            Paid {fmtINR(c.received)} of {fmtINR(c.target)}
            {isMoneyStage(c.stage) && c.stage !== 'balance' && c.subsidy ? ` · subsidy ${fmtINR(c.subsidy)} later` : ''}
            {c.stage === 'paid_up' && c.balance > 0 ? ` · ${fmtINR(c.balance)} later` : ''}
          </p>
        ) : (
          <p className="text-[10px] mt-0.5 text-rose-600 dark:text-rose-400">
            No system cost{c.received ? ` · ${fmtINR(c.received)} received` : ''}
          </p>
        )}
      </div>
      {status ? (
        <span className={`text-right text-[11px] font-semibold order-3 sm:order-none ${status[1]}`}>{status[0]}</span>
      ) : (
        <span className="text-right text-sm font-bold tabular-nums text-red-600 dark:text-red-400 order-3 sm:order-none">{fmtINR(c.due)}</span>
      )}
      <div className="flex items-center justify-end gap-1 order-5 sm:order-none">
        {c.phone && (
          <a href={`tel:+${waNumber(c.phone)}`} title={`Call ${c.phone}`} className="p-1.5 rounded-lg text-[#1a3a2a] dark:text-emerald-400 hover:bg-gray-100 dark:hover:bg-white/5">
            <Phone className="w-4 h-4" />
          </a>
        )}
        <button onClick={onOpen} title="Open installation" className="p-1.5 rounded-lg text-[#1a3a2a] dark:text-emerald-400 hover:bg-gray-100 dark:hover:bg-white/5">
          <ExternalLink className="w-4 h-4" />
        </button>
      </div>
    </li>
  )
}

function MessagePanel({ dealer, customers, stageFilter, onClose }) {
  const [only, setOnly] = useState(stageFilter || '')
  const present = STAGES.filter((s) => customers.some((c) => c.stage === s.key))
  const picked = only ? customers.filter((c) => c.stage === only) : customers
  const text = dealerMessage(dealer.dealer, picked)
  const phone = waNumber(dealer.phone)
  const href = `https://wa.me/${phone}?text=${encodeURIComponent(text)}`

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      toast.success('Message copied')
    } catch {
      toast.error('Could not copy')
    }
  }

  return (
    <div className="border-t border-gray-100 dark:border-white/10 bg-gray-50 dark:bg-white/[0.02] px-4 py-4">
      <div className="flex items-center gap-2 mb-2">
        <p className={`text-xs flex-1 ${muted}`}>
          WhatsApp to <span className="font-semibold text-gray-700 dark:text-gray-200">{dealer.dealer || 'dealer'}</span>
          {dealer.phone ? ` (${dealer.phone})` : ''}
        </p>
        <button onClick={onClose} className="p-1 rounded-md text-gray-400 hover:bg-gray-200 dark:hover:bg-white/10" aria-label="Close message">
          <X className="w-4 h-4" />
        </button>
      </div>
      {present.length > 1 && (
        <div className="flex flex-wrap gap-1.5 mb-2">
          {[{ key: '', label: 'All stages' }, ...present.map((s) => ({ key: s.key, label: `Only ${s.n} · ${s.short}` }))].map((o) => (
            <button
              key={o.key || 'all'}
              onClick={() => setOnly(o.key)}
              className={`px-2.5 py-1 text-[11px] font-semibold rounded-md border ${
                only === o.key
                  ? 'bg-[#1a3a2a] border-[#1a3a2a] text-white'
                  : 'border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-white dark:hover:bg-white/5'
              }`}
            >
              {o.label}
            </button>
          ))}
        </div>
      )}
      <pre className="whitespace-pre-wrap text-xs leading-relaxed font-mono bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-lg p-3 text-gray-800 dark:text-gray-100 max-h-72 overflow-y-auto">
        {text}
      </pre>
      {!dealer.phone && (
        <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-300 flex items-center gap-1">
          <AlertCircle className="w-3.5 h-3.5" />
          {dealer.dealer
            ? 'No mobile saved for this dealer: WhatsApp will ask you to pick the contact. Add it in Dropdown Lists → Dealers.'
            : 'These customers have no dealer: WhatsApp will ask you to pick the contact.'}
        </p>
      )}
      <div className="grid grid-cols-2 sm:flex sm:justify-end gap-2 mt-3">
        <button onClick={copy} className="justify-center inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-white dark:hover:bg-white/5">
          <Copy className="w-3.5 h-3.5" /> Copy
        </button>
        <a href={href} target="_blank" rel="noopener noreferrer" className="justify-center inline-flex items-center gap-1.5 px-3 py-2 sm:py-1.5 text-xs font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d]">
          <MessageCircle className="w-3.5 h-3.5" /> Open WhatsApp
        </a>
      </div>
    </div>
  )
}
