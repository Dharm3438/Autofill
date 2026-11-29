import { useCallback, useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import toast from 'react-hot-toast'
import { getReview } from '../../api/today'
import { card, muted, chip, TONE, btnPlain, shortDate, addDays } from './shared'

// How it went: planned vs done for one day per team, missed jobs with their
// reasons, the 7 days up to that day, and the most common reasons this month.

export default function ReviewTab({ data, onOpen, onPlan }) {
  const [day, setDay] = useState(addDays(data.today, -1))
  const [review, setReview] = useState(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await getReview(day)
      setReview(res.data.data)
    } catch {
      toast.error("Couldn't load the review")
    } finally {
      setLoading(false)
    }
  }, [day])
  useEffect(() => { load() }, [load])

  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0)
  const missed = review?.teams.flatMap((t) => t.missed.map((m) => ({ ...m, team: t.name }))) || []

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={() => setDay(addDays(day, -1))} className={btnPlain}>← Earlier</button>
        <input
          type="date"
          value={day}
          max={data.today}
          onChange={(e) => e.target.value && setDay(e.target.value)}
          className="px-3 py-1.5 text-sm rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200"
          aria-label="Day"
        />
        <button onClick={() => setDay(addDays(day, 1))} disabled={day >= data.today} className={btnPlain}>Later →</button>
        <span className={`text-sm font-semibold text-gray-900 dark:text-gray-100`}>{shortDate(day)}</span>
        {loading && <RefreshCw className="w-4 h-4 animate-spin text-[#1a3a2a] dark:text-emerald-400" />}
      </div>

      {review && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[
              [`${review.day.done} / ${review.day.planned}`, `Jobs done on ${shortDate(day)}`],
              [`${pct(review.week.done, review.week.planned)}%`, `Done in the 7 days to ${shortDate(day)} (${review.week.done} of ${review.week.planned})`],
              [review.day.missed, 'Missed that day, back on the Plan tab'],
              [review.teams.reduce((s, t) => s + t.open, 0), 'Still open (day not over yet)'],
            ].map(([v, l]) => (
              <div key={l} className={`${card} p-4`}>
                <p className="text-2xl font-bold text-gray-900 dark:text-gray-100 tabular-nums">{v}</p>
                <p className={`text-xs ${muted}`}>{l}</p>
              </div>
            ))}
          </div>

          <div className={`${card} overflow-x-auto`}>
            <table className="w-full text-sm">
              <thead>
                <tr className={`text-[11px] uppercase tracking-wide ${muted}`}>
                  <th className="text-left font-semibold px-4 py-2.5">Team</th>
                  <th className="text-left font-semibold px-4 py-2.5">Done</th>
                  <th className="text-right font-semibold px-4 py-2.5">Planned</th>
                  <th className="text-left font-semibold px-4 py-2.5">Missed and why</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                {review.teams.map((t) => (
                  <tr key={t.key} className="align-top">
                    <td className="px-4 py-2.5 font-semibold text-gray-900 dark:text-gray-100 whitespace-nowrap">{t.name}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <span className="inline-block w-20 h-1.5 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden align-middle mr-2">
                        <span className="block h-full bg-emerald-600" style={{ width: `${pct(t.done, t.planned)}%` }} />
                      </span>
                      <span className="tabular-nums">{t.done}</span>
                    </td>
                    <td className="px-4 py-2.5 text-right tabular-nums">{t.planned}</td>
                    <td className="px-4 py-2.5">
                      {!t.planned ? <span className={`text-xs ${muted}`}>Nothing planned</span>
                        : t.missed.length ? (
                          <div className="flex flex-wrap gap-1.5">
                            {t.missed.map((m) => (
                              <button key={m.customer_id} onClick={() => onOpen(m.customer_id)} className={`${chip} ${TONE.bad} hover:underline`}>
                                {m.name}{m.city ? `, ${m.city}` : ''} · {m.reason}
                              </button>
                            ))}
                          </div>
                        ) : t.open ? <span className={`${chip} ${TONE.plain}`}>{t.open} still open</span>
                          : <span className={`${chip} ${TONE.ok}`}>All done</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className={`${card} p-4 space-y-2`}>
              <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">Most common reasons, last 30 days</h3>
              {review.reasons.length ? (
                <div className="flex flex-wrap gap-1.5">
                  {review.reasons.map((r) => <span key={r.reason} className={`${chip} ${TONE.plain}`}>{r.reason} · {r.count}</span>)}
                </div>
              ) : <p className={`text-sm ${muted}`}>Nothing missed. Good going.</p>}
              <p className={`text-xs ${muted}`}>"Customer not home" → call the evening before. "Material not there" → order earlier (Order today on Ready now).</p>
            </div>
            <div className={`${card} p-4 space-y-2`}>
              <h3 className="text-sm font-bold text-gray-900 dark:text-gray-100">Missed jobs</h3>
              {missed.length ? (
                <p className={`text-sm ${muted}`}>{missed.length} job{missed.length === 1 ? ' was' : 's were'} missed on {shortDate(day)}. Until they are planned again they wait at the top of the Plan tab, marked "Missed".</p>
              ) : <p className={`text-sm ${muted}`}>No missed jobs on {shortDate(day)}.</p>}
              <button onClick={onPlan} className={btnPlain}>Go to Plan</button>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
