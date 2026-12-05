import { useState, useEffect, useCallback, useMemo } from 'react'
import { RefreshCw, ChevronLeft, ChevronRight, Search, AlertCircle } from 'lucide-react'
import { getActivity } from '../api/activity'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR } from '../utils/format'
import { searchWords, searchPlan, matchesWords } from '../utils/search'
import InstallationModal from '../components/InstallationModal'

// Admin Activity page: what everyone did on one day (GET /api/activity).
// The server turns the activity log into readable entries with old → new
// values; this page only lays them out and filters them in the browser
// (person, kind, search) — changing a filter costs no request.

const card = 'bg-white dark:bg-[#16201b] rounded-2xl border border-gray-200 dark:border-white/10 shadow-sm'
const muted = 'text-gray-500 dark:text-gray-400'
const btn = 'h-10 px-4 rounded-xl border text-sm font-medium transition-colors'
const btnIdle = 'border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5'
const btnOn = 'border-[#1a3a2a] bg-[#1a3a2a] text-white'

// Tag colours per kind (light + dark), told apart by lightness as well as hue.
const TAG = {
  reg: 'bg-purple-100 text-purple-800 dark:bg-purple-500/20 dark:text-purple-200',
  cust: 'bg-blue-100 text-blue-800 dark:bg-blue-500/20 dark:text-blue-200',
  step: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/20 dark:text-emerald-200',
  pay: 'bg-amber-100 text-amber-900 dark:bg-amber-500/20 dark:text-amber-200',
  doc: 'bg-teal-100 text-teal-800 dark:bg-teal-500/20 dark:text-teal-200',
  quo: 'bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-200',
  acc: 'bg-rose-100 text-rose-800 dark:bg-rose-500/20 dark:text-rose-200',
  login: 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300',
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
function periodOf(at) {
  const h = at ? Number(hourFmt.format(new Date(at))) : 12
  if (h < 12) return 'Morning · before 12 PM'
  if (h < 18) return 'Afternoon · 12 PM – 6 PM'
  return 'Evening · after 6 PM'
}

function searchable(e) {
  return [e.who, e.subject, e.note, e.verb, ...e.changes.flatMap((c) => [c.label, c.from, c.to])]
}

function Tile({ label, value, sub, warn }) {
  return (
    <div className={`${card} p-4`}>
      <p className={`text-xs ${muted}`}>{label}</p>
      <p className="text-2xl font-bold mt-1 tabular-nums text-gray-900 dark:text-gray-100">{value}</p>
      {sub && <p className={`text-xs mt-0.5 ${warn ? 'text-amber-700 dark:text-amber-300' : muted}`}>{sub}</p>}
    </div>
  )
}

export default function ActivityPage() {
  const { can } = useAuth()
  const [day, setDay] = useState(null)          // null = the server's today
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [loadedAt, setLoadedAt] = useState(null)
  const [person, setPerson] = useState(null)    // user_id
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
  const go = (d) => { setDay(d && d === today ? null : d); setPerson(null) }

  const entries = useMemo(() => data?.entries || [], [data])
  // Words found nowhere in the day are matched loosely (misspelt names).
  const words = useMemo(() => searchPlan(searchWords(query), entries.map(searchable)), [query, entries])
  const base = useMemo(() => entries.filter((e) => (showLogins || e.category !== 'login')
    && (!person || e.user_id === person) && matchesWords(words, searchable(e))), [entries, showLogins, person, words])
  const visible = cat === 'all' ? base : base.filter((e) => e.category === cat)
  const catCount = (id) => (id === 'all' ? base.length : base.filter((e) => e.category === id).length)
  const cats = (data?.categories || []).filter((c) => c.id !== 'login' || showLogins)

  const groups = useMemo(() => {
    const out = []
    const byKey = new Map()
    for (const e of visible) {
      const key = view === 'customer' ? (e.customer_id || `none:${e.subject || ''}`) : periodOf(e.at)
      let g = byKey.get(key)
      if (!g) {
        g = { key, label: view === 'customer' ? (e.subject || 'Not about a customer') : key,
          customerId: view === 'customer' ? e.customer_id : null, items: [] }
        byKey.set(key, g)
        out.push(g)
      }
      g.items.push(e)
    }
    return out
  }, [visible, view])

  const s = data?.summary
  const filtering = person || cat !== 'all' || words.length
  const personName = person && data?.people.find((p) => p.user_id === person)?.name
  const canOpen = (e) => e.customer_id && e.action !== 'customer_deleted'

  return (
    <div className="max-w-7xl mx-auto px-4 py-6 space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-gray-100">Activity</h1>
          <p className={`text-sm mt-1 ${muted}`}>
            Everything your team changed on{' '}
            <b className="text-gray-900 dark:text-gray-100">{shown ? longDay(shown) : 'today'}</b>
            {loadedAt && ` · updated ${loadedAt.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button aria-label="Previous day" disabled={!shown} onClick={() => go(shiftDay(shown, -1))}
            className={`${btn} ${btnIdle} px-2.5`}><ChevronLeft className="w-5 h-5" /></button>
          <button onClick={() => go(null)} className={`${btn} ${!day ? btnOn : btnIdle}`}>Today</button>
          <button disabled={!today} onClick={() => go(shiftDay(today, -1))}
            className={`${btn} ${today && day === shiftDay(today, -1) ? btnOn : btnIdle}`}>Yesterday</button>
          <label className={`${btn} ${btnIdle} flex items-center gap-2`}>
            <span className={muted}>Date</span>
            <input type="date" value={shown || ''} max={today || undefined}
              onChange={(e) => e.target.value && go(e.target.value)}
              className="bg-transparent outline-none text-gray-800 dark:text-gray-100" />
          </label>
          <button aria-label="Next day" disabled={!day} onClick={() => go(shiftDay(shown, 1))}
            className={`${btn} ${btnIdle} px-2.5 disabled:opacity-40`}><ChevronRight className="w-5 h-5" /></button>
          <button aria-label="Refresh" onClick={() => load(day)} className={`${btn} ${btnIdle} px-2.5`}>
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className={`${card} p-4 flex items-center gap-3 text-red-700 dark:text-red-300`}>
          <AlertCircle className="w-5 h-5" /> {error}
          <button onClick={() => load(day)} className="ml-auto underline font-medium">Try again</button>
        </div>
      )}

      {s && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          <Tile label="Changes made" value={s.changes} sub={`by ${s.people_working} ${s.people_working === 1 ? 'person' : 'people'}`} />
          <Tile label="Customers touched" value={s.customers_touched} sub="different customers" />
          <Tile label="New customers" value={s.new_customers} sub="added" />
          <Tile label="Steps done" value={s.steps_done} sub={s.steps_undone ? `${s.steps_undone} un-ticked` : 'none un-ticked'} warn={s.steps_undone > 0} />
          {can(PERM.PAYMENTS_MANAGE) && (
            <Tile label="Payments entered" value={fmtINR(s.payments_amount || 0)}
              sub={`${s.payments_count} ${s.payments_count === 1 ? 'entry' : 'entries'} · ${s.payments_removed} removed`} warn={s.payments_removed > 0} />
          )}
          <Tile label="New accounts" value={s.new_accounts} sub={s.new_accounts ? 'check Users for access' : 'none'} warn={s.new_accounts > 0} />
        </div>
      )}

      {data && (
        <div className="flex flex-wrap gap-5 items-start">
          <aside className="flex-[1_1_260px] min-w-0 space-y-2.5">
            <h2 className="text-sm font-semibold text-gray-800 dark:text-gray-100">Team</h2>
            <p className={`text-xs ${muted}`}>Tap a person to see only their work.</p>
            {data.people.map((p) => {
              const on = person === p.user_id
              return (
                <button key={p.user_id} onClick={() => setPerson(on ? null : p.user_id)}
                  className={`w-full text-left rounded-2xl p-3.5 transition-colors ${on
                    ? 'border-2 border-[#1a3a2a] bg-emerald-50 dark:bg-emerald-500/10 dark:border-emerald-400'
                    : 'border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] hover:bg-gray-50 dark:hover:bg-white/5'}`}>
                  <span className="flex items-center gap-2.5">
                    <span className={`w-9 h-9 rounded-full flex items-center justify-center text-sm font-bold shrink-0 ${p.count
                      ? 'bg-[#1a3a2a] text-white' : 'bg-gray-100 dark:bg-white/10 text-gray-500 dark:text-gray-400'}`}>
                      {p.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="flex-1 min-w-0">
                      <span className="block text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">{p.name}</span>
                      <span className={`block text-xs ${muted} truncate`}>{p.role}</span>
                    </span>
                    <span className="text-lg font-bold tabular-nums text-gray-900 dark:text-gray-100">{p.count}</span>
                  </span>
                  <span className={`block text-xs mt-2 ${muted}`}>{p.summary}</span>
                  {p.first && <span className={`block text-xs mt-0.5 ${muted}`}>
                    {p.first === p.last ? p.first : `First ${p.first} · last ${p.last}`}
                  </span>}
                </button>
              )
            })}
          </aside>

          <section className="flex-[999_1_560px] min-w-0 space-y-3.5">
            <div className={`${card} p-3.5 space-y-3`}>
              <div className="flex flex-wrap gap-2">
                {[{ id: 'all', label: 'All' }, ...cats].map((c) => (
                  <button key={c.id} onClick={() => setCat(c.id)}
                    className={`h-9 px-3.5 rounded-full border text-[13px] font-semibold ${cat === c.id ? btnOn : btnIdle}`}>
                    {c.label} <span className="opacity-70 tabular-nums">{catCount(c.id)}</span>
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <label className="flex-[1_1_240px] flex items-center gap-2 h-10 px-3 rounded-xl border border-gray-200 dark:border-white/10">
                  <Search className={`w-4 h-4 ${muted}`} />
                  <input value={query} onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search customer, person or value"
                    className="flex-1 bg-transparent outline-none text-sm text-gray-800 dark:text-gray-100" />
                </label>
                <div className="flex rounded-xl border border-gray-200 dark:border-white/10 overflow-hidden">
                  {[['timeline', 'Timeline'], ['customer', 'By customer']].map(([k, label]) => (
                    <button key={k} onClick={() => setView(k)}
                      className={`h-10 px-3.5 text-[13px] font-medium ${view === k ? 'bg-[#1a3a2a] text-white' : 'bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200'}`}>
                      {label}
                    </button>
                  ))}
                </div>
                <label className={`flex items-center gap-1.5 text-[13px] ${muted}`}>
                  <input type="checkbox" checked={showLogins}
                    onChange={(e) => { setShowLogins(e.target.checked); if (!e.target.checked && cat === 'login') setCat('all') }} />
                  Show sign-ins
                </label>
              </div>
              {filtering ? (
                <div className={`flex flex-wrap items-center gap-2 text-[13px] ${muted}`}>
                  <span>Showing <b className="text-gray-900 dark:text-gray-100">{visible.length}</b> of {s.changes + (showLogins ? catCount('login') : 0)}
                    {personName && ` · ${personName}`}
                    {cat !== 'all' && ` · ${cats.find((c) => c.id === cat)?.label}`}
                    {words.length > 0 && ` · “${query.trim()}”`}</span>
                  <button onClick={() => { setPerson(null); setCat('all'); setQuery('') }}
                    className="font-semibold underline text-[#1a3a2a] dark:text-emerald-300 px-1">Clear filters</button>
                </div>
              ) : null}
            </div>

            {data.truncated && (
              <p className="text-xs text-amber-700 dark:text-amber-300">Only the latest 2,000 entries of this day are shown.</p>
            )}

            {groups.map((g) => (
              <div key={g.key} className="space-y-2.5">
                <div className="flex items-center gap-2 pt-1 px-0.5">
                  {g.customerId ? (
                    <button onClick={() => setManage({ id: g.customerId, CONSUMER_NAME: g.label })}
                      className="text-sm font-bold text-[#1a3a2a] dark:text-emerald-300 hover:underline">{g.label}</button>
                  ) : (
                    <span className={`text-xs font-bold uppercase tracking-wider ${muted}`}>{g.label}</span>
                  )}
                  <span className={`text-xs ${muted}`}>{g.items.length}</span>
                </div>
                {g.items.map((e) => (
                  <article key={e.id} className={`${card} px-4 py-3.5 flex gap-3.5`}>
                    <div className={`w-16 shrink-0 text-[13px] font-semibold pt-0.5 tabular-nums ${muted}`}>{e.time}</div>
                    <div className="flex-1 min-w-0 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={`text-xs font-semibold px-2 py-0.5 rounded-full ${TAG[e.category] || TAG.acc}`}>
                          {data.categories.find((c) => c.id === e.category)?.label}
                        </span>
                        <span className="text-sm text-gray-900 dark:text-gray-100">
                          <b>{e.who}</b> {e.verb}{' '}
                          {e.subject && (canOpen(e) && view !== 'customer' ? (
                            <button onClick={() => setManage({ id: e.customer_id, CONSUMER_NAME: e.subject })}
                              className="font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline">{e.subject}</button>
                          ) : <b>{e.subject}</b>)}
                        </span>
                      </div>
                      {e.changes.length > 0 && (
                        <div className="bg-gray-50 dark:bg-white/5 rounded-xl px-3 py-2 space-y-1.5">
                          {e.changes.map((c, i) => (
                            <div key={i} className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 text-[13px]">
                              <span className={`min-w-[140px] ${muted}`}>{c.label}</span>
                              <span className={c.from === '—' ? 'text-gray-400' : 'text-red-800 dark:text-red-300 line-through break-words'}>{c.from}</span>
                              <span aria-hidden="true" className="text-gray-400">→</span>
                              <span className={c.to === '—' ? 'text-gray-400' : 'text-emerald-800 dark:text-emerald-300 font-semibold break-words'}>{c.to}</span>
                            </div>
                          ))}
                        </div>
                      )}
                      {e.note && <p className={`text-[13px] ${muted}`}>{e.note}</p>}
                    </div>
                  </article>
                ))}
              </div>
            ))}

            {!loading && visible.length === 0 && (
              <div className={`rounded-2xl border border-dashed border-gray-300 dark:border-white/15 p-8 text-center text-sm ${muted}`}>
                {entries.length === 0 ? 'Nobody changed anything on this day.' : 'Nothing matches these filters.'}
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
