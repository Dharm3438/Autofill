import { useCallback, useEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Copy, Ban, RefreshCw, Search, X, Loader2 } from 'lucide-react'
import CommercialBadge from '../components/CommercialBadge'
import SimilarBadge from '../components/SimilarBadge'
import toast from 'react-hot-toast'
import { cancelSiteLink, listSiteWork, siteWorkSummary, siteWorkTeam } from '../api/site'
import DayByDayView from '../components/site/DayByDayView'
import SiteReviewPanel from '../components/site/SiteReviewPanel'
import WorkerPayPanel from '../components/workerPay/WorkerPayPanel'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { useConfirm } from '../utils/useConfirm'
import { setSiteWorkLook } from '../utils/siteWorkBadge'
import {
  CHIP_LEGEND, CHIP_PARTS, CHIP_STYLE, PART_LABELS, ago, chipState, chipTitle, control, day, ddmm, periodRange,
  selectCls, sentText, td, th,
} from '../utils/siteWork'

// Site work (admin, `site:review`): what the workers sent back from their
// site links (made by Send on the Today page). Five views:
//   Came back    — one row per customer something came back from;
//   Waiting      — one row per job out on a link, nothing back yet (copy /
//                  cancel the link here);
//   Day by day   — what was done on each day, customer by customer, steps
//                  ticked in Manage too (components/site/DayByDayView);
//   Team summary — per worker, what came back in a period (panels and
//                  inverters in units);
//   Payments     — what each worker earned, was given and is owed
//                  (components/workerPay, the same panel as the side menu's window).
// The list is paged on the server (GET /api/site-work): only one page comes
// to the browser. A row opens the review panel (components/site/SiteReviewPanel).

const VIEWS = [['back', 'Came back'], ['waiting', 'Waiting'], ['days', 'Day by day'], ['team', 'Team summary'], ['pay', 'Payments']]
const PAGE_SIZES = [10, 20, 50]
const SORTS = { back: [['latest', 'Latest first'], ['oldest', 'Oldest first'], ['name', 'Name A–Z']],
  waiting: [['oldest', 'Waiting longest'], ['latest', 'Sent latest'], ['name', 'Name A–Z']] }
const PERIODS = [['week', 'This week'], ['month', 'This month'], ['last_month', 'Last month'], ['fy', 'This FY'], ['custom', 'Custom']]


function stored(key, fallback, ok) {
  try {
    const v = localStorage.getItem(key)
    return v != null && ok(v) ? v : fallback
  } catch {
    return fallback
  }
}
function remember(key, v) {
  try { localStorage.setItem(key, String(v)) } catch { /* private window */ }
}

function pageList(page, totalPages) {
  const pages = new Set([1, totalPages, page - 1, page, page + 1])
  const list = [...pages].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b)
  const out = []
  list.forEach((p, i) => {
    if (i > 0 && p - list[i - 1] > 1) out.push(`gap-${p}`)
    out.push(p)
  })
  return out
}

export default function SiteWorkPage() {
  const { can } = useAuth()
  const [view, setView] = useState(() => stored('siteWork.view', 'back', (v) => VIEWS.some(([k]) => k === v)))
  const [search, setSearch] = useState('')
  const [debounced, setDebounced] = useState('')
  const [worker, setWorker] = useState('')
  const [job, setJob] = useState('')
  const [look, setLook] = useState(false)
  const [unopened, setUnopened] = useState(false)
  const [dcrPending, setDcrPending] = useState(false)
  const [rtsPending, setRtsPending] = useState(false)
  const [sort, setSort] = useState('')   // '' = the view's default
  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(() => Number(stored('siteWork.limit', '20', (v) => PAGE_SIZES.includes(Number(v)))))
  const [data, setData] = useState(null)        // the list's last answer (+ the request it answers)
  const [reloadKey, setReloadKey] = useState(0)
  const [openId, setOpenId] = useState(null)
  const seq = useRef(0)

  useEffect(() => {
    if (search === debounced) return undefined
    const t = setTimeout(() => { setDebounced(search); setPage(1) }, 300)
    return () => clearTimeout(t)
  }, [search, debounced])

  // The list (Came back / Waiting). The other views keep the last counts.
  const listView = view === 'back' || view === 'waiting' ? view : null
  const request = listView && JSON.stringify([listView, debounced, worker, job, look, unopened, dcrPending, rtsPending, sort, page, limit, reloadKey])
  // Loading = what is shown doesn't answer the current request yet (the old
  // page stays on screen, dimmed, until the new one arrives).
  const loading = !!request && data?.request !== request
  useEffect(() => {
    if (!listView) return
    const mine = ++seq.current
    listSiteWork({ view: listView, search: debounced || undefined, worker: worker || undefined, job: job || undefined,
      look: listView === 'back' && look ? true : undefined,
      unopened: listView === 'back' && unopened ? true : undefined,
      dcr_pending: listView === 'back' && dcrPending ? true : undefined,
      rts_pending: listView === 'back' && rtsPending ? true : undefined, sort: sort || undefined, page, limit })
      .then(({ data: res }) => {
        if (mine !== seq.current) return
        setData({ ...res.data, request })
        if (res.data.page !== page) setPage(res.data.page)
        if (!debounced && !worker && !job) setSiteWorkLook(res.data.counts.look)
      })
      .catch((e) => {
        if (mine !== seq.current) return
        toast.error(e.response?.data?.detail || 'Could not load site work')
        setData((d) => (d ? { ...d, request } : d))
      })
  }, [listView, debounced, worker, job, look, unopened, dcrPending, rtsPending, sort, page, limit, reloadKey, request])

  // Opened on another view: the tabs' counts alone, until a list is loaded.
  const [summary, setSummary] = useState(null)
  const needSummary = !listView && !data
  useEffect(() => {
    if (!needSummary) return undefined
    let live = true
    siteWorkSummary().then(({ data: res }) => { if (live) setSummary(res.data) }).catch(() => { /* no counts */ })
    return () => { live = false }
  }, [needSummary, reloadKey])

  const reload = useCallback(() => setReloadKey((k) => k + 1), [])
  const pickView = (k) => {
    setView(k)
    remember('siteWork.view', k)
    setSort('')
    setPage(1)
  }
  const filter = (set) => (e) => { set(e.target.value); setPage(1) }
  const filtersOn = !!(debounced || worker || job)

  const counts = data?.counts || summary
  const tabCount = { back: counts?.back, waiting: counts?.waiting }

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <div className="flex items-baseline gap-3 flex-1 min-w-[200px]">
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Site work</h1>
          <p className="text-[13px] text-gray-500 dark:text-gray-400 hidden sm:block">Photos and serials the workers sent back from their site links.</p>
        </div>
        <button type="button" onClick={reload} disabled={loading}
          className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 disabled:opacity-50">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      <div className="bg-white dark:bg-[#16201b] rounded-xl border border-gray-200 dark:border-white/10">
        {/* Views + search and filters */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-h-[53px] px-3 sm:px-4 border-b border-gray-200 dark:border-white/10">
          <div role="tablist" aria-label="View" className="flex items-center -mb-px overflow-x-auto [scrollbar-width:none]">
            {VIEWS.map(([k, label]) => {
              const active = view === k
              return (
                <button key={k} type="button" role="tab" aria-selected={active} onClick={() => pickView(k)}
                  className={`flex items-center gap-2 h-11 px-3 border-b-2 text-[13px] font-semibold whitespace-nowrap transition-colors ${active
                    ? 'border-[#1a3a2a] dark:border-emerald-400 text-[#1a3a2a] dark:text-emerald-300'
                    : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100'}`}>
                  {label}
                  {tabCount[k] != null && (
                    <span className={`min-w-[20px] h-5 px-1.5 rounded-full text-[11px] leading-5 text-center tabular-nums ${active
                      ? 'bg-[#1a3a2a] text-white dark:bg-emerald-500 dark:text-[#0f2419]'
                      : 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300'}`}>{tabCount[k]}</span>
                  )}
                </button>
              )
            })}
          </div>

          {listView && (
            <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto lg:flex-1 lg:justify-end py-2">
              <label className="relative w-full sm:w-auto sm:flex-1 min-w-[200px] lg:max-w-sm">
                <span className="sr-only">Search</span>
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                <input type="text" value={search} onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search name, phone, consumer no, NP no…"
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
                <select value={worker} onChange={filter(setWorker)} className={`${selectCls(!!worker)} w-full`}>
                  <option value="">All workers</option>
                  {(data?.workers || []).map((w) => <option key={w} value={w}>{w}</option>)}
                  {worker && !(data?.workers || []).includes(worker) && <option value={worker}>{worker}</option>}
                </select>
              </label>
              <label className="flex-1 sm:flex-none min-w-[7.5rem]">
                <span className="sr-only">Job</span>
                <select value={job} onChange={filter(setJob)} className={`${selectCls(!!job)} w-full`}>
                  <option value="">All jobs</option>
                  {(data?.jobs || []).map((j) => <option key={j.key} value={j.key}>{j.label}</option>)}
                </select>
              </label>
              <label className="flex-1 sm:flex-none min-w-[7.5rem]">
                <span className="sr-only">Sort</span>
                <select value={sort || data?.sort || ''} onChange={filter(setSort)} className={`${selectCls(false)} w-full`}>
                  {SORTS[view].map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                </select>
              </label>
            </div>
          )}
        </div>

        {view === 'days' && <DayByDayView reloadKey={reloadKey} onOpen={setOpenId} />}
        {view === 'back' && (
          <BackView data={data?.view === 'back' ? data : null} loading={loading} look={look} filtersOn={filtersOn}
            unopened={unopened} onUnopened={() => { setUnopened((v) => !v); setPage(1) }}
            dcrPending={dcrPending} rtsPending={rtsPending}
            onDcr={() => { setDcrPending((v) => !v); setPage(1) }} onRts={() => { setRtsPending((v) => !v); setPage(1) }}
            onLook={() => { setLook((v) => !v); setPage(1) }} onOpen={setOpenId} />
        )}
        {view === 'waiting' && (
          <WaitingView data={data?.view === 'waiting' ? data : null} loading={loading} filtersOn={filtersOn}
            onOpen={setOpenId} onChanged={reload} />
        )}
        {view === 'team' && <TeamView onWorker={(w) => { setWorker(w); setJob(''); setSearch(''); setDebounced(''); setPage(1); pickView('back') }} />}

        {view === 'pay' && <WorkerPayPanel />}

        {listView && data && data.view === view && data.total > 0 && (
          <Pager data={data} page={page} setPage={setPage} limit={limit}
            setLimit={(n) => { setLimit(n); remember('siteWork.limit', n); setPage(1) }}
            noun={view === 'back' ? 'customer' : 'job'} />
        )}
      </div>

      {openId && (
        <SiteReviewPanel customerId={openId} canManage={can(PERM.INSTALLATIONS_READ)}
          onClose={() => setOpenId(null)} onChanged={reload} />
      )}
    </div>
  )
}

function Empty({ children }) {
  return <div className="px-4 py-14 text-center text-sm text-gray-500 dark:text-gray-400">{children}</div>
}

function Loading() {
  return <div className="flex items-center justify-center gap-2 py-14 text-sm text-gray-500"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div>
}

function Chips({ jobs }) {
  const byPart = Object.fromEntries(jobs.map((j) => [j.part, j]))
  return (
    <div className="flex gap-[3px]">
      {CHIP_PARTS.map(([part, code]) => {
        const j = byPart[part] || { part, status: 'none' }
        return (
          <span key={part} title={chipTitle(j)} aria-label={chipTitle(j)}
            className={`w-6 h-[22px] rounded-[5px] border-[1.5px] inline-flex items-center justify-center text-[10px] font-bold ${CHIP_STYLE[chipState(j)]}`}>{code}</span>
        )
      })}
    </div>
  )
}

// An office step ticked or not (DCR Ready: DCR upload or Manage; RTS Upload:
// release order or Manage): a green tick with the day, or "<label> pending".
function OfficeMark({ label, step }) {
  if (!step) {
    return (
      <span title={`${label} not done yet`} className="inline-flex items-center h-5 px-2 rounded-full text-[11px] font-semibold whitespace-nowrap bg-gray-100 text-gray-500 dark:bg-white/5 dark:text-gray-400">
        {label} pending
      </span>
    )
  }
  const how = { dcr: ' (DCR upload)', release_order: ' (release order sent)' }[step.source] || ''
  return (
    <span title={`${label} done ${ddmm(step.date)}${step.by ? ` by ${step.by}` : ''}${how}`}
      className="inline-flex items-center gap-1 h-5 px-2 rounded-full text-[11px] font-semibold whitespace-nowrap bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">
      <svg viewBox="0 0 16 16" className="w-3 h-3" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><path d="M3 8.5l3 3 7-7" /></svg>
      {label}{step.date ? ` · ${day(step.date)}` : ''}
    </span>
  )
}

function OfficeMarks({ row, className = '' }) {
  return (
    <div className={`flex gap-1 ${className}`}>
      <OfficeMark label="DCR" step={row.dcr} />
      <OfficeMark label="RTS" step={row.rts} />
    </div>
  )
}

function LookBadge({ why }) {
  return (
    <span title={why.join('\n')}
      className="inline-flex items-center h-5 px-2 rounded-full text-[11px] font-semibold whitespace-nowrap bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-200">
      Needs a look
    </span>
  )
}

// Did I open this customer's photos? New = never; "New: Wiring" = something
// came in since; else the day I opened it. The mark is each user's own.
function OpenedMark({ opened }) {
  if (!opened) return null   // an older server's answer
  if (opened.state === 'opened') {
    return <span className="text-[11px] text-gray-500 dark:text-gray-400 whitespace-nowrap">✓ You opened {day(opened.at)}</span>
  }
  const parts = opened.parts.map((p) => PART_LABELS[p]).join(', ')
  return (
    <span title={opened.state === 'updated' ? `Came in after you opened it on ${day(opened.at)}` : "You haven't opened this yet"}
      className="inline-flex items-center gap-1 h-5 px-2 rounded-full text-[11px] font-semibold bg-blue-600 text-white dark:bg-blue-500">
      New{parts ? `: ${parts}` : ''}
    </span>
  )
}

const nameCls = (r) => (r.opened?.state === 'opened' ? 'font-normal text-gray-600 dark:text-gray-400' : 'font-bold text-gray-900 dark:text-gray-100')

const kwText = (kw) => (kw ? `${kw} kW` : '')

function BackView({ data, loading, look, filtersOn, unopened, onUnopened, dcrPending, rtsPending, onDcr, onRts, onLook, onOpen }) {
  const lookCount = data?.counts?.look ?? 0
  return (
    <>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 sm:px-4 py-2.5 border-b border-gray-100 dark:border-white/5">
        <button type="button" onClick={onUnopened} aria-pressed={unopened}
          className={`h-7 px-3 rounded-full text-xs font-semibold border transition-colors ${unopened
            ? 'bg-blue-600 border-blue-600 text-white dark:bg-blue-500 dark:border-blue-500'
            : 'bg-blue-50 border-blue-300 text-blue-800 dark:bg-blue-500/10 dark:border-blue-500/40 dark:text-blue-200'}`}>
          Not opened · {data?.counts?.unopened ?? 0}
        </button>
        <button type="button" onClick={onLook} aria-pressed={look}
          className={`h-7 px-3 rounded-full text-xs font-semibold border transition-colors ${look
            ? 'bg-amber-500 border-amber-500 text-[#1f1300]'
            : 'bg-amber-50 border-amber-300 text-amber-800 dark:bg-amber-500/10 dark:border-amber-500/40 dark:text-amber-200'}`}>
          Needs a look · {lookCount}
        </button>
        {[['DCR pending', dcrPending, onDcr, data?.counts?.dcr_pending], ['RTS pending', rtsPending, onRts, data?.counts?.rts_pending]].map(([label, on, fn, n]) => (
          <button key={label} type="button" onClick={fn} aria-pressed={on}
            className={`h-7 px-3 rounded-full text-xs font-semibold border transition-colors ${on
              ? 'bg-gray-800 border-gray-800 text-white dark:bg-gray-200 dark:border-gray-200 dark:text-gray-900'
              : 'bg-gray-50 border-gray-300 text-gray-700 dark:bg-white/5 dark:border-white/15 dark:text-gray-300'}`}>
            {label} · {n ?? 0}
          </button>
        ))}
        <span className="flex-1" />
        <div className="hidden md:flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-600 dark:text-gray-400">
          {CHIP_LEGEND.map(([k, label]) => (
            <span key={k} className="inline-flex items-center gap-1.5">
              <span className={`w-3.5 h-3.5 rounded border-[1.5px] ${CHIP_STYLE[k]}`} />{label}
            </span>
          ))}
        </div>
      </div>

      {!data ? <Loading /> : !data.rows.length ? (
        <Empty>
          {unopened ? 'Nothing new: you have opened everything here.' : look ? 'Nothing needs a look.' : dcrPending || rtsPending ? 'Nothing is pending here.' : filtersOn ? 'Nothing came back that matches.' : 'Nothing has come back from a site link yet.'}
        </Empty>
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''}>
          {/* Computer: a table */}
          <table className="hidden lg:table w-full table-fixed text-[13px]">
            <thead>
              <tr>
                <th scope="col" className={`${th} w-[22%]`}>Customer</th>
                <th scope="col" className={`${th} w-[15%]`}>Consumer no · NP no</th>
                <th scope="col" className={`${th} w-[12%] hidden xl:table-cell`}>Dealer</th>
                <th scope="col" className={`${th} w-[15%] hidden xl:table-cell`}>System</th>
                <th scope="col" className={`${th} w-[170px]`}>Jobs</th>
                <th scope="col" className={`${th} w-[110px]`}>DCR · RTS</th>
                <th scope="col" className={th}>Last came back</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.id} onClick={() => onOpen(r.id)} className="cursor-pointer hover:bg-gray-50/80 dark:hover:bg-white/[.03]">
                  <td className={td}>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <button type="button" onClick={(e) => { e.stopPropagation(); onOpen(r.id) }}
                        className={`${nameCls(r)} text-left hover:underline underline-offset-2`}>{r.name}</button>
                      <CommercialBadge type={r.type} />
                      <OpenedMark opened={r.opened} />
                      {r.attention.length > 0 && <LookBadge why={r.attention} />}
                      <SimilarBadge customer={r} shape="tag" />
                    </div>
                    <div className="text-xs text-gray-500 dark:text-gray-400 truncate">{[r.city, r.phone].filter(Boolean).join(' · ')}</div>
                  </td>
                  <td className={`${td} tabular-nums`}>
                    <div className="truncate text-gray-800 dark:text-gray-200">{r.consumer_no || '—'}</div>
                    <div className="truncate text-xs text-gray-500 dark:text-gray-400">{r.np_no || 'No NP no'}</div>
                  </td>
                  <td className={`${td} hidden xl:table-cell`}><div className="truncate text-gray-700 dark:text-gray-300">{r.dealer || '—'}</div></td>
                  <td className={`${td} hidden xl:table-cell text-xs`}>
                    <div className="truncate text-gray-700 dark:text-gray-300"><b className="font-semibold">{kwText(r.kw)}</b>{r.kw && r.inverter ? ' · ' : ''}{r.inverter}</div>
                    <div className="truncate text-gray-500 dark:text-gray-400">{r.panels || '—'}</div>
                  </td>
                  <td className={td}><Chips jobs={r.jobs} /></td>
                  <td className={td}><OfficeMarks row={r} className="flex-col items-start" /></td>
                  <td className={td}>
                    <div className="truncate font-medium text-gray-800 dark:text-gray-200">
                      {PART_LABELS[r.last.part]}{sentText(r.last.part, r.last.summary) ? ` · ${sentText(r.last.part, r.last.summary)}` : ''}
                    </div>
                    <div className="truncate text-xs text-gray-500 dark:text-gray-400">{r.last.worker} · {ago(r.last.sent_at)}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Phone / tablet: cards */}
          <ul className="lg:hidden divide-y divide-gray-100 dark:divide-white/5">
            {data.rows.map((r) => (
              <li key={r.id}>
                <button type="button" onClick={() => onOpen(r.id)} className="w-full text-left px-4 py-3 hover:bg-gray-50 dark:hover:bg-white/[.03]">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className={nameCls(r)}>{r.name}</span>
                    <CommercialBadge type={r.type} />
                      <OpenedMark opened={r.opened} />
                    {r.attention.length > 0 && <LookBadge why={r.attention} />}
                    <SimilarBadge customer={r} shape="tag" />
                  </div>
                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{[r.consumer_no, r.np_no, r.city].filter(Boolean).join(' · ')}</div>
                  <div className="text-xs text-gray-600 dark:text-gray-300 mt-0.5">{[r.dealer, kwText(r.kw), r.inverter, r.panels].filter(Boolean).join(' · ')}</div>
                  <div className="mt-2 flex flex-wrap items-center gap-2"><Chips jobs={r.jobs} /><OfficeMarks row={r} /></div>
                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-1.5">
                    Last back: <span className="font-medium text-gray-700 dark:text-gray-300">{PART_LABELS[r.last.part]}</span> · {r.last.worker} · {ago(r.last.sent_at)}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}

function OpenedPill({ at }) {
  return at
    ? <span className="inline-flex h-5 items-center px-2 rounded-full text-[11px] font-semibold bg-sky-50 text-sky-800 dark:bg-sky-500/10 dark:text-sky-300">Opened {day(at)}</span>
    : <span className="inline-flex h-5 items-center px-2 rounded-full text-[11px] font-semibold bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300">Not opened</span>
}

function TickedPill() {
  return <span title="The step is done in Manage. The link still takes the photos." className="inline-flex h-5 items-center px-2 rounded-full text-[11px] font-semibold whitespace-nowrap bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300">Ticked in Manage</span>
}

function Days({ n }) {
  if (n == null) return <span className="text-gray-400">—</span>
  const tone = n > 7 ? 'text-red-700 dark:text-red-400' : n > 3 ? 'text-amber-700 dark:text-amber-400' : 'text-gray-700 dark:text-gray-300'
  return <span className={`font-semibold tabular-nums ${tone}`}>{n === 0 ? 'Today' : `${n} day${n === 1 ? '' : 's'}`}</span>
}

function WaitingView({ data, loading, filtersOn, onOpen, onChanged }) {
  const [confirm, dialog] = useConfirm()
  const [busy, setBusy] = useState(null)

  async function copy(url) {
    try {
      await navigator.clipboard.writeText(url)
      toast.success('Link copied')
    } catch {
      toast.error(url, { duration: 10000 })
    }
  }

  async function cancel(r) {
    const ok = await confirm({
      title: `Cancel ${r.worker}'s link?`,
      body: `${r.worker}'s link for ${r.name} stops opening at once (every job on it). What was already sent stays. Tap Send on the Today page to give them a new link.`,
      confirmLabel: 'Cancel link', tone: 'danger',
    })
    if (!ok) return
    setBusy(r.key)
    try {
      await cancelSiteLink(r.id, r.worker)
      toast.success('Link cancelled')
      onChanged()
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Could not cancel')
    } finally {
      setBusy(null)
    }
  }

  const actions = (r) => (
    <div className="flex justify-end gap-1">
      {r.url && (
        <button type="button" onClick={(e) => { e.stopPropagation(); copy(r.url) }} title="Copy link" aria-label={`Copy ${r.worker}'s link`}
          className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-white">
          <Copy className="w-4 h-4" />
        </button>
      )}
      <button type="button" disabled={busy === r.key} onClick={(e) => { e.stopPropagation(); cancel(r) }} title="Cancel link" aria-label={`Cancel ${r.worker}'s link`}
        className="w-8 h-8 inline-flex items-center justify-center rounded-lg border border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300 disabled:opacity-40">
        {busy === r.key ? <Loader2 className="w-4 h-4 animate-spin" /> : <Ban className="w-4 h-4" />}
      </button>
    </div>
  )

  return (
    <>
      <div className="px-3 sm:px-4 py-2.5 border-b border-gray-100 dark:border-white/5 text-xs text-gray-600 dark:text-gray-400">
        One line per job out on a link that hasn&apos;t come back yet. &ldquo;Ticked in Manage&rdquo; = the step is done, only the photos are missing. Copy or cancel the link here; new links go out from Send on the Today page.
      </div>
      {!data ? <Loading /> : !data.rows.length ? (
        <Empty>{filtersOn ? 'No link out matches.' : 'No link is waiting: everything sent out has come back.'}</Empty>
      ) : (
        <div className={loading ? 'opacity-60 transition-opacity' : ''}>
          <table className="hidden lg:table w-full table-fixed text-[13px]">
            <thead>
              <tr>
                <th scope="col" className={`${th} w-[24%]`}>Customer</th>
                <th scope="col" className={`${th} w-[14%]`}>Job</th>
                <th scope="col" className={`${th} w-[13%]`}>Worker</th>
                <th scope="col" className={`${th} w-[13%] hidden xl:table-cell`}>Dealer</th>
                <th scope="col" className={`${th} w-[10%]`}>Link sent</th>
                <th scope="col" className={`${th} w-[12%]`}>Opened</th>
                <th scope="col" className={`${th} w-[9%] text-right`}>Waiting</th>
                <th scope="col" className={`${th} w-[90px] text-right`}><span className="sr-only">Link</span></th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.key} onClick={() => onOpen(r.id)} className="cursor-pointer hover:bg-gray-50/80 dark:hover:bg-white/[.03]">
                  <td className={td}>
                    <button type="button" onClick={(e) => { e.stopPropagation(); onOpen(r.id) }}
                      className="font-semibold text-gray-900 dark:text-gray-100 text-left hover:underline underline-offset-2 truncate max-w-full">{r.name}</button> <CommercialBadge type={r.type} />
                    {r.similar && <div><SimilarBadge similar shape="tag" /></div>}
                    <div className="text-xs text-gray-500 dark:text-gray-400 truncate">{[r.consumer_no, r.city].filter(Boolean).join(' · ')}</div>
                  </td>
                  <td className={`${td} font-medium text-gray-800 dark:text-gray-200`}>{r.job_label}{r.ticked && <div className="mt-0.5"><TickedPill /></div>}</td>
                  <td className={`${td} truncate text-gray-700 dark:text-gray-300`}>{r.worker}</td>
                  <td className={`${td} hidden xl:table-cell truncate text-gray-700 dark:text-gray-300`}>{r.dealer || '—'}</td>
                  <td className={`${td} text-gray-700 dark:text-gray-300`}>{day(r.sent_at)}</td>
                  <td className={td}><OpenedPill at={r.opened_at} /></td>
                  <td className={`${td} text-right`}><Days n={r.days} /></td>
                  <td className={td}>{actions(r)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <ul className="lg:hidden divide-y divide-gray-100 dark:divide-white/5">
            {data.rows.map((r) => (
              <li key={r.key} className="flex items-start gap-3 px-4 py-3">
                <button type="button" onClick={() => onOpen(r.id)} className="flex-1 min-w-0 text-left">
                  <div className="font-semibold text-gray-900 dark:text-gray-100">{r.name} <CommercialBadge type={r.type} /> <SimilarBadge customer={r} shape="tag" /></div>
                  <div className="text-xs text-gray-500 dark:text-gray-400">{[r.consumer_no, r.city, r.dealer].filter(Boolean).join(' · ')}</div>
                  <div className="text-[13px] mt-1 text-gray-800 dark:text-gray-200"><b className="font-semibold">{r.job_label}</b> · {r.worker}</div>
                  <div className="flex flex-wrap items-center gap-2 mt-1 text-xs text-gray-500">
                    Sent {day(r.sent_at)} <OpenedPill at={r.opened_at} /> {r.ticked && <TickedPill />} <Days n={r.days} />
                  </div>
                </button>
                {actions(r)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {dialog}
    </>
  )
}

function Pager({ data, page, setPage, limit, setLimit, noun }) {
  const from = (data.page - 1) * data.limit + 1
  const to = Math.min(data.page * data.limit, data.total)
  return (
    <div className="flex flex-wrap items-center gap-3 px-3 sm:px-4 py-2.5 border-t border-gray-200 dark:border-white/10 text-[13px] text-gray-600 dark:text-gray-400">
      <span className="tabular-nums">{from}–{to} of {data.total} {noun}{data.total === 1 ? '' : 's'}</span>
      <span className="flex-1" />
      <label className="flex items-center gap-1.5">Rows
        <select value={limit} onChange={(e) => setLimit(Number(e.target.value))} className={`${control} pl-2 pr-6`}>
          {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      {data.pages > 1 && (
        <div className="flex items-center gap-1">
          <button type="button" onClick={() => setPage(page - 1)} disabled={page <= 1} aria-label="Previous page"
            className="w-8 h-8 flex items-center justify-center rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 disabled:opacity-40 hover:bg-gray-50 dark:hover:bg-white/5">
            <ChevronLeft className="w-4 h-4" />
          </button>
          {pageList(page, data.pages).map((p) => (typeof p === 'string' ? <span key={p} className="px-1">…</span> : (
            <button key={p} type="button" onClick={() => setPage(p)} aria-current={p === page ? 'page' : undefined}
              className={`min-w-8 h-8 px-2 rounded-lg text-[13px] font-semibold tabular-nums ${p === page
                ? 'bg-[#1a3a2a] text-white dark:bg-emerald-500 dark:text-[#0f2419]'
                : 'border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5'}`}>{p}</button>
          )))}
          <button type="button" onClick={() => setPage(page + 1)} disabled={page >= data.pages} aria-label="Next page"
            className="w-8 h-8 flex items-center justify-center rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 disabled:opacity-40 hover:bg-gray-50 dark:hover:bg-white/5">
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  )
}

const TEAM_COLS = [['structure', 'Structure'], ['grouting', 'Grouting'], ['painting', 'Colour'], ['wiring', 'Wiring'], ['inverter', 'Inverters']]

function TeamView({ onWorker }) {
  const [period, setPeriod] = useState(() => stored('siteWork.period', 'month', (v) => PERIODS.some(([k]) => k === v)))
  const [custom, setCustom] = useState(() => { const [f, t] = periodRange('month'); return { from: f, to: t } })
  const [team, setTeam] = useState(null)   // the last answer (+ its period)
  const [from, to] = periodRange(period, custom)
  const loading = !!team && team.key !== `${from}|${to}`

  useEffect(() => {
    if (!from || !to || from > to) return undefined
    let live = true
    siteWorkTeam(from, to)
      .then(({ data }) => { if (live) setTeam({ ...data.data, key: `${from}|${to}` }) })
      .catch((e) => { if (live) toast.error(e.response?.data?.detail || 'Could not load the team summary') })
    return () => { live = false }
  }, [from, to])

  const t = team?.totals
  const tile = (label, value, sub) => (
    <div className="rounded-xl border border-gray-200 dark:border-white/10 px-3 py-2.5">
      <div className="text-xs text-gray-500 dark:text-gray-400">{label}</div>
      <div className="text-[22px] font-bold text-gray-900 dark:text-gray-100 tabular-nums">{value ?? '—'}</div>
      {sub && <div className="text-[11px] text-gray-500 dark:text-gray-400">{sub}</div>}
    </div>
  )

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4 py-2.5 border-b border-gray-100 dark:border-white/5">
        {PERIODS.map(([k, label]) => (
          <button key={k} type="button" onClick={() => { setPeriod(k); remember('siteWork.period', k) }} aria-pressed={period === k}
            className={`h-8 px-3 rounded-full text-xs font-semibold border ${period === k
              ? 'bg-[#1a3a2a] border-[#1a3a2a] text-white dark:bg-emerald-500 dark:border-emerald-500 dark:text-[#0f2419]'
              : 'bg-white dark:bg-transparent border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-300'}`}>{label}</button>
        ))}
        {period === 'custom' && (
          <span className="flex items-center gap-1.5 text-xs text-gray-600 dark:text-gray-400">
            <input type="date" aria-label="From" value={custom.from} max={custom.to} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} className={`${control} px-2`} />
            to
            <input type="date" aria-label="To" value={custom.to} min={custom.from} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} className={`${control} px-2`} />
          </span>
        )}
        <span className="flex-1" />
        <span className="text-xs text-gray-500 dark:text-gray-400">Counted on the day the work was done (the photos&apos; day) · panels in units</span>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 px-3 sm:px-4 py-3 border-b border-gray-100 dark:border-white/5">
        {tile('Jobs came back', t?.jobs)}
        {tile('Panels installed', t?.panel_units, t ? `${t.panels} site${t.panels === 1 ? '' : 's'}` : null)}
        {tile('Inverters installed', t?.inverter)}
        {tile('Structures up', t?.structure)}
      </div>

      {!team ? <Loading /> : !team.rows.length ? (
        <Empty>Nothing came back in this period.</Empty>
      ) : (
        <div className={`overflow-x-auto ${loading ? 'opacity-60' : ''}`}>
          <table className="w-full min-w-[760px] text-[13px]">
            <thead>
              <tr>
                <th scope="col" className={`${th} w-[20%]`}>Worker</th>
                {TEAM_COLS.map(([k, label]) => <th key={k} scope="col" className={`${th} text-right`}>{label}</th>)}
                <th scope="col" className={`${th} text-right`}>Panels (units)</th>
                <th scope="col" className={`${th} text-right`}>Waiting now</th>
                <th scope="col" className={`${th} text-right`}>Needs a look</th>
              </tr>
            </thead>
            <tbody>
              {team.rows.map((r) => (
                <tr key={r.worker}>
                  <th scope="row" className={`${td} text-left font-normal`}>
                    <button type="button" onClick={() => onWorker(r.worker)} title={`See what came back from ${r.worker}`}
                      className="font-semibold text-gray-900 dark:text-gray-100 hover:underline underline-offset-2">{r.worker}</button>
                    <div className="text-xs text-gray-500 dark:text-gray-400">{r.jobs} job{r.jobs === 1 ? '' : 's'} back</div>
                  </th>
                  {TEAM_COLS.map(([k]) => (
                    <td key={k} className={`${td} text-right tabular-nums ${k === 'inverter' ? 'font-semibold' : ''} ${r[k] ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400'}`}>{r[k]}</td>
                  ))}
                  <td className={`${td} text-right tabular-nums font-semibold ${r.panel_units ? 'text-gray-900 dark:text-gray-100' : 'text-gray-400'}`}>
                    {r.panel_units}{r.panels ? <span className="font-normal text-xs text-gray-500"> · {r.panels} site{r.panels === 1 ? '' : 's'}</span> : null}
                  </td>
                  <td className={`${td} text-right tabular-nums ${r.waiting ? 'text-amber-700 dark:text-amber-400 font-semibold' : 'text-gray-400'}`}>{r.waiting}</td>
                  <td className={`${td} text-right tabular-nums ${r.look ? 'text-amber-700 dark:text-amber-400 font-semibold' : 'text-gray-400'}`}>{r.look}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="font-semibold">
                <th scope="row" className="px-3 py-2.5 text-left bg-gray-50/80 dark:bg-white/[.03]">Total</th>
                {TEAM_COLS.map(([k]) => <td key={k} className="px-3 py-2.5 text-right tabular-nums bg-gray-50/80 dark:bg-white/[.03]">{t[k]}</td>)}
                <td className="px-3 py-2.5 text-right tabular-nums bg-gray-50/80 dark:bg-white/[.03]">{t.panel_units}</td>
                <td className="px-3 py-2.5 text-right tabular-nums bg-gray-50/80 dark:bg-white/[.03]">{t.waiting}</td>
                <td className="px-3 py-2.5 text-right tabular-nums bg-gray-50/80 dark:bg-white/[.03]">{t.look}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </>
  )
}
