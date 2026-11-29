import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ListChecks, RefreshCw, Phone, Copy, X, AlertCircle, PackageX, HandCoins, ChevronRight } from 'lucide-react'
import toast from 'react-hot-toast'
import { getToday } from '../api/today'
import { updateInstallationStep, updateInstallationGroup } from '../api/installations'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR } from '../utils/format'
import InstallationModal from '../components/InstallationModal'

// Today page: what each team can do now. The server (GET /api/today) decides
// which list each customer is on, what blocks them and how long they've
// waited; this page shows one team at a time, filters by district / dealer,
// marks work done and builds a WhatsApp list for the team.

const TEAMS = [
  { id: 'structure', name: 'Structure', who: 'Structure team', section: 'Site work',
    rule: 'Nothing started yet. Longest waiting first.', since: 'since registered' },
  { id: 'grouting', name: 'Cement grouting', who: 'Grouting', section: 'Site work',
    rule: 'Structure done, grouting not done. Can be done the same day as the structure.', since: 'since structure' },
  { id: 'painting', name: 'Colour / coating', who: 'Colour', section: 'Site work',
    rule: 'Structure done, colour not done. Can be done the same day as the structure.', since: 'since structure' },
  { id: 'fitting', name: 'Wiring & fitting', who: 'Wiring & fitting team', section: 'Site work',
    rule: 'Wiring and inverter once the structure is up. Panels once wiring and inverter are in, their share is paid and panels are in stock.',
    parts: [
      { job: 'wiring', title: 'Wiring & inverter', sub: 'Usually the same visit', since: 'since structure' },
      { job: 'panels', title: 'Panels', sub: 'Wiring and inverter done', since: 'since wiring' },
    ] },
  { id: 'office', name: 'Office papers', who: 'Office', section: 'After installation',
    rule: 'Panels installed. DCR ready, then RTS upload, then documents upload.', since: 'since last step' },
  { id: 'net_meter', name: 'Net meter', who: 'Wiring team or anyone free', section: 'After installation',
    rule: 'Documents uploaded, net meter not installed yet. Red after 14 days.', since: 'since documents' },
  { id: 'subsidy', name: 'Subsidy follow-up', who: 'Ask the dealer or customer', section: 'After installation',
    rule: 'Net meter installed, subsidy not received yet. Red after 60 days.', since: 'since net meter' },
  { id: 'stuck', name: 'Stuck', who: 'Nobody has moved these', section: 'Needs attention', stuck: true,
    rule: 'Work started but no step ticked in {stuck} days, and the net meter is not in yet. Goal: structure to net meter in {target} days.',
    since: 'since last step' },
]
const partsOf = (t) => t.parts || [{ job: t.id, since: t.since }]

const ACTION_LABEL = {
  structure: 'Structure done',
  cement_grouting: 'Grouting done',
  painting: 'Colour done',
  'group:wiring': 'Wiring done',
  inverter: 'Inverter done',
  panels: 'Panels done',
  dcr_ready: 'DCR ready',
  rts_upload: 'RTS uploaded',
  document_upload: 'Documents uploaded',
  net_meter: 'Net meter done',
  subsidy_received: 'Subsidy received',
}
const OFFICE_LABEL = { dcr_ready: 'DCR', rts_upload: 'RTS', document_upload: 'Documents' }

const card = 'bg-white dark:bg-[#16201b] rounded-2xl border border-gray-200 dark:border-white/10 shadow-sm'
const muted = 'text-gray-500 dark:text-gray-400'
const select = 'px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25'
const TONE = {
  bad: 'bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300',
  warn: 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300',
  ok: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300',
  plain: 'bg-gray-100 text-gray-600 dark:bg-white/5 dark:text-gray-300',
}
const chip = 'text-[11px] font-medium px-2 py-0.5 rounded-full'

const TEAM_KEY = 'today.team'
function savedTeam() {
  try { return localStorage.getItem(TEAM_KEY) || 'structure' } catch { return 'structure' }
}

function dateLine(iso) {
  if (!iso) return ''
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })
}

function byCity(rows, people) {
  const m = new Map()
  for (const r of rows) {
    const city = people[r.id]?.city || 'No city'
    if (!m.has(city)) m.set(city, [])
    m.get(city).push(r)
  }
  return [...m.entries()].sort((a, b) => b[1].length - a[1].length || (b[1][0].wait ?? -1) - (a[1][0].wait ?? -1))
}

function whatsappText(team, lists, people, today) {
  const lines = [`*${team.who} · ${dateLine(today)}*`]
  let n = 0
  for (const { part, rows } of lists) {
    const ready = rows.filter((r) => r.ready && r.actions.length)
    if (!ready.length) continue
    if (part.title) lines.push('', `_${part.title}_`)
    for (const [city, items] of byCity(ready, people)) {
      lines.push('', `*${city}*`)
      for (const r of items) {
        const p = people[r.id]
        n += 1
        const bits = [p.name]
        if (p.kw) bits.push(`${p.kw} kW`)
        if (p.phone) bits.push(p.phone)
        const what = r.actions.length > 1 ? ` (${r.actions.map((a) => ACTION_LABEL[a].replace(/ done$/, '')).join(' + ')})` : ''
        lines.push(`${n}. ${bits.join(' · ')}${what}`)
      }
    }
  }
  if (!n) lines.push('', 'Nothing ready today.')
  return lines.join('\n')
}

export default function TodayPage() {
  const { can } = useAuth()
  const navigate = useNavigate()
  const canWrite = can(PERM.INSTALLATIONS_WRITE)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [team, setTeam] = useState(savedTeam)
  const [district, setDistrict] = useState('')
  const [dealer, setDealer] = useState('')
  const [busy, setBusy] = useState(null)          // `${id}:${action}` being saved
  const [showMessage, setShowMessage] = useState(false)
  const [manageCustomer, setManageCustomer] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await getToday()
      setData(res.data.data)
      setFailed(false)
    } catch {
      setFailed(true)
      toast.error("Couldn't load today's work")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  function pickTeam(id) {
    setTeam(id)
    setShowMessage(false)
    try { localStorage.setItem(TEAM_KEY, id) } catch { /* private window */ }
  }

  const people = useMemo(() => data?.customers || {}, [data])
  const shown = useCallback((id) => {
    const p = people[id]
    return p && (!district || p.district === district) && (!dealer || p.dealer === dealer)
  }, [people, district, dealer])
  const rowsFor = useCallback((job) => (data?.jobs?.[job] || []).filter((r) => shown(r.id)), [data, shown])

  const districts = useMemo(() => [...new Set(Object.values(people).map((p) => p.district).filter(Boolean))].sort(), [people])
  const dealers = useMemo(() => [...new Set(Object.values(people).map((p) => p.dealer).filter(Boolean))].sort(), [people])

  const current = TEAMS.find((t) => t.id === team) || TEAMS[0]
  const lists = partsOf(current).map((part) => ({ part, rows: rowsFor(part.job) }))
  const collect = (data?.collect || []).filter((c) => shown(c.id))
  const collectTotal = collect.reduce((s, c) => s + c.due, 0)

  async function markDone(row, action) {
    const name = people[row.id]?.name
    setBusy(`${row.id}:${action}`)
    let undo
    try {
      if (action === 'group:wiring') {
        await updateInstallationGroup(row.id, 'wiring', { done_keys: data.wiring_keys })
        undo = () => updateInstallationGroup(row.id, 'wiring', {
          done_keys: row.wiring_done || [], completed_date: row.wiring_date || null,
        })
      } else {
        await updateInstallationStep(row.id, action, { status: 'done' })
        undo = () => updateInstallationStep(row.id, action, { status: 'pending' })
      }
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Couldn't save. Try again.")
      setBusy(null)
      return
    }
    setBusy(null)
    await load()
    toast((tt) => (
      <span className="flex items-center gap-3 text-sm">
        <span>{ACTION_LABEL[action]} for {name}.</span>
        <button
          className="font-semibold underline"
          onClick={async () => {
            toast.dismiss(tt.id)
            try { await undo(); toast.success('Undone'); load() } catch { toast.error("Couldn't undo. Fix it on the Installations page.") }
          }}
        >
          Undo
        </button>
      </span>
    ), { duration: 6000 })
  }

  async function copyMessage(text) {
    try {
      await navigator.clipboard.writeText(text)
      toast.success('Copied. Paste it in the team\'s WhatsApp group.')
    } catch {
      toast.error('Select the text and copy it.')
    }
  }

  const counts = (t) => {
    const rows = partsOf(t).flatMap((p) => rowsFor(p.job))
    return { all: rows.length, ready: rows.filter((r) => r.ready).length, blocked: rows.filter((r) => !r.ready).length }
  }
  const fill = (s) => s.replace('{stuck}', `${(data?.stuck_days ?? 10) + 1}+`).replace('{target}', data?.target_days ?? 30)
  const message = data ? whatsappText(current, lists, people, data.today) : ''

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-[#0e1512]">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
        {/* Header */}
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100 flex items-center gap-2">
              <ListChecks className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-400" /> Today
            </h1>
            <p className={`text-xs mt-0.5 ${muted}`}>
              {data ? `${dateLine(data.today)} · what each team can do now` : 'Loading…'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select className={select} value={district} onChange={(e) => setDistrict(e.target.value)} aria-label="District">
              <option value="">All districts</option>
              {districts.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <select className={select} value={dealer} onChange={(e) => setDealer(e.target.value)} aria-label="Dealer">
              <option value="">All dealers</option>
              {dealers.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <button onClick={load} className={`${select} inline-flex items-center gap-1.5`} title="Fetch the latest">
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
            </button>
          </div>
        </div>

        {loading && !data ? (
          <div className="flex justify-center py-16">
            <RefreshCw className="w-6 h-6 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
          </div>
        ) : failed && !data ? (
          <div className={`${card} p-10 text-center text-sm ${muted}`}>
            <AlertCircle className="w-6 h-6 mx-auto mb-2" />
            Couldn't load today's work.{' '}
            <button onClick={load} className="font-semibold text-[#1a3a2a] dark:text-emerald-400 underline">Try again</button>
          </div>
        ) : (
          <>
            {/* Admin strip: buy and collect */}
            {(data.order || data.collect) && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {data.order && (
                  <div className={`${card} p-4 space-y-2 ${data.order.length ? 'border-red-200 dark:border-red-500/30' : ''}`}>
                    <div className="flex items-center justify-between gap-2">
                      <h2 className={`text-xs font-semibold uppercase tracking-wide ${muted} flex items-center gap-1.5`}>
                        <PackageX className="w-4 h-4" /> Order today
                      </h2>
                      <button onClick={() => navigate('/installations')} className="text-xs font-semibold text-[#1a3a2a] dark:text-emerald-400 inline-flex items-center">
                        Inventory <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    {data.order.length ? (
                      <ul className="space-y-1 text-sm">
                        {data.order.map((o) => (
                          <li key={`${o.category}:${o.label}`} className="flex justify-between gap-3">
                            <span className="text-gray-800 dark:text-gray-100">
                              <b className="tabular-nums">{o.order}</b> × {o.label}{o.category === 'inverter' ? ' inverter' : ' panels'}
                            </span>
                            <span className={`text-xs tabular-nums ${muted}`}>need {o.need} · have {Math.max(o.in_stock, 0)}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className={`text-sm ${muted}`}>Stock covers every customer whose structure is up.</p>
                    )}
                    <p className={`text-xs ${muted}`}>For all customers whose structure is up (all districts). Panels follow within a day or two.</p>
                  </div>
                )}
                {data.collect && (
                  <div className={`${card} p-4 space-y-2`}>
                    <div className="flex items-center justify-between gap-2">
                      <h2 className={`text-xs font-semibold uppercase tracking-wide ${muted} flex items-center gap-1.5`}>
                        <HandCoins className="w-4 h-4" /> Collect before panels
                      </h2>
                      <button onClick={() => navigate('/payments')} className="text-xs font-semibold text-[#1a3a2a] dark:text-emerald-400 inline-flex items-center">
                        Request payments <ChevronRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <p className="text-xl font-bold text-gray-900 dark:text-gray-100 tabular-nums">
                      {fmtINR(collectTotal)} <span className={`text-xs font-normal ${muted}`}>from {collect.length} customer{collect.length === 1 ? '' : 's'}</span>
                    </p>
                    <ul className="space-y-1 text-sm">
                      {collect.slice(0, 4).map((c) => (
                        <li key={c.id} className="flex justify-between gap-3">
                          <button className="text-left text-gray-800 dark:text-gray-100 hover:underline truncate" onClick={() => setManageCustomer({ id: c.id, CONSUMER_NAME: people[c.id]?.name })}>
                            {people[c.id]?.name} <span className={`text-xs ${muted}`}>· {people[c.id]?.dealer || 'No dealer'}</span>
                          </button>
                          <span className="tabular-nums whitespace-nowrap">
                            {fmtINR(c.due)}
                            {c.panels_next && <span className={`${chip} ${TONE.bad} ml-1.5`}>panels next</span>}
                          </span>
                        </li>
                      ))}
                    </ul>
                    {collect.length > 4 && <p className={`text-xs ${muted}`}>and {collect.length - 4} more</p>}
                    <p className={`text-xs ${muted}`}>Their share (cost − subsidy) is not fully paid. Panels stay blocked until it is.</p>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-[17rem_minmax(0,1fr)] gap-4 items-start">
              {/* Team list */}
              <nav className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-1 gap-2 lg:sticky lg:top-20" aria-label="Teams">
                {TEAMS.map((t, i) => {
                  const n = counts(t)
                  const active = t.id === current.id
                  return (
                    <div key={t.id} className="contents">
                      {(i === 0 || TEAMS[i - 1].section !== t.section) && (
                        <p className={`col-span-full text-[11px] font-semibold uppercase tracking-wider ${muted} px-1 pt-2`}>{t.section}</p>
                      )}
                      <button
                        onClick={() => pickTeam(t.id)}
                        aria-current={active}
                        className={`text-left rounded-xl border px-3 py-2.5 flex items-center justify-between gap-2 transition-colors ${
                          active
                            ? 'border-[#1a3a2a] dark:border-emerald-500 ring-1 ring-[#1a3a2a] dark:ring-emerald-500 bg-emerald-50/60 dark:bg-emerald-500/10'
                            : 'border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] hover:border-gray-300 dark:hover:border-white/20'
                        }`}
                      >
                        <span className="min-w-0">
                          <span className="block text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">{t.name}</span>
                          <span className={`block text-[11px] ${muted}`}>
                            {t.stuck ? 'customers' : 'ready'}
                            {!t.stuck && n.blocked > 0 && <span className="text-red-600 dark:text-red-400"> · {n.blocked} blocked</span>}
                          </span>
                        </span>
                        <span className={`text-2xl font-bold tabular-nums ${t.stuck && n.all ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100'}`}>
                          {t.stuck ? n.all : n.ready}
                        </span>
                      </button>
                    </div>
                  )
                })}
              </nav>

              {/* Chosen team */}
              <section className={`${card} min-w-0`}>
                <div className="p-4 sm:p-5 border-b border-gray-100 dark:border-white/10 flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">{current.name}</h2>
                    <p className={`text-xs ${muted}`}>{current.who}</p>
                    <p className={`mt-2 text-xs ${muted} bg-gray-50 dark:bg-white/5 rounded-lg px-2.5 py-1.5 inline-block`}>{fill(current.rule)}</p>
                  </div>
                  {!current.stuck && (
                    <button
                      onClick={() => setShowMessage((v) => !v)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:border-[#1a3a2a] dark:hover:border-emerald-500/50"
                    >
                      {showMessage ? <X className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      {showMessage ? 'Close' : 'List for WhatsApp'}
                    </button>
                  )}
                </div>

                {showMessage && !current.stuck && (
                  <div className="mx-4 sm:mx-5 mt-4 p-3 rounded-xl border border-dashed border-gray-300 dark:border-white/15 bg-gray-50 dark:bg-white/5 space-y-2">
                    <textarea
                      readOnly value={message} aria-label="WhatsApp message"
                      className="w-full h-44 text-xs font-mono p-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-800 dark:text-gray-100"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <button onClick={() => copyMessage(message)} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d]">
                        <Copy className="w-3.5 h-3.5" /> Copy
                      </button>
                      <span className={`text-xs ${muted}`}>Only jobs that are ready are listed.</span>
                    </div>
                  </div>
                )}

                {lists.map(({ part, rows }) => (
                  <div key={part.job} className="px-4 sm:px-5 pb-4">
                    {part.title && (
                      <h3 className={`mt-4 text-xs font-semibold uppercase tracking-wide ${muted}`}>
                        {part.title} <span className="normal-case font-normal tracking-normal">· {part.sub} · {rows.length}</span>
                      </h3>
                    )}
                    {rows.length === 0 ? (
                      <p className={`py-8 text-center text-sm ${muted}`}>Nothing here right now.</p>
                    ) : byCity(rows, people).map(([city, items]) => (
                      <div key={city}>
                        <p className="pt-3 pb-1 text-xs font-semibold text-[#1a3a2a] dark:text-emerald-400">
                          {city} <span className={`font-normal ${muted}`}>· {people[items[0].id]?.district || ''} · {items.length}</span>
                        </p>
                        <ul className="divide-y divide-gray-100 dark:divide-white/5">
                          {items.map((r) => (
                            <Row
                              key={r.id}
                              r={r}
                              p={people[r.id]}
                              since={part.since}
                              team={current}
                              target={data.target_days}
                              canWrite={canWrite}
                              busy={busy}
                              onDone={markDone}
                              onOpen={() => setManageCustomer({ id: r.id, CONSUMER_NAME: people[r.id]?.name })}
                            />
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                ))}
              </section>
            </div>

            {data.on_hold > 0 && (
              <p className={`text-xs ${muted}`}>
                {data.on_hold} customer{data.on_hold === 1 ? ' is' : 's are'} on hold and left out of this page.
              </p>
            )}
          </>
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

function Row({ r, p, since, team, target, canWrite, busy, onDone, onOpen }) {
  const dayTone = p.day == null ? null : p.day > target ? 'bad' : p.day > target - 10 ? 'warn' : 'plain'
  return (
    <li className="py-3 grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(0,1fr)_5.5rem_auto] gap-x-4 gap-y-2 items-center">
      <div className="min-w-0">
        <p className={`text-sm font-semibold ${r.ready ? 'text-gray-900 dark:text-gray-100' : 'text-gray-500 dark:text-gray-400'}`}>
          {p.name}
          <span className={`ml-2 text-xs font-normal ${muted}`}>
            {[p.kw ? `${p.kw} kW` : null, p.dealer].filter(Boolean).join(' · ')}
          </span>
        </p>
        <p className={`text-xs ${muted} flex flex-wrap items-center gap-x-2`}>
          {[p.panels, p.inverter ? `${p.inverter} inverter` : null].filter(Boolean).join(' · ')}
          {p.phone && (
            <a href={`tel:${p.phone}`} className="inline-flex items-center gap-1 tabular-nums hover:text-[#1a3a2a] dark:hover:text-emerald-400">
              <Phone className="w-3 h-3" />{p.phone}
            </a>
          )}
        </p>
        <div className="flex flex-wrap gap-1.5 mt-1.5">
          {!r.ready && <span className={`${chip} ${TONE.bad}`}>Blocked</span>}
          {r.office && Object.entries(r.office).map(([k, done]) => (
            <span key={k} className={`${chip} ${done ? `${TONE.ok} line-through` : TONE.plain}`}>{OFFICE_LABEL[k]}</span>
          ))}
          {r.last_step && <span className={`${chip} ${TONE.bad}`}>Last done: {r.last_step}</span>}
          {r.notes.map((n, i) => <span key={i} className={`${chip} ${TONE[n.tone] || TONE.plain}`}>{n.text}</span>)}
          {dayTone && team.id !== 'subsidy' && (
            <span className={`${chip} ${TONE[dayTone]}`}>Day {p.day} of {target}</span>
          )}
        </div>
      </div>
      <div className="text-right leading-tight">
        {r.wait == null ? (
          <span className={`text-xs ${muted}`}>no date</span>
        ) : (
          <>
            <span className={`text-lg font-bold tabular-nums ${r.late ? 'text-red-600 dark:text-red-400' : 'text-gray-900 dark:text-gray-100'}`}>{r.wait}</span>
            <span className={`text-xs ${muted}`}> {r.wait === 1 ? 'day' : 'days'}</span>
            <span className={`block text-[11px] ${muted}`}>{since}</span>
          </>
        )}
      </div>
      <div className="col-span-full sm:col-span-1 flex flex-wrap gap-1.5 sm:justify-end">
        {canWrite && r.actions.map((a) => (
          <button
            key={a}
            disabled={!!busy}
            onClick={() => onDone(r, a)}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 whitespace-nowrap"
          >
            {busy === `${r.id}:${a}` ? 'Saving…' : ACTION_LABEL[a]}
          </button>
        ))}
        <button onClick={onOpen} className="px-3 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:border-[#1a3a2a] dark:hover:border-emerald-500/50">
          Open
        </button>
      </div>
    </li>
  )
}
