import { useCallback, useEffect, useState } from 'react'
import { Phone, RefreshCw, Check } from 'lucide-react'
import toast from 'react-hot-toast'
import { getPlan, setPlanResult } from '../../api/today'
import { card, muted, chip, TONE, btnPrimary, btnPlain, shortDate, dateLine, addDays } from './shared'

// Team's day: one team's plan for a day, in visit order, laid out for a phone.
// Done ticks the job's checklist steps (with Undo); Couldn't do asks for a
// reason and puts the job back on the Plan tab as "Missed". No money is shown.

const TEAM_KEY = 'today.dayTeam'

export default function TeamDayTab({ data, canWrite, reloadToday, onOpen }) {
  const teams = data.plan_teams || []
  const days = [-1, 0, 1].map((n) => addDays(data.today, n))
  const [day, setDay] = useState(data.today)
  const [team, setTeam] = useState(() => {
    try { return localStorage.getItem(TEAM_KEY) || 'fitting' } catch { return 'fitting' }
  })
  const [plan, setPlan] = useState(null)
  const [loading, setLoading] = useState(false)
  const [asking, setAsking] = useState(null)       // item id waiting for a reason
  const [busy, setBusy] = useState(null)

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

  function pickTeam(key) {
    setTeam(key)
    setAsking(null)
    try { localStorage.setItem(TEAM_KEY, key) } catch { /* private window */ }
  }

  async function result(item, status, reason) {
    setBusy(item.id)
    try {
      await setPlanResult(item.id, { status, reason })
      setAsking(null)
      if (status === 'done') toast.success(`${item.customer.name}: ${item.what} done`)
      // Done / Undo tick or un-tick the job's steps; Couldn't do changes only
      // the row's mark. Stock steps reload the whole Today board.
      await Promise.all([load(), reloadToday(item.customer_id, status === 'missed' ? [] : item.actions)])
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Couldn't save. Try again.")
    } finally {
      setBusy(null)
    }
  }

  const t = teams.find((x) => x.key === team) || teams[0]
  const items = (plan?.items || []).filter((i) => i.team === t?.key)
  const done = items.filter((i) => i.status === 'done').length
  const reasons = plan?.reasons || []

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[26rem_minmax(0,1fr)] gap-6 items-start">
      <div className="w-full max-w-md mx-auto lg:mx-0 rounded-3xl overflow-hidden border border-gray-200 dark:border-white/10 shadow-sm bg-gray-50 dark:bg-[#0e1512]">
        <div className="bg-[#1a3a2a] text-white p-4 space-y-2.5">
          <div className="flex gap-1">
            {days.map((d, i) => (
              <button
                key={d}
                onClick={() => { setDay(d); setAsking(null) }}
                className={`flex-1 px-2 py-1.5 rounded-lg text-xs font-semibold ${day === d ? 'bg-white/25' : 'bg-white/10 text-white/70'}`}
              >
                {i === 0 ? 'Yesterday' : i === 1 ? 'Today' : 'Tomorrow'}
              </button>
            ))}
          </div>
          <p className="text-xs text-white/70">{dateLine(day)}</p>
          <select
            value={t?.key || ''}
            onChange={(e) => pickTeam(e.target.value)}
            aria-label="Team"
            className="w-full rounded-lg bg-white/15 text-white px-2.5 py-2 text-sm font-semibold focus:outline-none [&>option]:text-gray-900"
          >
            {teams.map((x) => <option key={x.key} value={x.key}>{x.name}</option>)}
          </select>
          <div className="flex justify-between text-xs">
            <span>{done} of {items.length} done</span>
            {loading && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
          </div>
          <div className="h-1.5 rounded-full bg-white/20 overflow-hidden">
            <div className="h-full bg-emerald-300 rounded-full" style={{ width: `${items.length ? (done / items.length) * 100 : 0}%` }} />
          </div>
        </div>

        <ol className="p-3 space-y-2.5">
          {items.length === 0 && (
            <li className={`${card} p-6 text-center text-sm ${muted}`}>Nothing planned for this team on {shortDate(day)}. Plan it in the Plan tab.</li>
          )}
          {items.map((i, n) => (
            <li key={i.id} className={`${card} p-3.5 space-y-2 ${i.status === 'done' ? 'opacity-75' : ''}`}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className={`text-xs ${muted}`}>{n + 1} · {i.customer.city || 'No city'}</p>
                  <button
                    onClick={() => onOpen(i.customer_id)}
                    className={`text-base font-bold text-gray-900 dark:text-gray-100 text-left hover:underline ${i.status === 'done' ? 'line-through' : ''}`}
                  >
                    {i.customer.name}
                  </button>
                </div>
                <span className={`${chip} ${TONE.acc}`}>{i.what}</span>
              </div>
              <p className={`text-xs ${muted} flex flex-wrap items-center gap-x-2`}>
                {i.customer.kw ? <span>{i.customer.kw} kW</span> : null}
                {i.customer.phone && (
                  <a href={`tel:${i.customer.phone}`} className="inline-flex items-center gap-1 tabular-nums hover:text-[#1a3a2a] dark:hover:text-emerald-400">
                    <Phone className="w-3 h-3" />{i.customer.phone}
                  </a>
                )}
              </p>

              {i.status === 'done' ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`${chip} ${TONE.ok} inline-flex items-center gap-1`}>
                    <Check className="w-3 h-3" /> Done{i.result_by_name ? ` · ${i.result_by_name}` : ' · ticked on the checklist'}
                  </span>
                  {i.recorded && canWrite && (
                    <button disabled={busy === i.id} onClick={() => result(i, 'planned')} className={btnPlain}>Undo</button>
                  )}
                </div>
              ) : i.status === 'missed' && i.recorded ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`${chip} ${TONE.bad}`}>Not done: {i.reason}</span>
                  {canWrite && <button disabled={busy === i.id} onClick={() => result(i, 'planned')} className={btnPlain}>Undo</button>}
                </div>
              ) : asking === i.id ? (
                <div className="space-y-2">
                  <p className={`text-xs ${muted}`}>Why couldn't it be done?</p>
                  <div className="flex flex-wrap gap-1.5">
                    {reasons.map((r) => (
                      <button
                        key={r}
                        disabled={busy === i.id}
                        onClick={() => result(i, 'missed', r)}
                        className="px-2.5 py-1.5 text-xs rounded-full border border-gray-200 dark:border-white/10 bg-gray-50 dark:bg-white/5 hover:border-red-400 hover:text-red-600"
                      >
                        {r}
                      </button>
                    ))}
                  </div>
                  <button onClick={() => setAsking(null)} className={btnPlain}>Cancel</button>
                </div>
              ) : (
                <>
                  {i.status === 'missed' && <span className={`${chip} ${TONE.warn}`}>Not marked yet</span>}
                  {canWrite && (
                    <div className="grid grid-cols-2 gap-2">
                      <button disabled={busy === i.id} onClick={() => result(i, 'done')} className={`${btnPrimary} py-2.5 text-sm`}>
                        {busy === i.id ? 'Saving…' : '✓ Done'}
                      </button>
                      <button disabled={busy === i.id} onClick={() => setAsking(i.id)} className={`${btnPlain} py-2.5 text-sm`}>Couldn't do</button>
                    </div>
                  )}
                </>
              )}
            </li>
          ))}
        </ol>
      </div>

      <div className="space-y-3">
        {[
          ['What the team sees', 'Only their own list for the day, in visit order, with phone numbers. No prices or payments. It is the list from the Plan tab: change it there and it changes here.'],
          ['Done', "Ticks the job's steps on the customer's checklist with today's date. The customer moves on to the next list on Ready now (panels done → Office papers). Undo puts the steps back."],
          ["Couldn't do", 'One tap for the reason. The job comes back at the top of the Plan tab as "Missed", so it gets planned again. A job nobody marks by the end of its day counts as missed too ("Not marked").'],
          ['Who can use it', 'Admins for now. To let team leaders mark their own jobs on their phones, give the installation role the Today page later.'],
        ].map(([title, text]) => (
          <div key={title} className={`${card} p-4`}>
            <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">{title}</h3>
            <p className={`text-sm ${muted} mt-1`}>{text}</p>
          </div>
        ))}
      </div>
    </div>
  )
}
