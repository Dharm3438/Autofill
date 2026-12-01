import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowUp, X, Send, Copy, RefreshCw, MapPin } from 'lucide-react'
import toast from 'react-hot-toast'
import { getPlan, addPlanItem, removePlanItem, orderPlan } from '../../api/today'
import {
  card, muted, chip, TONE, btnPrimary, btnPlain, PLAN_JOBS,
  shortDate, addDays, copyText,
} from './shared'

// Plan tab: pick ready jobs (left, from the Today answer) for a day and team
// (right). Each team card shows the visit order and a rough daily capacity,
// suggests other ready jobs in a town the team already visits, and builds one
// WhatsApp message per team.

const JOB_LABEL = {
  structure: 'Structure', grouting: 'Grouting', painting: 'Colour', wiring: 'Wiring',
  inverter: 'Inverter', panels: 'Panels', office: 'Office', net_meter: 'Net meter',
}
const ACTION_SHORT = {
  structure: 'Structure', cement_grouting: 'Grouting', painting: 'Colour', 'group:wiring': 'Wiring',
  inverter: 'Inverter', panels: 'Panels', dcr_ready: 'DCR ready', rts_upload: 'RTS upload',
  document_upload: 'Documents upload', net_meter: 'Net meter',
}
const whatOf = (actions) => actions.map((a) => ACTION_SHORT[a] || a).join(' + ')

export default function PlanTab({ data, shown, reloadToday, onOpen }) {
  const teams = useMemo(() => data.plan_teams || [], [data])
  const days = [0, 1, 2, 3].map((n) => addDays(data.today, n))
  const [day, setDay] = useState(days[1])
  const [plan, setPlan] = useState(null)
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState('')      // '' = all teams
  const [busy, setBusy] = useState(false)
  const [showMessages, setShowMessages] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await getPlan(day)
      setPlan(res.data.data)
    } catch {
      toast.error("Couldn't load the plan")
    } finally {
      setLoading(false)
    }
  }, [day])
  useEffect(() => { load() }, [load])

  const people = data.customers
  const teamOfJob = useMemo(() => Object.fromEntries(teams.flatMap((t) => t.jobs.map((j) => [j, t.key]))), [teams])

  // Ready jobs not planned yet; missed ones first. Blocked ones are counted.
  const backlog = useMemo(() => {
    const out = []
    for (const job of PLAN_JOBS) {
      for (const r of data.jobs[job] || []) {
        if (!shown(r.id) || r.planned) continue
        out.push({ ...r, job, team: teamOfJob[job] })
      }
    }
    return out
  }, [data, shown, teamOfJob])
  const visible = backlog.filter((r) => !filter || r.team === filter)
  const plannable = visible.filter((r) => r.ready && r.actions.length)
  const missed = plannable.filter((r) => r.missed).sort((a, b) => (b.wait ?? 0) - (a.wait ?? 0))
  const rest = plannable.filter((r) => !r.missed)
  const blockedCount = (key) => visible.filter((r) => r.team === key && !(r.ready && r.actions.length)).length

  const itemsOf = (key) => (plan?.items || []).filter((i) => i.team === key)

  async function add(r) {
    setBusy(true)
    try {
      const res = await addPlanItem({ date: day, customer_id: r.id, job: r.job, actions: r.actions })
      toast.success(`${people[r.id]?.name}: ${res.data.message || 'added'}`)
      // Only this customer's "planned" mark changes on the Today board.
      await Promise.all([load(), reloadToday(r.id)])
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Couldn't add it")
    } finally {
      setBusy(false)
    }
  }

  async function remove(item) {
    setBusy(true)
    try {
      await removePlanItem(item.id)
      await Promise.all([load(), reloadToday(item.customer_id)])
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Couldn't remove it")
    } finally {
      setBusy(false)
    }
  }

  async function moveUp(teamKey, item) {
    const ids = itemsOf(teamKey).map((i) => i.id)
    const i = ids.indexOf(item.id)
    if (i <= 0) return
    ;[ids[i - 1], ids[i]] = [ids[i], ids[i - 1]]
    // Show the new order straight away; the server only stores it.
    const rank = new Map(ids.map((id, n) => [id, n]))
    setPlan((p) => ({
      ...p,
      items: p.items.map((it) => (rank.has(it.id) ? { ...it, order: rank.get(it.id) } : it))
        .sort((a, b) => a.team.localeCompare(b.team) || a.order - b.order || a.id.localeCompare(b.id)),
    }))
    setBusy(true)
    try {
      await orderPlan({ date: day, team: teamKey, ids })
    } catch {
      toast.error("Couldn't move it")
      load()
    } finally {
      setBusy(false)
    }
  }

  function message(t) {
    const lines = [`*${t.name} · ${shortDate(day)}*`]
    itemsOf(t.key).forEach((i, n) => {
      const c = i.customer
      lines.push(`${n + 1}. ${[c.name, c.city].filter(Boolean).join(', ')} · ${i.what}${c.kw ? ` · ${c.kw} kW` : ''}${c.phone ? ` · ${c.phone}` : ''}`)
    })
    lines.push('Please reply when each one is done.')
    return lines.join('\n')
  }

  const jobRow = (r) => {
    const p = people[r.id] || {}
    return (
      <li key={`${r.job}:${r.id}`} className="py-2 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <button onClick={() => onOpen(r.id)} className="text-sm font-semibold text-gray-900 dark:text-gray-100 hover:underline text-left">
            {p.name}
          </button>
          <span className={`ml-1.5 text-xs ${muted}`}>{[p.city, p.kw ? `${p.kw} kW` : null].filter(Boolean).join(' · ')}</span>
          <div className="flex flex-wrap gap-1 mt-1">
            <span className={`${chip} ${TONE.acc}`}>{whatOf(r.actions)}</span>
            {r.missed && <span className={`${chip} ${TONE.bad}`}>Missed {shortDate(r.missed.date)} · {r.missed.reason}</span>}
            {r.notes.filter((n) => n.tone === 'warn').map((n, i) => <span key={i} className={`${chip} ${TONE.warn}`}>{n.text}</span>)}
          </div>
        </div>
        <span className={`text-xs tabular-nums ${r.late ? 'text-red-600 dark:text-red-400 font-semibold' : muted}`}>{r.wait ?? '–'}d</span>
        <button disabled={busy} onClick={() => add(r)} className={btnPrimary}>+ {shortDate(day).split(' ')[0].replace(',', '')}</button>
      </li>
    )
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[22rem_minmax(0,1fr)] gap-4 items-start">
      {/* Ready jobs not planned yet */}
      <aside className={`${card} p-4 space-y-3 lg:sticky lg:top-20 lg:max-h-[calc(100vh-6rem)] lg:overflow-y-auto`}>
        <div>
          <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100">Ready jobs not planned yet</h2>
          <p className={`text-xs ${muted}`}>From Ready now, longest waiting first. Missed jobs come back on top.</p>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[{ key: '', name: 'All' }, ...teams].map((t) => (
            <button
              key={t.key || 'all'}
              onClick={() => setFilter(t.key)}
              className={`px-2.5 py-1 text-xs rounded-full border ${
                filter === t.key ? 'bg-[#1a3a2a] border-[#1a3a2a] text-white' : `border-gray-200 dark:border-white/10 ${muted}`
              }`}
            >
              {t.name.replace(' team', '')}
            </button>
          ))}
        </div>
        {missed.length > 0 && (
          <div>
            <p className="text-[11px] font-semibold uppercase tracking-wider text-red-600 dark:text-red-400">Missed, plan again · {missed.length}</p>
            <ul className="divide-y divide-gray-100 dark:divide-white/5">{missed.map(jobRow)}</ul>
          </div>
        )}
        {teams.filter((t) => !filter || t.key === filter).map((t) => {
          const list = rest.filter((r) => r.team === t.key)
          const blocked = blockedCount(t.key)
          if (!list.length && !blocked) return null
          return (
            <div key={t.key}>
              <p className={`text-[11px] font-semibold uppercase tracking-wider ${muted}`}>{t.name} · {list.length}</p>
              <ul className="divide-y divide-gray-100 dark:divide-white/5">{list.map(jobRow)}</ul>
              {blocked > 0 && <p className={`text-xs ${muted} pt-1`}>{blocked} more blocked (see Ready now)</p>}
            </div>
          )
        })}
        {!plannable.length && <p className={`text-sm ${muted} py-4 text-center`}>Everything ready is planned.</p>}
      </aside>

      {/* The day's plan per team */}
      <div className="space-y-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">Plan for {shortDate(day)}</h2>
            <p className={`text-xs ${muted}`}>Each team's list in visit order. Jobs in the same town together save a trip.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-xl border border-gray-200 dark:border-white/10 overflow-hidden bg-white dark:bg-[#16201b]" role="group" aria-label="Day">
              {days.map((d, i) => (
                <button
                  key={d}
                  onClick={() => { setDay(d); setShowMessages(false) }}
                  className={`px-3 py-1.5 text-xs font-semibold ${day === d ? 'bg-[#1a3a2a] text-white' : muted}`}
                >
                  {i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : shortDate(d)}
                </button>
              ))}
            </div>
            <button onClick={() => setShowMessages((v) => !v)} className={`${btnPrimary} inline-flex items-center gap-1.5`}>
              <Send className="w-3.5 h-3.5" /> Messages for teams
            </button>
            {loading && <RefreshCw className="w-4 h-4 animate-spin text-[#1a3a2a] dark:text-emerald-400" />}
          </div>
        </div>

        {showMessages && (
          <div className={`${card} p-4 space-y-3`}>
            <p className={`text-xs ${muted}`}>One message per team. Copy it into the team's WhatsApp group.</p>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {teams.filter((t) => itemsOf(t.key).length).map((t) => (
                <div key={t.key} className="rounded-xl border border-gray-200 dark:border-white/10 bg-gray-50 dark:bg-white/5 p-3 space-y-2">
                  <p className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t.name}</p>
                  <pre className="whitespace-pre-wrap text-xs font-mono text-gray-700 dark:text-gray-200">{message(t)}</pre>
                  <button onClick={() => copyText(message(t), toast)} className={`${btnPlain} inline-flex items-center gap-1.5`}>
                    <Copy className="w-3.5 h-3.5" /> Copy
                  </button>
                </div>
              ))}
              {!plan?.items?.length && <p className={`text-sm ${muted}`}>Nothing planned for this day yet.</p>}
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {teams.map((t) => {
            const items = itemsOf(t.key)
            const over = items.length > t.capacity
            const full = items.length === t.capacity
            const towns = [...new Set(items.map((i) => i.customer.city).filter(Boolean))]
            const suggestion = t.key === 'office' ? null : backlog.find(
              (r) => r.team === t.key && r.ready && r.actions.length && towns.includes(people[r.id]?.city),
            )
            return (
              <div key={t.key} className={`${card} p-4 space-y-2.5`}>
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">{t.name}</h3>
                    {t.who && <p className={`text-xs ${muted}`}>{t.who}</p>}
                  </div>
                  <span className={`${chip} ${over ? TONE.bad : full ? TONE.warn : TONE.plain} tabular-nums`}>{items.length} / {t.capacity}</span>
                </div>
                <div className="h-1.5 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden">
                  <div
                    className={`h-full rounded-full ${over ? 'bg-red-500' : full ? 'bg-amber-500' : 'bg-emerald-600'}`}
                    style={{ width: `${Math.min(100, (items.length / t.capacity) * 100)}%` }}
                  />
                </div>
                <p className={`text-xs ${muted} flex justify-between`}>
                  <span>About {t.capacity} a day</span>
                  <span>{over ? <b className="text-red-600 dark:text-red-400">{items.length - t.capacity} too many</b> : full ? 'Full' : `${t.capacity - items.length} free`}</span>
                </p>
                {towns.length > 1 && t.key !== 'office' && (
                  <p className={`${chip} ${TONE.warn} inline-flex items-center gap-1`}><MapPin className="w-3 h-3" /> {towns.length} towns: {towns.join(', ')}</p>
                )}
                {items.length ? (
                  <ol className="space-y-1.5">
                    {items.map((i, n) => (
                      <li key={i.id} className="flex items-center gap-2 rounded-lg bg-gray-50 dark:bg-white/5 px-2.5 py-2">
                        <span className={`w-5 h-5 flex-shrink-0 rounded-md bg-white dark:bg-[#16201b] text-[11px] font-bold grid place-items-center ${muted}`}>{n + 1}</span>
                        <div className="min-w-0 flex-1">
                          <button onClick={() => onOpen(i.customer_id)} className="text-sm font-semibold text-gray-900 dark:text-gray-100 hover:underline text-left truncate">
                            {i.customer.name}
                          </button>
                          <p className={`text-[11px] ${muted}`}>{[i.customer.city, i.what].filter(Boolean).join(' · ')}</p>
                        </div>
                        {i.status === 'done' && <span className={`${chip} ${TONE.ok}`}>Done</span>}
                        {i.status === 'missed' && <span className={`${chip} ${TONE.bad}`}>Missed · {i.reason}</span>}
                        {i.status === 'planned' && n > 0 && (
                          <button disabled={busy} onClick={() => moveUp(t.key, i)} className={`p-1 rounded ${muted} hover:text-gray-900 dark:hover:text-gray-100`} title="Move up" aria-label="Move up">
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {i.status !== 'done' && (
                          <button disabled={busy} onClick={() => remove(i)} className={`p-1 rounded ${muted} hover:text-red-600`} title="Remove" aria-label="Remove">
                            <X className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </li>
                    ))}
                  </ol>
                ) : (
                  <p className={`text-xs ${muted} text-center border border-dashed border-gray-200 dark:border-white/10 rounded-lg py-3`}>
                    Nothing planned. Add jobs from the left.
                  </p>
                )}
                {suggestion && (
                  <div className="flex flex-wrap items-center gap-2 text-xs rounded-lg bg-emerald-50 dark:bg-emerald-500/10 text-[#1a3a2a] dark:text-emerald-300 px-2.5 py-1.5">
                    <span>Same trip: also ready in {people[suggestion.id]?.city}: <b>{people[suggestion.id]?.name}</b> ({JOB_LABEL[suggestion.job]})</span>
                    <button disabled={busy} onClick={() => add(suggestion)} className={btnPlain}>Add</button>
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
