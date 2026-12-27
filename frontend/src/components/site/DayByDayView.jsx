import { useEffect, useMemo, useState } from 'react'
import { Loader2, Search, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { siteWorkDays } from '../../api/site'
import SimilarBadge from '../SimilarBadge'
import { CHIP_PARTS, PART_LABELS, control, selectCls, sentText, td, th, ymd } from '../../utils/siteWork'

// Site work → Day by day: what was done on each day, one row per customer and
// worker (GET /api/site-work/days). A job is on the day the work was done, not
// the day its photos came; steps ticked in Manage without photos are listed
// too, marked "No photos". The job counts are filters, applied here.

const PERIODS = [['two', 'Today & yesterday'], ['week', 'Last 7 days'], ['one', 'One day'], ['custom', 'Dates']]
const PARTS = CHIP_PARTS.map(([part]) => part)

function daysAgo(n) {
  const d = new Date()
  d.setDate(d.getDate() - n)
  return ymd(d)
}

const shortDay = (value) => new Date(`${value}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })

function dayTitle(value) {
  const d = new Date(`${value}T00:00:00`)
  const text = d.toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' })
  if (value === daysAgo(0)) return ['Today', text]
  if (value === daysAgo(1)) return ['Yesterday', text]
  return [text, '']
}

// Every day from `from` to `to`, latest first.
function eachDay(from, to) {
  const out = []
  for (const d = new Date(`${to}T00:00:00`); ymd(d) >= from; d.setDate(d.getDate() - 1)) out.push(ymd(d))
  return out
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

function jobDetail(j) {
  if (j.steps) return `only ${j.steps.join(', ')}`
  if (j.part === 'panels') return j.units ? plural(j.units, 'panel') : ''
  if (j.part === 'inverter' && j.sent) return j.sent.serial ? 'serial no. received' : 'serial no. missing'
  return sentText(j.part, j.sent)
}

function Jobs({ row }) {
  return (
    <ul className="space-y-0.5">
      {row.jobs.map((j) => {
        const detail = jobDetail(j)
        return (
          <li key={j.part}>
            <span className="font-semibold text-gray-900 dark:text-gray-100">{PART_LABELS[j.part]}</span>
            {detail && <span className="text-gray-600 dark:text-gray-400"> · {detail}</span>}
            {j.late && <span className="text-amber-700 dark:text-amber-400"> · photos sent {j.late === daysAgo(0) ? 'today' : shortDay(j.late)}</span>}
          </li>
        )
      })}
    </ul>
  )
}

function NoPhotos() {
  return (
    <span title="Ticked in Manage. Nothing was sent from a site link."
      className="inline-flex h-5 items-center px-2 rounded-full text-[11px] font-semibold whitespace-nowrap bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300">
      Ticked in Manage · no photos
    </span>
  )
}

function DaySection({ value, rows, part, setPart, onOpen }) {
  const [title, sub] = dayTitle(value)
  const counts = {}
  let units = 0
  for (const r of rows) {
    for (const j of r.jobs) {
      counts[j.part] = (counts[j.part] || 0) + 1
      units += j.units || 0
    }
  }
  const jobs = Object.values(counts).reduce((a, b) => a + b, 0)
  const customers = new Set(rows.map((r) => r.id)).size
  const shown = part
    ? rows.map((r) => ({ ...r, jobs: r.jobs.filter((j) => j.part === part) })).filter((r) => r.jobs.length)
    : rows

  return (
    <section className="border-b border-gray-200 dark:border-white/10 last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 sm:px-4 pt-4 pb-2.5">
        <h2 className="text-base font-bold text-gray-900 dark:text-gray-100">
          {title}{sub && <span className="font-normal text-[13px] text-gray-500 dark:text-gray-400"> · {sub}</span>}
        </h2>
        {jobs > 0 && (
          <span className="text-[13px] text-gray-600 dark:text-gray-400">{plural(jobs, 'job')} at {plural(customers, 'customer')}</span>
        )}
        <div className="flex flex-wrap gap-1.5">
          {PARTS.filter((p) => counts[p]).map((p) => (
            <button key={p} type="button" aria-pressed={part === p} onClick={() => setPart(part === p ? '' : p)}
              className={`h-7 px-2.5 rounded-full text-xs font-semibold border tabular-nums ${part === p
                ? 'bg-[#1a3a2a] border-[#1a3a2a] text-white dark:bg-emerald-500 dark:border-emerald-500 dark:text-[#0f2419]'
                : 'bg-white dark:bg-transparent border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-300 hover:border-gray-400'}`}>
              {PART_LABELS[p]} {counts[p]}{p === 'panels' && units ? ` (${plural(units, 'panel')})` : ''}
            </button>
          ))}
        </div>
      </div>

      {!shown.length ? (
        <p className="px-3 sm:px-4 pb-4 text-[13px] text-gray-500 dark:text-gray-400">
          {part && rows.length ? `No ${PART_LABELS[part].toLowerCase()} work this day.` : 'No site work recorded.'}
        </p>
      ) : (
        <>
          <table className="hidden md:table w-full table-fixed text-[13px]">
            <thead>
              <tr>
                <th scope="col" className={`${th} w-[30%]`}>Customer</th>
                <th scope="col" className={th}>Work done</th>
                <th scope="col" className={`${th} w-[18%]`}>Worker</th>
                <th scope="col" className={`${th} w-[16%] hidden xl:table-cell`}>Dealer</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.key} onClick={() => onOpen(r.id)} className="cursor-pointer hover:bg-gray-50/80 dark:hover:bg-white/[.03]">
                  <td className={td}>
                    <button type="button" onClick={(e) => { e.stopPropagation(); onOpen(r.id) }}
                      className="font-semibold text-gray-900 dark:text-gray-100 text-left hover:underline underline-offset-2">{r.name}</button>
                    {r.similar && <> <SimilarBadge similar shape="tag" /></>}
                    <div className="text-xs text-gray-500 dark:text-gray-400 truncate">{[r.city, r.kw && `${r.kw} kW`, r.phone].filter(Boolean).join(' · ')}</div>
                  </td>
                  <td className={td}>
                    <Jobs row={r} />
                    {!r.photos && <div className="mt-1"><NoPhotos /></div>}
                  </td>
                  <td className={`${td} text-gray-700 dark:text-gray-300`}>{r.worker || <span className="text-gray-400">No name</span>}</td>
                  <td className={`${td} hidden xl:table-cell truncate text-gray-700 dark:text-gray-300`}>{r.dealer || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <ul className="md:hidden divide-y divide-gray-100 dark:divide-white/5 border-t border-gray-100 dark:border-white/5">
            {shown.map((r) => (
              <li key={r.key}>
                <button type="button" onClick={() => onOpen(r.id)} className="w-full text-left px-4 py-3 text-[13px]">
                  <div className="font-semibold text-sm text-gray-900 dark:text-gray-100">{r.name} <SimilarBadge customer={r} shape="tag" /></div>
                  <div className="text-xs text-gray-500 dark:text-gray-400 mb-1.5">{[r.city, r.kw && `${r.kw} kW`, r.dealer].filter(Boolean).join(' · ')}</div>
                  <Jobs row={r} />
                  <div className="flex flex-wrap items-center gap-2 mt-1.5 text-gray-700 dark:text-gray-300">By {r.worker || 'no name'} {!r.photos && <NoPhotos />}</div>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  )
}

export default function DayByDayView({ reloadKey, onOpen }) {
  const [period, setPeriod] = useState('two')
  const [one, setOne] = useState(() => daysAgo(0))
  const [custom, setCustom] = useState(() => ({ from: daysAgo(29), to: daysAgo(0) }))
  const [search, setSearch] = useState('')
  const [debounced, setDebounced] = useState('')
  const [worker, setWorker] = useState('')
  const [part, setPart] = useState('')
  const [data, setData] = useState(null)   // the last answer (+ the request it answers)
  const [failed, setFailed] = useState('')   // the request that failed

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])

  const today = daysAgo(0)
  const [from, to] = period === 'two' ? [daysAgo(1), today] : period === 'week' ? [daysAgo(6), today]
    : period === 'one' ? [one, one] : [custom.from, custom.to]
  const valid = !!from && !!to && from <= to
  const request = JSON.stringify([from, to, debounced, worker, reloadKey])
  const loading = valid && data?.request !== request && failed !== request

  useEffect(() => {
    if (!valid) return undefined
    let live = true
    siteWorkDays({ date_from: from, date_to: to, search: debounced || undefined, worker: worker || undefined })
      .then(({ data: res }) => { if (live) setData({ ...res.data, request }) })
      .catch((e) => {
        if (!live) return
        setFailed(request)
        toast.error(e.response?.data?.detail || 'Could not load the work done')
      })
    return () => { live = false }
  }, [valid, from, to, debounced, worker, request])

  // Short periods show every day, so a day without work says so; long ones
  // (and a search or worker) only the days with something.
  const sections = useMemo(() => {
    if (!data) return []
    const byDay = {}
    for (const r of data.rows) (byDay[r.day] ||= []).push(r)
    const all = eachDay(data.from, data.to)
    const filtered = !!(debounced || worker)
    return all.filter((d) => byDay[d] || (all.length <= 7 && !filtered)).map((d) => [d, byDay[d] || []])
  }, [data, debounced, worker])

  const workers = data?.workers || []

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4 py-2.5 border-b border-gray-200 dark:border-white/10">
        {PERIODS.map(([k, label]) => (
          <button key={k} type="button" onClick={() => setPeriod(k)} aria-pressed={period === k}
            className={`h-8 px-3 rounded-full text-xs font-semibold border ${period === k
              ? 'bg-[#1a3a2a] border-[#1a3a2a] text-white dark:bg-emerald-500 dark:border-emerald-500 dark:text-[#0f2419]'
              : 'bg-white dark:bg-transparent border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-300'}`}>{label}</button>
        ))}
        {period === 'one' && (
          <input type="date" aria-label="Day" value={one} max={today} onChange={(e) => setOne(e.target.value)} className={`${control} px-2`} />
        )}
        {period === 'custom' && (
          <span className="flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-400">
            <input type="date" aria-label="From" value={custom.from} max={custom.to || today} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} className={`${control} px-2`} />
            to
            <input type="date" aria-label="To" value={custom.to} min={custom.from} max={today} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} className={`${control} px-2`} />
          </span>
        )}
        <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto lg:flex-1 lg:justify-end">
          <label className="relative w-full sm:w-auto sm:flex-1 min-w-[200px] lg:max-w-xs">
            <span className="sr-only">Search</span>
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
            <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search customer…"
              className={`${control} w-full pl-9 pr-8 placeholder-gray-400 dark:placeholder-gray-500`} />
            {search && (
              <button type="button" onClick={() => setSearch('')} aria-label="Clear search"
                className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </label>
          <label className="flex-1 sm:flex-none min-w-[7.5rem]">
            <span className="sr-only">Worker</span>
            <select value={worker} onChange={(e) => setWorker(e.target.value)} className={`${selectCls(!!worker)} w-full`}>
              <option value="">All workers</option>
              {workers.map((w) => <option key={w} value={w}>{w}</option>)}
              {worker && !workers.includes(worker) && <option value={worker}>{worker}</option>}
            </select>
          </label>
          <label className="flex-1 sm:flex-none min-w-[7.5rem]">
            <span className="sr-only">Job</span>
            <select value={part} onChange={(e) => setPart(e.target.value)} className={`${selectCls(!!part)} w-full`}>
              <option value="">All jobs</option>
              {PARTS.map((p) => <option key={p} value={p}>{PART_LABELS[p]}</option>)}
            </select>
          </label>
        </div>
      </div>

      {!valid ? (
        <div className="px-4 py-14 text-center text-sm text-gray-500 dark:text-gray-400">Pick a date.</div>
      ) : !data || failed === request ? (
        <div className="flex items-center justify-center gap-2 py-14 text-sm text-gray-500 dark:text-gray-400">
          {loading ? <><Loader2 className="w-4 h-4 animate-spin" /> Loading…</> : 'Could not load. Tap Refresh to try again.'}
        </div>
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''}>
          {sections.length ? sections.map(([d, rows]) => (
            <DaySection key={d} value={d} rows={rows} part={part} setPart={setPart} onOpen={onOpen} />
          )) : (
            <div className="px-4 py-14 text-center text-sm text-gray-500 dark:text-gray-400">
              {debounced || worker ? 'No work found that matches in these days.' : 'No site work recorded in these days.'}
            </div>
          )}
        </div>
      )}
    </>
  )
}
