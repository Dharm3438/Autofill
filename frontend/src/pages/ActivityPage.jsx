import { useState, useEffect, useCallback, useMemo } from 'react'
import { useSearchParams } from 'react-router-dom'
import { RefreshCw, ChevronLeft, ChevronRight, Search, AlertCircle, X, LogIn, CalendarDays } from 'lucide-react'
import { getActivity } from '../api/activity'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR } from '../utils/format'
import { searchWords, searchPlan, matchesWords, onlySimilar } from '../utils/search'
import SimilarBadge from '../components/SimilarBadge'
import InstallationModal from '../components/InstallationModal'

// Admin Activity page: what everyone did on one day (GET /api/activity).
// The server turns the activity log into readable entries with old → new
// values; this page only lays them out and filters them in the browser
// (person, kind, search) — changing a filter costs no request.
// `?person=<user id>` opens it filtered to one person (Users → details).

const card = 'bg-white dark:bg-[#16201b] rounded-xl border border-gray-200 dark:border-white/10'
const muted = 'text-gray-500 dark:text-gray-400'
const control = 'h-9 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-lg text-[13px] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'
const activeTint = '!border-amber-400 bg-amber-50/60 dark:!border-amber-400/60 dark:bg-amber-500/10'

// Kind tags (light + dark), told apart by their words first and colour second.
const TAG = {
  reg: 'bg-purple-50 text-purple-800 ring-purple-200 dark:bg-purple-500/15 dark:text-purple-200 dark:ring-purple-400/25',
  cust: 'bg-blue-50 text-blue-800 ring-blue-200 dark:bg-blue-500/15 dark:text-blue-200 dark:ring-blue-400/25',
  step: 'bg-emerald-50 text-emerald-800 ring-emerald-200 dark:bg-emerald-500/15 dark:text-emerald-200 dark:ring-emerald-400/25',
  pay: 'bg-amber-50 text-amber-900 ring-amber-200 dark:bg-amber-500/15 dark:text-amber-200 dark:ring-amber-400/25',
  doc: 'bg-teal-50 text-teal-800 ring-teal-200 dark:bg-teal-500/15 dark:text-teal-200 dark:ring-teal-400/25',
  quo: 'bg-gray-50 text-gray-700 ring-gray-200 dark:bg-white/5 dark:text-gray-200 dark:ring-white/15',
  acc: 'bg-rose-50 text-rose-800 ring-rose-200 dark:bg-rose-500/15 dark:text-rose-200 dark:ring-rose-400/25',
  login: 'bg-gray-50 text-gray-600 ring-gray-200 dark:bg-white/5 dark:text-gray-300 dark:ring-white/15',
}
const DOT = {
  reg: 'bg-purple-500', cust: 'bg-blue-500', step: 'bg-emerald-500', pay: 'bg-amber-500',
  doc: 'bg-teal-500', quo: 'bg-gray-400', acc: 'bg-rose-500', login: 'bg-gray-300 dark:bg-gray-500',
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December']

// 'YYYY-MM-DD' arithmetic on the calendar date only (no time zone involved).
function shiftDay(iso, n) {
  const [y, m, d] = iso.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d + n))
  return t.toISOString().slice(0, 10)
}
function longDay(iso) {
  const [y, m, d] = iso.split('-').map(Number)
  const t = new Date(Date.UTC(y, m - 1, d))
  return `${DAYS[t.getUTCDay()]}, ${d} ${MONTHS[m - 1]} ${y}`
}

const hourFmt = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Kolkata' })
const PERIODS = [
  { key: 'morning', label: 'Morning', note: 'before 12 PM' },
  { key: 'afternoon', label: 'Afternoon', note: '12 PM – 6 PM' },
  { key: 'evening', label: 'Evening', note: 'after 6 PM' },
]
function periodOf(at) {
  const h = at ? Number(hourFmt.format(new Date(at))) : 12
  return h < 12 ? PERIODS[0] : h < 18 ? PERIODS[1] : PERIODS[2]
}

function searchable(e) {
  return [e.who, e.subject, e.note, e.verb, ...e.changes.flatMap((c) => [c.label, c.from, c.to])]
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

function Avatar({ name, on, size = 'w-8 h-8 text-[13px]' }) {
  return (
    <span className={`${size} rounded-full flex items-center justify-center font-bold shrink-0 ${on
      ? 'bg-[#1a3a2a] text-white dark:bg-emerald-600'
      : 'bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400'}`}>
      {(name || '?').slice(0, 1).toUpperCase()}
    </span>
  )
}

// One person in the Team list: count, a bar against the busiest person, what they did.
function PersonRow({ p, max, on, onClick }) {
  return (
    <button onClick={onClick} aria-pressed={on}
      className={`w-full text-left px-3 py-2.5 rounded-lg transition-colors ${on
        ? 'bg-emerald-50 ring-1 ring-[#1a3a2a]/30 dark:bg-emerald-500/10 dark:ring-emerald-400/40'
        : 'hover:bg-gray-50 dark:hover:bg-white/5'}`}>
      <span className="flex items-center gap-2.5">
        <Avatar name={p.name} on={p.count > 0} />
        <span className="flex-1 min-w-0">
          <span className="block text-[13px] font-semibold text-gray-900 dark:text-gray-100 truncate">{p.name}</span>
          <span className={`block text-[11.5px] ${muted} truncate`}>{p.role || '—'}</span>
        </span>
        <span className={`text-[15px] font-bold tabular-nums ${p.count ? 'text-gray-900 dark:text-gray-100' : 'text-gray-300 dark:text-gray-600'}`}>{p.count}</span>
      </span>
      {p.count > 0 && (
        <span className="block mt-2 ml-[42px] h-1 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden">
          <span className="block h-full rounded-full bg-emerald-500" style={{ width: `${Math.max(4, (p.count / max) * 100)}%` }} />
        </span>
      )}
      <span className={`block text-[11.5px] mt-1.5 ml-[42px] leading-snug ${muted}`}>{p.summary}</span>
      {p.first && (
        <span className="block text-[11px] mt-0.5 ml-[42px] text-gray-400 dark:text-gray-500 tabular-nums">
          {p.first === p.last ? p.first : `${p.first} – ${p.last}`}
        </span>
      )}
    </button>
  )
}

function Entry({ e, label, onOpen }) {
  return (
    <article className="flex gap-3 sm:gap-4 px-4 py-3">
      <div className={`w-14 shrink-0 text-[12px] font-semibold tabular-nums pt-[3px] ${muted}`}>{e.time}</div>
      <div className="flex-1 min-w-0">
        <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
          <p className="flex-1 min-w-[12rem] text-[13.5px] leading-snug text-gray-800 dark:text-gray-200">
            <b className="font-semibold text-gray-900 dark:text-gray-100">{e.who}</b> {e.verb}{' '}
            {e.subject && (onOpen ? (
              <button onClick={onOpen}
                className="font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline text-left">{e.subject}</button>
            ) : <b className="font-semibold text-gray-900 dark:text-gray-100">{e.subject}</b>)}
            {e.similar && <span className="ml-1.5 align-middle"><SimilarBadge similar shape="tag" /></span>}
          </p>
          <span className={`inline-flex items-center gap-1.5 px-2 h-5 rounded-md text-[11px] font-semibold ring-1 ring-inset whitespace-nowrap ${TAG[e.category] || TAG.acc}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${DOT[e.category] || DOT.acc}`} />{label}
          </span>
        </div>
        {e.changes.length > 0 && (
          <dl className="mt-2 rounded-lg bg-gray-50 dark:bg-white/[0.04] border border-gray-100 dark:border-white/5 px-3 py-2 grid grid-cols-1 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)] gap-x-4 gap-y-1 text-[12.5px]">
            {e.changes.map((c, i) => (
              <div key={i} className="contents">
                <dt className={`${muted} truncate ${i > 0 ? 'pt-1.5 sm:pt-0' : ''}`} title={c.label}>{c.label}</dt>
                <dd className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 min-w-0">
                  <span className={c.from === '—' ? 'text-gray-400 dark:text-gray-500' : 'text-red-700 dark:text-red-300 line-through decoration-red-300 dark:decoration-red-400/50 break-words'}>{c.from}</span>
                  <span aria-hidden="true" className="text-gray-400">→</span>
                  <span className={c.to === '—' ? 'text-gray-400 dark:text-gray-500' : 'text-emerald-800 dark:text-emerald-300 font-semibold break-words'}>{c.to}</span>
                </dd>
              </div>
            ))}
          </dl>
        )}
        {e.note && <p className={`mt-1.5 text-[12.5px] ${muted}`}>{e.note}</p>}
      </div>
    </article>
  )
}

export default function ActivityPage() {
  const { can } = useAuth()
  const [params] = useSearchParams()
  const [day, setDay] = useState(null)          // null = the server's today
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [loadedAt, setLoadedAt] = useState(null)
  const [person, setPerson] = useState(() => params.get('person'))    // user_id
  const [cat, setCat] = useState('all')
  const [query, setQuery] = useState('')
  const [showLogins, setShowLogins] = useState(false)
  const [view, setView] = useState('timeline')  // timeline | customer
  const [manage, setManage] = useState(null)

  const load = useCallback(async (d) => {
    setLoading(true)
    setError('')
    try {
      const res = await getActivity(d)
      setData(res.data.data)
      setLoadedAt(new Date())
    } catch (e) {
      setError(e.response?.data?.detail || "Couldn't load the activity")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load(day) }, [day, load])

  const today = data?.today
  const shown = data?.date || day
  const yesterday = today ? shiftDay(today, -1) : null
  const go = (d) => setDay(d && d === today ? null : d)

  const entries = useMemo(() => data?.entries || [], [data])
  const catLabel = useMemo(() => Object.fromEntries((data?.categories || []).map((c) => [c.id, c.label])), [data])
  // Words found nowhere in the day are matched loosely (misspelt names).
  const words = useMemo(() => searchPlan(searchWords(query), entries.map(searchable)), [query, entries])
  // A timeline stays in time order; entries found only by a similar spelling are tagged.
  const base = useMemo(() => entries.filter((e) => (showLogins || e.category !== 'login')
    && (!person || e.user_id === person) && matchesWords(words, searchable(e)))
    .map((e) => (words.length && onlySimilar(query, searchable(e)) ? { ...e, similar: true } : e)),
  [entries, showLogins, person, words, query])
  const visible = cat === 'all' ? base : base.filter((e) => e.category === cat)
  const catCount = (id) => (id === 'all' ? base.length : base.filter((e) => e.category === id).length)
  const cats = (data?.categories || []).filter((c) => c.id !== 'login' || showLogins)

  const groups = useMemo(() => {
    const out = []
    const byKey = new Map()
    for (const e of visible) {
      let key, label, note = '', customerId = null
      if (view === 'customer') {
        key = e.customer_id || `none:${e.subject || ''}`
        label = e.subject || 'Not about a customer'
        customerId = e.action !== 'customer_deleted' ? e.customer_id : null
      } else {
        const p = periodOf(e.at)
        key = p.key
        label = p.label
        note = p.note
      }
      let g = byKey.get(key)
      if (!g) {
        g = { key, label, note, customerId, items: [] }
        byKey.set(key, g)
        out.push(g)
      }
      g.items.push(e)
    }
    return out
  }, [visible, view])

  const s = data?.summary
  const people = data?.people || []
  const maxCount = Math.max(1, ...people.map((p) => p.count))
  const working = people.filter((p) => p.count > 0).length
  const filtering = Boolean(person || cat !== 'all' || words.length)
  const personName = person && people.find((p) => p.user_id === person)?.name
  const canOpen = (e) => e.customer_id && e.action !== 'customer_deleted'
  const total = (s?.changes || 0) + (showLogins ? entries.filter((e) => e.category === 'login').length : 0)
  const reset = () => { setPerson(null); setCat('all'); setQuery('') }

  const dayBtn = (on) => `h-full px-3 text-[13px] font-medium transition-colors ${on
    ? 'bg-[#1a3a2a] text-white dark:bg-emerald-600'
    : 'text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5'}`

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <div className="flex-1 min-w-[220px]">
          <div className="flex items-baseline gap-3 flex-wrap">
            <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Activity</h1>
            <p className={`text-[13px] ${muted}`}>
              {shown ? longDay(shown) : 'Today'}
              {loadedAt && ` · updated ${loadedAt.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`}
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex items-stretch h-9 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] overflow-hidden divide-x divide-gray-200 dark:divide-white/10">
            <button aria-label="Previous day" title="Previous day" disabled={!shown} onClick={() => go(shiftDay(shown, -1))}
              className={`${dayBtn(false)} px-2 disabled:opacity-40`}><ChevronLeft className="w-4 h-4" /></button>
            <button onClick={() => go(null)} className={dayBtn(!day)}>Today</button>
            <button disabled={!today} onClick={() => go(yesterday)} className={dayBtn(Boolean(day) && day === yesterday)}>Yesterday</button>
            <label className={`relative flex items-center gap-1.5 px-2.5 cursor-pointer ${day && day !== yesterday ? 'bg-[#1a3a2a] text-white dark:bg-emerald-600' : 'text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5'}`}
              title="Pick a day">
              <CalendarDays className="w-4 h-4" />
              <span className="sr-only">Pick a day</span>
              <input type="date" value={shown || ''} max={today || undefined}
                onChange={(e) => e.target.value && go(e.target.value)}
                className="absolute inset-0 opacity-0 sm:static sm:opacity-100 sm:w-[7.5rem] bg-transparent outline-none text-[13px] [color-scheme:light] dark:[color-scheme:dark]" />
            </label>
            <button aria-label="Next day" title="Next day" disabled={!day} onClick={() => go(shiftDay(shown, 1))}
              className={`${dayBtn(false)} px-2 disabled:opacity-40`}><ChevronRight className="w-4 h-4" /></button>
          </div>
          <button onClick={() => load(day)} title="Fetch the latest entries"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> <span className="hidden sm:inline">Refresh</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="flex items-center gap-2 mb-4 text-[13px] text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-500/10 border border-red-200 dark:border-red-500/20 rounded-xl px-4 py-3">
          <AlertCircle className="w-4 h-4 flex-shrink-0" /> {error}
          <button onClick={() => load(day)} className="ml-auto font-semibold underline">Try again</button>
        </div>
      )}

      {!data && loading && (
        <div className={`${card} h-24 animate-pulse`} />
      )}

      {s && (
        <div className={`${card} overflow-hidden mb-4 transition-opacity ${loading ? 'opacity-60' : ''}`}>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-px bg-gray-100 dark:bg-white/5">
            <Kpi label="Changes made" value={s.changes} sub={`by ${s.people_working} ${s.people_working === 1 ? 'person' : 'people'}`} />
            <Kpi label="Customers touched" value={s.customers_touched} sub="different customers" />
            <Kpi label="New customers" value={s.new_customers} sub="added" />
            <Kpi label="Steps done" value={s.steps_done} sub={s.steps_undone ? `${s.steps_undone} un-ticked` : 'none un-ticked'} warn={s.steps_undone > 0} />
            {can(PERM.PAYMENTS_MANAGE) && (
              <Kpi label="Payments entered" value={fmtINR(s.payments_amount || 0)}
                sub={`${s.payments_count} ${s.payments_count === 1 ? 'entry' : 'entries'}${s.payments_removed ? ` · ${s.payments_removed} removed` : ''}`}
                warn={s.payments_removed > 0} />
            )}
            <Kpi label="New accounts" value={s.new_accounts} sub={s.new_accounts ? 'give access in Users' : 'none'} warn={s.new_accounts > 0} />
          </div>
        </div>
      )}

      {data && (
        <div className={`grid gap-4 lg:grid-cols-[17.5rem_minmax(0,1fr)] items-start transition-opacity ${loading ? 'opacity-60' : ''}`}>
          {/* Team (computers): tap a person to see only their work */}
          <aside className={`${card} hidden lg:block lg:sticky lg:top-4`}>
            <div className="flex items-baseline justify-between px-4 pt-3.5 pb-2">
              <h2 className="text-[14px] font-semibold text-gray-900 dark:text-gray-100">Team</h2>
              <span className={`text-[12px] ${muted}`}>{working} of {people.length} worked</span>
            </div>
            <div className="px-1.5 pb-2 max-h-[calc(100vh-9rem)] overflow-y-auto space-y-0.5">
              {people.map((p) => (
                <PersonRow key={p.user_id} p={p} max={maxCount} on={person === p.user_id}
                  onClick={() => setPerson(person === p.user_id ? null : p.user_id)} />
              ))}
            </div>
          </aside>

          <section className="min-w-0 space-y-3">
            {/* Filters: search, person (phones), view, sign-ins — then the kinds */}
            <div className={`${card} px-3 py-2.5 space-y-2.5`}>
              <div className="flex flex-wrap items-center gap-2">
                <label className={`${control} flex items-center gap-2 px-2.5 flex-1 min-w-[12rem] ${words.length ? activeTint : ''}`}>
                  <Search className="w-4 h-4 text-gray-400 flex-shrink-0" />
                  <input value={query} onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search customer, person or value"
                    className="flex-1 min-w-0 bg-transparent outline-none placeholder-gray-400 dark:placeholder-gray-500" />
                  {query && (
                    <button onClick={() => setQuery('')} aria-label="Clear search" className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </label>
                <select value={person || ''} onChange={(e) => setPerson(e.target.value || null)} aria-label="Person"
                  className={`${control} lg:hidden pl-2.5 pr-7 flex-1 min-w-0 sm:flex-none sm:max-w-[13rem] ${person ? activeTint : ''}`}>
                  <option value="">Everyone</option>
                  {people.map((p) => <option key={p.user_id} value={p.user_id}>{p.name} ({p.count})</option>)}
                </select>
                <div role="tablist" aria-label="View" className="flex gap-0.5 p-0.5 rounded-lg bg-gray-100 dark:bg-white/5">
                  {[['timeline', 'Timeline'], ['customer', 'By customer']].map(([k, label]) => (
                    <button key={k} role="tab" aria-selected={view === k} onClick={() => setView(k)}
                      className={`h-8 px-3 rounded-md text-[13px] font-medium transition-colors ${view === k
                        ? 'bg-white dark:bg-[#16201b] text-gray-900 dark:text-gray-100 shadow-sm ring-1 ring-gray-200 dark:ring-white/10'
                        : 'text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100'}`}>
                      {label}
                    </button>
                  ))}
                </div>
                <button aria-pressed={showLogins} title="Show who signed in"
                  onClick={() => { const next = !showLogins; setShowLogins(next); if (!next && cat === 'login') setCat('all') }}
                  className={`${control} inline-flex items-center gap-1.5 px-3 font-medium ${showLogins ? activeTint : 'text-gray-600 dark:text-gray-300'}`}>
                  <LogIn className="w-4 h-4" /> Sign-ins
                </button>
              </div>
              <div className="flex gap-1.5 overflow-x-auto sm:flex-wrap -mx-1 px-1 pb-0.5">
                {[{ id: 'all', label: 'All' }, ...cats].map((c) => {
                  const on = cat === c.id
                  const n = catCount(c.id)
                  return (
                    <button key={c.id} onClick={() => setCat(c.id)} aria-pressed={on}
                      className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full text-[12.5px] font-medium whitespace-nowrap border transition-colors ${on
                        ? 'bg-[#1a3a2a] border-[#1a3a2a] text-white dark:bg-emerald-600 dark:border-emerald-600'
                        : `border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5 ${n ? '' : 'opacity-50'}`}`}>
                      {c.id !== 'all' && <span className={`w-1.5 h-1.5 rounded-full ${on ? 'bg-white' : DOT[c.id] || DOT.acc}`} />}
                      {c.label}
                      <span className={`tabular-nums ${on ? 'text-white/75' : muted}`}>{n}</span>
                    </button>
                  )
                })}
              </div>
            </div>

            {filtering && (
              <div className={`flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-[13px] ${muted}`}>
                <span>
                  Showing <b className="text-gray-900 dark:text-gray-100 tabular-nums">{visible.length}</b> of <span className="tabular-nums">{total}</span>
                  {personName && <> · <b className="font-semibold text-gray-800 dark:text-gray-200">{personName}</b></>}
                  {cat !== 'all' && ` · ${catLabel[cat] || ''}`}
                  {words.length > 0 && ` · “${query.trim()}”`}
                </span>
                <button onClick={reset} className="font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline">Clear filters</button>
              </div>
            )}

            {data.truncated && (
              <p className="px-1 text-[12px] text-amber-700 dark:text-amber-300">Only the latest 2,000 entries of this day are shown.</p>
            )}

            {groups.map((g) => (
              <div key={g.key} className={`${card} overflow-hidden`}>
                <div className="flex items-center gap-2 px-4 h-10 bg-gray-50 dark:bg-white/[0.03] border-b border-gray-100 dark:border-white/5">
                  {g.customerId ? (
                    <button onClick={() => setManage({ id: g.customerId, CONSUMER_NAME: g.label })}
                      className="text-[13px] font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline truncate">{g.label}</button>
                  ) : (
                    <span className="text-[13px] font-semibold text-gray-800 dark:text-gray-100 truncate">{g.label}</span>
                  )}
                  {g.note && <span className={`text-[12px] ${muted}`}>{g.note}</span>}
                  <span className={`ml-auto text-[12px] tabular-nums ${muted}`}>{g.items.length} {g.items.length === 1 ? 'entry' : 'entries'}</span>
                </div>
                <div className="divide-y divide-gray-100 dark:divide-white/5">
                  {g.items.map((e) => (
                    <Entry key={e.id} e={e} label={catLabel[e.category]}
                      onOpen={canOpen(e) && view !== 'customer' ? () => setManage({ id: e.customer_id, CONSUMER_NAME: e.subject }) : null} />
                  ))}
                </div>
              </div>
            ))}

            {!loading && visible.length === 0 && (
              <div className={`${card} border-dashed p-10 text-center`}>
                <p className="text-[14px] font-semibold text-gray-800 dark:text-gray-100">
                  {entries.length === 0 ? 'Nobody changed anything on this day' : 'Nothing matches these filters'}
                </p>
                {entries.length > 0 ? (
                  <button onClick={reset} className="mt-2 text-[13px] font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline">Clear filters</button>
                ) : (
                  <p className={`mt-1 text-[13px] ${muted}`}>Try the previous day.</p>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {manage && (
        <InstallationModal
          customer={manage}
          canPayments={can(PERM.PAYMENTS_MANAGE)}
          canHold={can(PERM.CUSTOMERS_HOLD)}
          onClose={() => setManage(null)}
          onChanged={() => load(day)}
        />
      )}
    </div>
  )
}
