import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Search, RefreshCw, Phone, Copy, X, AlertCircle, PauseCircle, ChevronRight, ChevronDown,
  ArrowUpDown, Info, CheckCircle2, ExternalLink, Check, UserCheck, Pencil,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { getToday, getTodayCustomer, assignWorker, lookupToday } from '../api/today'
import { getCustomer } from '../api/customers'
import { sendSiteLinks } from '../api/site'
import { updateInstallationHold } from '../api/installations'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR, fmtDate } from '../utils/format'
import { portalDays, portalDaysTone } from '../utils/portalDays'
import { openWhatsApp, openWhatsAppWhenReady } from '../utils/share'
import WhatsAppIcon from '../components/WhatsAppIcon'
import { searchWords, searchPlan, matchesWords, onlySimilar, exactFirst } from '../utils/search'
import { useConfirm } from '../utils/useConfirm'
import InstallationModal from '../components/InstallationModal'
import CommercialBadge from '../components/CommercialBadge'
import PortalBadge from '../components/PortalBadge'
import SimilarBadge from '../components/SimilarBadge'
import { PORTAL_FILTER_LABEL } from '../utils/portal'
import CustomerModal from '../components/CustomerModal'
import InventoryOrdersTab from '../components/today/InventoryOrdersTab'
import {
  card, muted, chip, TONE, ACTION_LABEL, btnPrimary, btnPlain,
  dateLine, copyText, customerLines, SITE_LINK_JOBS, JOB_NAME, jobAllSent, noLinkText, shortDay, linkStatus,
} from '../components/today/shared'

// Today page: the server (GET /api/today) decides which list each customer is
// on, what blocks them and how long they've waited. Jobs with workers
// (data.workers: structure … panels, net meter) are split into Assigned (a worker is
// assigned for this job; on top, open), Payment received (most received first)
// and No payment (newest registered first); each row can be
// assigned to one of that task's workers, sent to them on WhatsApp, or put on
// hold. Both tables start folded; the admin opens the one they want.
// The search box filters the list on screen (and the counts on every list) in
// the browser, with the same rules as the Customers / Installations search; a
// search ignores the District / Dealer filters. Every list but Stuck ends with
// a Done table (the last DONE_DAYS days; a search shows every match, any date),
// and a search also asks /today/lookup for customers on no list (on hold,
// imported as installed, subsidy received), shown in the Done tables with the reason.

const TEAMS = [
  { id: 'structure', name: 'Structure', who: 'Structure team', section: 'Site work',
    rule: 'Nothing started yet.' },
  { id: 'grouting', name: 'Cement grouting', who: 'Grouting', section: 'Site work',
    rule: 'Structure done, grouting not done. Can be done the same day as the structure.' },
  { id: 'painting', name: 'Colour / coating', who: 'Colour', section: 'Site work',
    rule: 'Structure done, colour not done. Can be done the same day as the structure.' },
  { id: 'wiring', name: 'Wiring & inverter', who: 'Wiring & fitting team', section: 'Site work',
    rule: 'Structure done; wiring or inverter not done. One assignment for both: the worker\'s link shows both, and each one they send is ticked. Leaves this list once both are done.' },
  { id: 'panels', name: 'Panels', who: 'Wiring & fitting team', section: 'Site work',
    rule: 'Structure done. Ready once their share (cost − subsidy) is paid; the rest show what is missing, but can still be assigned. The panels worker\'s link also shows wiring & inverter, to send whatever nobody has sent yet.' },
  // Office papers: two assignments (ASSIGN_JOBS): Documents ready, and DCR
  // ready + RTS upload. One flat list (no payment split, no Hold).
  { id: 'office', name: 'Office papers', who: 'Documents ready · DCR & RTS (assign each)', section: 'After installation',
    rule: 'Panels installed. Documents ready, DCR ready and RTS upload (assign each part). Leaves this list once all three are done.', noSplit: true },
  { id: 'net_meter', name: 'Net meter', who: 'Any worker (assign one)', section: 'After installation',
    rule: 'Documents ready, DCR ready and RTS uploaded; net meter not installed yet.' },
  { id: 'subsidy', name: 'Subsidy follow-up', who: 'Ask the dealer or customer', section: 'After installation',
    rule: 'Net meter installed, subsidy not received yet.' },
  { id: 'stuck', name: 'Stuck', who: 'Nobody has moved these', section: 'Needs attention', stuck: true,
    rule: 'Work started but no step ticked in {stuck} days, and the net meter is not in yet.' },
]
// Filter-bar controls (same look as the Customers / Installations bars); a
// filter in use gets an amber tint.
const control = 'h-9 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-lg text-[13px] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'
const activeTint = '!border-amber-400 bg-amber-50/60 dark:!border-amber-400/60 dark:bg-amber-500/10'
const iconBtn = 'w-8 h-8 inline-flex items-center justify-center rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10 hover:text-gray-900 dark:hover:text-gray-100'

const OFFICE_LABEL = { document_upload: 'Documents', dcr_ready: 'DCR', rts_upload: 'RTS' }

// Done tables: which entries of a customer's `done` (routers/today.done_record)
// make them done for a list. Office papers = all three parts.
const JOB_DONE = {
  structure: ['structure'], grouting: ['grouting'], painting: ['painting'], wiring: ['wiring', 'inverter'],
  panels: ['panels'], office: ['documents', 'dcr', 'rts'],
  net_meter: ['net_meter'], subsidy: ['subsidy'],
}
const DONE_PART_LABEL = { documents: 'Documents', dcr: 'DCR', rts: 'RTS', wiring: 'Wiring', inverter: 'Inverter' }
const DONE_DAYS = 30   // routers/today.DONE_DAYS: without a search, Done shows this many days back
const NO_CUSTOMERS = {}

// { date (latest), by, parts (office: each part) } when `p` is done for `job`, else null.
function doneFor(p, job) {
  const keys = JOB_DONE[job]
  if (!keys || !p?.done || !keys.every((k) => p.done[k])) return null
  const date = keys.map((k) => p.done[k][0]).filter(Boolean).sort().pop() || null
  const by = keys.map((k) => p.done[k][1]).find(Boolean) || null
  const parts = keys.length > 1 ? keys.map((k) => ({ key: k, date: p.done[k][0] || null, by: p.done[k][1] || null })) : null
  return { date, by, parts }
}
function daysBetween(from, to) {
  if (!from || !to) return null
  const ms = Date.parse(`${to.slice(0, 10)}T00:00:00Z`) - Date.parse(`${from.slice(0, 10)}T00:00:00Z`)
  return Number.isNaN(ms) ? null : Math.round(ms / 86400000)
}
// Why a customer is on no list (`off` from the server).
function offText(off) {
  if (!off) return ''
  if (off.kind === 'finished') return `Subsidy received${off.date ? ` ${fmtDate(off.date)}` : ''} – all work finished`
  if (off.kind === 'on_hold') {
    return `On hold${off.since ? ` since ${fmtDate(off.since)}` : ''}${off.by ? ` by ${off.by}` : ''}${off.reason ? ` – ${off.reason}` : ''}`
  }
  if (off.kind === 'imported') return 'Added by the portal import as already installed'
  return ''
}
const OFF_TONE = { finished: 'ok', on_hold: 'warn', imported: 'plain' }

// A list's assignments (`today_assign.<job>` on the customer): one per list
// (job = the list's id, covering every action), except Office papers, which
// has two: Documents ready, and DCR ready + RTS upload (routers/today.JOB_WORKER_STEP).
const ASSIGN_JOBS = {
  office: [
    { job: 'office', actions: ['document_upload'], label: 'Docs' },
    { job: 'dcr_rts', actions: ['dcr_ready', 'rts_upload'], label: 'DCR/RTS' },
  ],
}
// The list's assignments that have workers: [{job, actions, label, workers}].
function jobsOf(team, allWorkers) {
  return (ASSIGN_JOBS[team.id] || [{ job: team.id, actions: null, label: null }])
    .map((j) => ({ ...j, workers: allWorkers?.[j.job] || null }))
    .filter((j) => j.workers)
}
// Row layout: every row of a list (and of its Done table) has the same
// fixed-width action slots, empty where that row has nothing, so the days,
// the Assign box and the icons sit in one straight column whatever each row
// holds. From xl the actions get their own column; below that their own line.
// No tick buttons: steps are ticked by the worker's site link (or the
// customer signing / the DCR upload), and corrected in Installations → Manage.
const SLOT_W = { assign: 'md:w-40', assignOffice: 'md:w-36', icon: 'md:w-8' }
// Slots in order: per assignment (Office papers: Documents, then DCR & RTS)
// its Assign box and its Send; then Hold, Edit, Open.
function rowSlots(team, jobs, canWrite, canHold, canEdit) {
  const office = team.id === 'office'
  const groups = office
    ? ASSIGN_JOBS.office.map((j) => {
      const has = jobs.some((x) => x.job === j.job)
      return { job: j.job, assign: has && canWrite, send: has }
    })
    : [{ job: jobs[0]?.job || null, assign: jobs.length > 0 && canWrite, send: jobs.length > 0 }]
  return {
    edit: canEdit,   // Edit customer details (the customer form), on every row
    below: false,
    assignW: office ? SLOT_W.assignOffice : SLOT_W.assign,
    groups,
    hold: jobs.length > 0 && !team.noSplit && canHold,
  }
}
const rowGrid = (slots) => `px-4 sm:px-5 py-2.5 grid grid-cols-[minmax(0,1fr)_auto] ${slots.below ? '' : 'xl:grid-cols-[minmax(0,1fr)_5.5rem_auto]'} gap-x-4 gap-y-2 items-center hover:bg-gray-50/60 dark:hover:bg-white/[0.02]`
const daysCell = (slots) => `w-[5.5rem] text-right leading-tight row-start-1 col-start-2 ${slots.below ? '' : 'xl:row-auto xl:col-auto'}`
const actionsCell = (slots) => `col-span-full ${slots.below ? 'lg:flex-nowrap' : 'xl:col-span-1 md:flex-nowrap'} flex flex-wrap items-center gap-1.5 md:justify-end`
// One slot: its content, or (from md) an empty box of the same width.
function Slot({ w, children }) {
  return children
    ? <div className={`${w} shrink-0 flex justify-center`}>{children}</div>
    : <div aria-hidden className={`hidden md:block ${w} shrink-0`} />
}
// Edit customer details (opens the customer form).
function EditButton({ name, opening, onEdit }) {
  return (
    <button onClick={onEdit} disabled={opening} className={iconBtn} title="Edit customer details" aria-label={`Edit ${name}'s details`}>
      {opening ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Pencil className="w-4 h-4" />}
    </button>
  )
}
// The slots a row doesn't use, before its own Edit / Open buttons (Done rows).
function EmptySlots({ slots }) {
  return (
    <>
      {slots.groups.map((g) => (
        <Fragment key={g.job || 'main'}>
          {g.assign && <Slot w={slots.assignW} />}
          {g.send && <Slot w={SLOT_W.icon} />}
        </Fragment>
      ))}
      {slots.hold && <Slot w={SLOT_W.icon} />}
    </>
  )
}

function saved(key, fallback) {
  try { return localStorage.getItem(key) || fallback } catch { return fallback }
}
function save(key, value) {
  try { localStorage.setItem(key, value) } catch { /* private window */ }
}

function whatsappText(team, rows, people, today) {
  const lines = [`*${team.who} · ${dateLine(today)}*`]
  let n = 0
  const ready = rows.filter((r) => r.ready && r.actions.length)
  if (ready.length) lines.push('')
  for (const r of ready) {
    const p = people[r.id]
    n += 1
    const bits = [p.name]
    if (p.kw) bits.push(`${p.kw} kW`)
    if (p.city) bits.push(p.city)
    if (p.phone) bits.push(p.phone)
    const what = r.actions.length > 1 ? ` (${r.actions.map((a) => ACTION_LABEL[a].replace(/ done$/, '')).join(' + ')})` : ''
    lines.push(`${n}. ${bits.join(' · ')}${what}`)
  }
  if (!n) lines.push('', 'Nothing ready today.')
  return lines.join('\n')
}

// Drop one customer from every list and Done table (put on hold): no reload,
// so the other rows keep their place.
function withoutCustomer(prev, id) {
  const jobs = Object.fromEntries(Object.entries(prev.jobs).map(([job, rows]) => [job, rows.filter((r) => r.id !== id)]))
  const customers = { ...prev.customers }
  delete customers[id]
  const next = { ...prev, jobs, customers, on_hold: (prev.on_hold || 0) + 1 }
  return next
}

// The message for one worker: their customers on this job's list, each with
// the worker's own site link (`links`: id → url) where there is one.
function workerText(team, worker, ids, people, today, links = {}) {
  const lines = [`*${team.name} · ${dateLine(today)}*`, `${worker}: ${ids.length} customer${ids.length === 1 ? '' : 's'}`]
  ids.forEach((id, i) => {
    lines.push('', ...customerLines(people[id], i + 1))
    if (links[id]) lines.push(`Send photos here: ${links[id]}`)
  })
  return lines.join('\n')
}

function copyLink(url) {
  navigator.clipboard.writeText(url).then(() => toast.success('Link copied'), () => toast.error(url, { duration: 10000 }))
}

// Payment received: most received first; No payment: newest registered first.
// Equal amounts → newest registered first. No date → last.
const newestFirst = (a, b) => (b.registered || '').localeCompare(a.registered || '')
// Assigned: rows with a worker for this job, grouped by worker (A–Z), each
// worker's in the same order as the two tables below. Assigning moves a row
// there at once; once the step is ticked (site link, Manage) the row leaves.
// With a chosen sort (`sorted`), the rows come in already in that order and
// each table keeps it.
function splitByPayment(rows, people, job, sorted = false) {
  const paid = [], unpaid = []
  for (const r of rows) (people[r.id]?.paid ? paid : unpaid).push(r)
  if (!sorted) {
    paid.sort((a, b) => (people[b.id].received || 0) - (people[a.id].received || 0) || newestFirst(people[a.id], people[b.id]))
    unpaid.sort((a, b) => newestFirst(people[a.id], people[b.id]))
  }
  const worker = (r) => people[r.id]?.assigned?.[job]
  const assigned = [...paid, ...unpaid].filter(worker)
    .sort((a, b) => worker(a).localeCompare(worker(b)))   // stable: keeps the order above per worker
  return { assigned, paid: paid.filter((r) => !worker(r)), unpaid: unpaid.filter((r) => !worker(r)) }
}

// "Sort by" on a list: the subsidy portal application date (latest first is
// the default) or money received. Rows without a portal date go last; equal
// values keep the list's own order (Array.sort is stable).
const DEFAULT_SORT = 'portal_latest'
const SORTS = [
  ['portal_latest', 'Portal date (latest)', 'Latest portal date first'],
  ['portal_oldest', 'Portal date (oldest)', 'Oldest portal date first'],
  ['money', 'Money received', 'Most money received first'],
]
function sortRows(rows, people, how) {
  const portal = (r) => people[r.id]?.portal_date || null
  const byPortal = (a, b, dir) => {
    const x = portal(a), y = portal(b)
    if (x == null || y == null) return (x == null) - (y == null)
    return dir * x.localeCompare(y)
  }
  const cmp = {
    portal_latest: (a, b) => byPortal(a, b, -1),
    portal_oldest: (a, b) => byPortal(a, b, 1),
    money: (a, b) => (people[b.id]?.received || 0) - (people[a.id]?.received || 0) || byPortal(a, b, 1),
  }[how]
  return cmp ? [...rows].sort(cmp) : rows
}

// Put one customer's fresh rows (GET /today/customer/{id}) into the board:
// drop their old rows and insert each new one at the position the server gave,
// which is where a full reload would show it.
function applySlice(prev, part) {
  const id = part.id
  const customers = { ...prev.customers }
  if (part.customer) customers[id] = part.customer
  else delete customers[id]
  const place = (rows, hit) => {
    const out = (rows || []).filter((r) => r.id !== id)
    if (hit) out.splice(hit.at, 0, hit.row)
    return out
  }
  const jobs = Object.fromEntries(Object.entries(prev.jobs).map(([job, rows]) => [job, place(rows, part.jobs?.[job])]))
  const next = { ...prev, customers, jobs }
  return next
}

const todaySearchable = (p) => [p.name, p.phone, p.consumer_no, p.subsidy_app_no, p.app_no]

export default function TodayPage() {
  const { can } = useAuth()
  const canWrite = can(PERM.INSTALLATIONS_WRITE)
  const [data, setData] = useState(null)
  const [confirm, confirmDialog] = useConfirm()
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [team, setTeam] = useState(() => saved('today.team', 'structure'))
  const [district, setDistrict] = useState('')
  const [dealer, setDealer] = useState('')
  const [portal, setPortal] = useState('')   // '' | found | missing (utils/portal.js)
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')         // `search`, once typing pauses
  const [busy, setBusy] = useState(null)          // `${id}:${action}` being saved
  const [showMessage, setShowMessage] = useState(false)
  const [manageCustomer, setManageCustomer] = useState(null)
  const [editCustomer, setEditCustomer] = useState(null)   // the full record, in the customer form
  const [openingEdit, setOpeningEdit] = useState(null)     // id being loaded for the form
  const canEditCustomers = can(PERM.CUSTOMERS_UPDATE)
  const [openTables, setOpenTables] = useState(() => new Set())   // `${job}|paid|unpaid|done` = shown (folded at first); `${job}|assigned` = folded (open at first)
  // /today/lookup's answer for `query`: customers on no list (on hold, imported, finished).
  const [lookup, setLookup] = useState({ query: '', customers: NO_CUSTOMERS, more: false })
  const [boardVersion, setBoardVersion] = useState(0)   // bumped on each full load: the lookup asks again
  // Tabs: the day's work, and (admins with inventory:manage) Inventory & Orders.
  const canInventory = can(PERM.INVENTORY_MANAGE)
  const [view, setView] = useState(() => saved('today.view', 'today'))
  const tab = canInventory ? view : 'today'
  const [inventoryReload, setInventoryReload] = useState(0)
  function pickView(v) { setView(v); save('today.view', v) }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await getToday()
      setData(res.data.data)
      setFailed(false)
      setBoardVersion((v) => v + 1)
    } catch {
      setFailed(true)
      toast.error("Couldn't load today's work")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  // Ticks also come from Manage, site links, signing and DCR uploads: show
  // the latest board when the page is looked at again (and every 2 minutes
  // while it's open), so it never acts on an old copy for long. Safe either
  // way: the server never lets a stale screen overwrite a tick.
  useEffect(() => {
    let last = Date.now()
    const fresh = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < 30_000) return
      last = Date.now()
      getToday().then((res) => { setData(res.data.data); setBoardVersion((v) => v + 1) }).catch(() => {})
    }
    const timer = setInterval(() => { last = 0; fresh() }, 120_000)
    document.addEventListener('visibilitychange', fresh)
    window.addEventListener('focus', fresh)
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', fresh); window.removeEventListener('focus', fresh) }
  }, [])

  // After a change for one customer, fetch only their rows and put them in
  // place (no stock is kept, so nobody else's rows change).
  const refreshCustomer = useCallback(async (id) => {
    try {
      const res = await getTodayCustomer(id)
      setData((prev) => (prev ? applySlice(prev, res.data.data) : prev))
    } catch {
      await load()
    }
  }, [load])

  function pickTeam(id) { setTeam(id); setShowMessage(false); save('today.team', id) }

  useEffect(() => {
    const t = setTimeout(() => setQuery(search), 150)
    return () => clearTimeout(t)
  }, [search])
  const people = useMemo(() => data?.customers || {}, [data])
  // Words found nowhere on the board are matched loosely (misspelt names).
  const words = useMemo(
    () => searchPlan(searchWords(query), Object.values(people).map(todaySearchable)),
    [query, people],
  )
  const searching = words.length > 0
  // A search looks at everyone: District / Dealer only narrow the lists without one.
  const inFilters = useCallback((p) => (!district || p.district === district) && (!dealer || p.dealer === dealer)
    && (!portal || (portal === 'found') === Boolean(p.portal_found)), [district, dealer, portal])
  const shown = useCallback((id) => {
    const p = people[id]
    if (!p) return false
    return searching ? matchesWords(words, todaySearchable(p)) : inFilters(p)
  }, [people, searching, words, inFilters])
  const rowsFor = useCallback((job) => (data?.jobs?.[job] || []).filter((r) => shown(r.id)), [data, shown])

  // Customers on no list who match the search (asked of the server: most of
  // them aren't on the board at all), merged with the board's own records.
  useEffect(() => {
    if (!searchWords(query).length) return undefined
    let live = true
    const t = setTimeout(async () => {
      try {
        const res = await lookupToday(query)
        if (live) setLookup({ query, customers: res.data.data.customers || NO_CUSTOMERS, more: !!res.data.data.more })
      } catch { /* the lists still search the board */ }
    }, 250)
    return () => { live = false; clearTimeout(t) }
  }, [query, boardVersion])
  const extra = searching && lookup.query === query ? lookup.customers : NO_CUSTOMERS
  const everyone = useMemo(() => ({ ...extra, ...people }), [extra, people])
  const matchesSearch = useCallback(
    (id, p) => !!extra[id] || matchesWords(words, todaySearchable(p)),
    [extra, words],
  )
  // Found only by a similar spelling: after the exact matches, tagged. A
  // customer from the lookup carries the server's answer.
  const isSimilar = useCallback((id) => {
    if (!searching) return false
    if (extra[id] && !people[id]) return !!extra[id].similar
    return !!people[id] && onlySimilar(query, todaySearchable(people[id]))
  }, [searching, extra, people, query])
  // A list's Done table: latest first. Without a search, the last DONE_DAYS
  // days within the filters; with one, every match whatever the date.
  const doneRows = useCallback((job) => {
    if (!JOB_DONE[job]) return []
    const out = []
    for (const [id, p] of Object.entries(searching ? everyone : people)) {
      const d = doneFor(p, job)
      if (!d) continue
      const ago = daysBetween(d.date, data?.today)
      if (searching ? !matchesSearch(id, p) : (!inFilters(p) || ago == null || ago > DONE_DAYS)) continue
      out.push({ id, ...d, ago })
    }
    out.sort((a, b) => (b.date || '').localeCompare(a.date || '')
      || (everyone[a.id].name || '').localeCompare(everyone[b.id].name || ''))
    return exactFirst(out, (r) => isSimilar(r.id))
  }, [searching, everyone, people, data, matchesSearch, inFilters, isSimilar])
  // While searching: matches on no job list that are in no Done table either
  // (on hold before any step was done). Everyone else on no list shows in the
  // Done tables, with the reason on their row.
  const offNowhere = searching
    ? Object.entries(everyone).filter(([id, p]) => p.off && !Object.keys(p.done || {}).length && matchesSearch(id, p))
      .sort(([, a], [, b]) => (a.name || '').localeCompare(b.name || ''))
    : []
  const offNowhereRanked = exactFirst(offNowhere, ([id]) => isSimilar(id))
  // Which lists each customer is on ("Now on" in the Done tables).
  const listsOf = useMemo(() => {
    const m = {}
    for (const t of TEAMS) for (const r of data?.jobs?.[t.id] || []) (m[r.id] ||= []).push(t.name)
    return m
  }, [data])

  const districts = useMemo(() => [...new Set(Object.values(people).map((p) => p.district).filter(Boolean))].sort(), [people])
  const dealers = useMemo(() => [...new Set(Object.values(people).map((p) => p.dealer).filter(Boolean))].sort(), [people])

  // 'inverter' (remembered from before Wiring & inverter became one list) → 'wiring'.
  const current = TEAMS.find((t) => t.id === (team === 'inverter' ? 'wiring' : team)) || TEAMS[0]
  // Phones: keep the chosen list's pill in view in the sideways strip (moves
  // only the strip, never the page).
  const stripRef = useRef(null)
  useEffect(() => {
    const strip = stripRef.current
    const pill = strip?.querySelector('[aria-current="true"]')
    if (!strip || !pill || !strip.clientWidth) return
    strip.scrollLeft = pill.offsetLeft - (strip.clientWidth - pill.offsetWidth) / 2
  }, [current.id, data])
  // Money amounts reach the page only for payments:manage, so only they get that sort.
  const canMoney = can(PERM.PAYMENTS_MANAGE)
  const [savedSort, setSavedSort] = useState(() => saved('today.sort', DEFAULT_SORT))
  const sortBy = SORTS.some(([v]) => v === savedSort) && (canMoney || savedSort !== 'money') ? savedSort : DEFAULT_SORT
  function pickSort(v) { setSavedSort(v); save('today.sort', v) }
  const sortHint = SORTS.find(([v]) => v === sortBy)[2]
  // A search lists exact matches first in every table, then similar spellings.
  const rows = exactFirst(sortRows(rowsFor(current.id), people, sortBy), (r) => isSimilar(r.id))
  const open = (id) => setManageCustomer({ id, CONSUMER_NAME: everyone[id]?.name })
  // Edit customer details: load the full record, then open the same customer
  // form as the Customers page. After a save only that customer is refreshed
  // (a customer on no list: the whole board, so the search sees the change).
  async function openEdit(id) {
    if (openingEdit) return
    setOpeningEdit(id)
    try {
      const res = await getCustomer(id)
      setEditCustomer(res.data.data)
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Couldn't open this customer")
    } finally {
      setOpeningEdit(null)
    }
  }
  function afterEdit(id) {
    setEditCustomer(null)
    if (people[id] && !people[id].off) refreshCustomer(id)
    else load()
  }
  const done = doneRows(current.id)
  const doneKey = `${current.id}|done`
  const doneOpen = searching || openTables.has(doneKey)

  const counts = (t) => {
    const list = rowsFor(t.id)
    return { all: list.length, ready: list.filter((r) => r.ready).length, notReady: list.filter((r) => !r.ready).length }
  }
  // While searching, the other lists the matches are on ("Found in").
  const elsewhere = searching
    ? TEAMS.filter((t) => t.id !== current.id).map((t) => ({ t, n: rowsFor(t.id).length })).filter((x) => x.n > 0)
    : []
  const fill = (s) => s.replace('{stuck}', `${(data?.stuck_days ?? 10) + 1}+`).replace('{target}', data?.target_days ?? 30)
  const message = data ? whatsappText(current, rows, people, data.today) : ''
  const jobs = jobsOf(current, data?.workers)   // this list's assignments (with workers)
  const workers = jobs.length > 0 ? jobs : null   // null = no workers for this list
  const split = workers && !current.noSplit ? splitByPayment(rows, people, jobs[0].job, true) : null
  // Assigned customers per worker on this list (any of its assignments), in the order shown.
  const byWorker = new Map()
  for (const r of split ? [...split.assigned, ...split.paid, ...split.unpaid] : rows) {
    for (const j of jobs) {
      const w = people[r.id]?.assigned?.[j.job]
      if (!w) continue
      if (!byWorker.has(w)) byWorker.set(w, [])
      if (!byWorker.get(w).includes(r.id)) byWorker.get(w).push(r.id)
    }
  }

  async function assign(row, job, worker) {
    // Changing the worker after their link went out: the old link stops
    // showing this job at once (it reads the assignment), and nothing goes to
    // the new worker until Send. Ask first.
    const p = people[row.id]
    const old = p?.assigned?.[job]
    const oldLink = old && old !== worker && SITE_LINK_JOBS.has(job) && !jobAllSent(p, job) ? p.links?.[old] : null
    if (oldLink) {
      const ok = await confirm({
        title: worker ? `Give ${JOB_NAME[job]} to ${worker}?` : `Take ${JOB_NAME[job]} off ${old}?`,
        body: (
          <div className="space-y-2">
            <p>{old}&apos;s link was sent {shortDay(oldLink.sent_at)}{oldLink.opened_at ? ' and opened' : ''}. It stops showing <b>{JOB_NAME[job]}</b> for {p.name} at once.</p>
            {worker && <p>Nothing is sent to {worker} until you tap Send.</p>}
          </div>
        ),
        confirmLabel: worker ? `Give to ${worker}` : 'Unassign',
      })
      if (!ok) return
    }
    setBusy(`${row.id}:assign`)
    try {
      await assignWorker({ customer_id: row.id, job, worker: worker || null })
      setData((prev) => {
        const p = prev.customers[row.id]
        const assigned = { ...(p.assigned || {}) }
        if (worker) assigned[job] = worker; else delete assigned[job]
        return { ...prev, customers: { ...prev.customers, [row.id]: { ...p, assigned } } }
      })
      toast.success(worker ? `Assigned to ${worker}` : 'Unassigned')
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Couldn't save. Try again.")
    } finally {
      setBusy(null)
    }
  }

  // Send: on a site job, the worker's own link for each customer is made (or
  // renewed) now, on this tap, and goes in the message. Never before Send.
  async function sendToWorker(worker, ids) {
    const phone = data?.worker_phones?.[worker]
    const team = current
    if (!phone) toast(`No mobile saved for ${worker}. Pick the chat in WhatsApp, or add it in Dropdown Lists → Workers.`, { duration: 6000 })
    if (!SITE_LINK_JOBS.has(team.id)) {
      openWhatsApp(phone, workerText(team, worker, ids, people, data.today))
      return
    }
    let made = {}
    try {
      await openWhatsAppWhenReady(phone, async () => {
        made = (await sendSiteLinks(worker, ids, team.id)).data.data.links
        const linked = ids.filter((id) => made[id])
        if (!linked.length) throw new Error('no link')   // closes the blank WhatsApp tab
        const urls = Object.fromEntries(Object.entries(made).filter(([, l]) => l).map(([id, l]) => [id, l.url]))
        return workerText(team, worker, linked, people, data.today, urls)
      })
    } catch (err) {
      if (err?.message === 'no link') {
        toast.error(noLinkText(team.id, worker), { duration: 7000 })
        load()
        return
      }
      toast.error(err?.response?.data?.detail || "Couldn't make the link. Try again.")
      return
    }
    // Customers without a link were left out of the message: say who.
    const left = ids.filter((id) => !made[id])
    if (left.length) {
      toast.error(`Left out of the message (already ticked, or no longer assigned to ${worker}): ${left.map((id) => people[id]?.name).filter(Boolean).join(', ')}`,
        { duration: 9000 })
      load()
      return
    }
    // Show "Link sent" on the rows at once.
    setData((prev) => {
      if (!prev) return prev
      const customers = { ...prev.customers }
      for (const [id, link] of Object.entries(made)) {
        if (link && customers[id]) customers[id] = { ...customers[id], links: { ...(customers[id].links || {}), [worker]: link } }
      }
      return { ...prev, customers }
    })
  }

  // Put on hold: the customer leaves every list at once and the save runs
  // behind it. Nothing reloads, so the rest of the list stays where it was.
  // If the save fails they come back (their fresh rows from the server).
  // Asks first: one stray tap would take the customer off every list.
  async function hold(row) {
    const id = row.id
    const name = people[id]?.name
    const ok = await confirm({
      title: `Put ${name || 'this customer'} on hold?`,
      body: (
        <div className="space-y-2">
          <p>They will leave <b>every list</b> on the Today page and stop counting on Inventory &amp; Orders.</p>
          <p>Find them later under <b>On hold</b> on the Installations page (Manage → Take off hold).</p>
        </div>
      ),
      tone: 'danger',
      confirmLabel: 'Put on hold',
    })
    if (!ok) return
    setData((prev) => (prev ? withoutCustomer(prev, id) : prev))
    try {
      await updateInstallationHold(id, { on_hold: true })
    } catch (err) {
      toast.error(err?.response?.data?.detail || `Couldn't put ${name} on hold. Try again.`)
      await refreshCustomer(id)
      return
    }
    toast((tt) => (
      <span className="flex items-center gap-3 text-sm">
        <span>{name} put on hold.</span>
        <button
          className="font-semibold underline"
          onClick={async () => {
            toast.dismiss(tt.id)
            try {
              await updateInstallationHold(id, { on_hold: false })
              setData((prev) => (prev ? { ...prev, on_hold: Math.max((prev.on_hold || 1) - 1, 0) } : prev))
              await refreshCustomer(id)
              toast.success('Taken off hold')
            } catch {
              toast.error("Couldn't undo. Take them off hold on the Installations page.")
            }
          }}
        >
          Undo
        </button>
      </span>
    ), { duration: 6000 })
  }

  function toggleTable(key) {
    setOpenTables((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key); else next.add(key)
      return next
    })
  }

  const slots = rowSlots(current, jobs, canWrite, can(PERM.CUSTOMERS_HOLD) && !!split, canEditCustomers)
  const rowProps = {
    team: current, canWrite, busy, jobs, slots,
    canHold: can(PERM.CUSTOMERS_HOLD),
    onAssign: assign, onHold: hold,
    onSend: (r, worker) => sendToWorker(worker, [r.id]),
    openingEdit,
  }
  // Hold only for customers with no payment (on any table).
  const renderRows = (list) => (
    <ul className="divide-y divide-gray-100 dark:divide-white/5">
      {list.map((r) => (
        <Row key={r.id} r={r} p={people[r.id]} similar={isSimilar(r.id)} {...rowProps} canHold={rowProps.canHold && !!split && !people[r.id]?.paid} onOpen={() => open(r.id)} onEdit={() => openEdit(r.id)} />
      ))}
    </ul>
  )

  const sections = [...new Set(TEAMS.map((t) => t.section))]

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
      {confirmDialog}
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <div className="flex items-baseline gap-3 flex-1 min-w-[200px]">
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Today</h1>
          <p className={`text-[13px] ${muted} truncate`}>
            {data ? `${dateLine(data.today)} · what each team can do now` : 'Loading…'}
          </p>
        </div>
        {tab === 'today' && (
          <button
            onClick={load}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors"
            title="Fetch the latest"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
          </button>
        )}
      </div>

      {canInventory && (
        <div role="tablist" aria-label="Today" className="flex items-center gap-1 mb-4 border-b border-gray-200 dark:border-white/10 overflow-x-auto [scrollbar-width:none]">
          {[['today', 'Today'], ['inventory', 'Inventory & Orders']].map(([id, label]) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => pickView(id)}
              className={`h-10 px-3 -mb-px border-b-2 text-[13px] font-semibold whitespace-nowrap transition-colors ${tab === id
                ? 'border-[#1a3a2a] dark:border-emerald-400 text-[#1a3a2a] dark:text-emerald-300'
                : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100'}`}
            >
              {label}
            </button>
          ))}
        </div>
      )}

      {tab === 'inventory' ? (
        <InventoryOrdersTab
          reloadSignal={inventoryReload}
          onOpen={(id, name) => setManageCustomer({ id, CONSUMER_NAME: name })}
        />
      ) : loading && !data ? (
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
          {/* Filters: search, district, dealer, sort — one bar */}
          <div className={`${card} flex flex-wrap items-center gap-2 px-3 py-2.5 mb-4`}>
            <label className="relative flex-1 min-w-[220px] lg:max-w-md">
              <span className="sr-only">Search in {current.name}</span>
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 dark:text-gray-500 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape') { setSearch(''); setQuery('') } }}
                placeholder="Search name, phone, consumer no…"
                className={`${control} w-full pl-9 pr-8 ${searching ? '!border-[#1a3a2a] ring-2 ring-[#1a3a2a]/15 dark:!border-emerald-500/60 dark:ring-emerald-500/20' : ''}`}
              />
              {search && (
                <button
                  onClick={() => { setSearch(''); setQuery('') }}
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                  aria-label="Clear search" title="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </label>
            <select className={`${control} pl-2.5 pr-7 ${district ? activeTint : ''}`} value={district} onChange={(e) => setDistrict(e.target.value)} aria-label="District">
              <option value="">All districts</option>
              {districts.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <select className={`${control} pl-2.5 pr-7 max-w-[13rem] ${dealer ? activeTint : ''}`} value={dealer} onChange={(e) => setDealer(e.target.value)} aria-label="Dealer">
              <option value="">All dealers</option>
              {dealers.map((d) => <option key={d} value={d}>{d}</option>)}
            </select>
            <select className={`${control} pl-2.5 pr-7 ${portal ? activeTint : ''}`} value={portal} onChange={(e) => setPortal(e.target.value)} aria-label="In portal or missing"
              title="Is the customer's consumer number on the government portal's application list?">
              <option value="">Portal: all</option>
              {Object.entries(PORTAL_FILTER_LABEL).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
            {/* Sort by: applies inside every table of the list; remembered on this device */}
            <label className="relative">
              <span className="sr-only">Sort customers</span>
              <ArrowUpDown className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400 pointer-events-none" />
              <select
                className={`${control} pl-8 pr-7 ${sortBy !== DEFAULT_SORT ? activeTint : ''}`}
                value={sortBy}
                onChange={(e) => pickSort(e.target.value)}
                title={sortHint || "The list's own order"}
              >
                {SORTS.filter(([v]) => canMoney || v !== 'money').map(([v, label]) => (
                  <option key={v} value={v}>{`Sort: ${label}`}</option>
                ))}
              </select>
            </label>
            {searching && (district || dealer || portal) && (
              <span className={`text-[12px] ${muted}`}>District / dealer / portal filters are off while searching.</span>
            )}
            {(district || dealer || portal || search || sortBy !== DEFAULT_SORT) && (
              <button
                onClick={() => { setDistrict(''); setDealer(''); setPortal(''); setSearch(''); setQuery(''); pickSort(DEFAULT_SORT) }}
                className={`text-[13px] font-semibold ${muted} hover:text-gray-900 dark:hover:text-gray-100 px-1`}
              >
                Clear
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-[15rem_minmax(0,1fr)] gap-4 items-start">
            {/* Lists: a strip on phones, a side list on wide screens */}
            <nav aria-label="Lists" className="min-w-0 lg:sticky lg:top-4">
              <div ref={stripRef} className="relative flex lg:hidden gap-1.5 overflow-x-auto [scrollbar-width:none] -mx-4 px-4 sm:mx-0 sm:px-0 pb-1">
                {TEAMS.map((t) => {
                  const n = counts(t)
                  const active = t.id === current.id
                  const num = t.stuck ? n.all : n.ready
                  return (
                    <button
                      key={t.id}
                      onClick={() => pickTeam(t.id)}
                      aria-current={active}
                      className={`shrink-0 inline-flex items-center gap-1.5 h-9 px-3 rounded-full border text-[13px] font-semibold whitespace-nowrap transition-colors ${active
                        ? 'bg-[#1a3a2a] border-[#1a3a2a] text-white dark:bg-emerald-500 dark:border-emerald-500 dark:text-[#0f2419]'
                        : 'bg-white dark:bg-[#16201b] border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200'}`}
                    >
                      {t.name}
                      <span className={`tabular-nums ${active ? 'opacity-90' : t.stuck && num ? 'text-red-600 dark:text-red-400' : muted}`}>{num}</span>
                    </button>
                  )
                })}
              </div>

              <div className={`${card} hidden lg:block py-1.5`}>
                {sections.map((section) => (
                  <div key={section} className="py-1">
                    <p className={`px-3.5 pt-1.5 pb-1 text-[10.5px] font-semibold uppercase tracking-wider ${muted}`}>{section}</p>
                    {TEAMS.filter((t) => t.section === section).map((t) => {
                      const n = counts(t)
                      const active = t.id === current.id
                      const num = t.stuck ? n.all : n.ready
                      return (
                        <button
                          key={t.id}
                          onClick={() => pickTeam(t.id)}
                          aria-current={active}
                          title={t.stuck ? `${n.all} customers` : `${n.ready} ready${n.notReady ? `, ${n.notReady} not ready` : ''}`}
                          className={`relative w-full flex items-center gap-2 h-9 pl-3.5 pr-3 text-left text-[13px] transition-colors ${active
                            ? 'bg-emerald-50 dark:bg-emerald-500/10 text-[#1a3a2a] dark:text-emerald-200 font-semibold'
                            : 'text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/[0.04]'}`}
                        >
                          {active && <span className="absolute left-0 top-1.5 bottom-1.5 w-[3px] rounded-r bg-[#1a3a2a] dark:bg-emerald-400" />}
                          <span className="flex-1 min-w-0 truncate">{t.name}</span>
                          {!t.stuck && n.notReady > 0 && (
                            <span className="text-[11px] font-medium text-amber-600 dark:text-amber-400 tabular-nums" title={`${n.notReady} not ready`}>+{n.notReady}</span>
                          )}
                          <span className={`min-w-[1.75rem] px-1.5 py-px rounded-full text-center text-[12px] font-bold tabular-nums ${t.stuck && num
                            ? 'bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300'
                            : active
                              ? 'bg-[#1a3a2a] text-white dark:bg-emerald-500 dark:text-[#0f2419]'
                              : 'bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-200'}`}
                          >
                            {num}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                ))}
                <p className={`px-3.5 pt-2 pb-1.5 mt-1 border-t border-gray-100 dark:border-white/5 text-[11px] ${muted}`}>
                  Number = ready now{TEAMS.some((t) => !t.stuck && counts(t).notReady) && <>, <span className="text-amber-600 dark:text-amber-400">+N</span> = not ready</>}
                </p>
              </div>
            </nav>

            {/* Chosen list */}
            <section className={`${card} min-w-0 overflow-hidden`}>
              <div className="px-4 sm:px-5 py-3.5 border-b border-gray-200 dark:border-white/10 flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                    <h2 className="text-[17px] font-bold text-gray-900 dark:text-gray-100">{current.name}</h2>
                    <span className={`text-[13px] ${muted}`}>{current.who}</span>
                  </div>
                  <p className={`mt-1 text-[12px] ${muted} flex items-start gap-1.5`}>
                    <Info className="w-3.5 h-3.5 mt-px shrink-0" />
                    <span>{fill(current.rule)}</span>
                  </p>
                </div>
                {!current.stuck && !workers && (
                  <button onClick={() => setShowMessage((v) => !v)} className={`${btnPlain} inline-flex items-center gap-1.5`}>
                    {showMessage ? <X className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                    {showMessage ? 'Close' : 'List for WhatsApp'}
                  </button>
                )}
              </div>

              {workers && byWorker.size > 0 && (
                <div className="px-4 sm:px-5 py-2.5 border-b border-gray-100 dark:border-white/5 bg-gray-50/70 dark:bg-white/[0.02] flex flex-wrap items-center gap-2">
                  <span className={`text-[12px] font-semibold ${muted} inline-flex items-center gap-1.5 mr-1`}>
                    <WhatsAppIcon className="w-3.5 h-3.5 text-[#25D366]" /> Send each worker their list
                  </span>
                  {[...byWorker.entries()].map(([w, ids]) => (
                    <button
                      key={w}
                      onClick={() => sendToWorker(w, ids)}
                      className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-full text-[12px] font-semibold border border-[#25D366]/50 text-[#128C7E] dark:text-[#25D366] bg-white dark:bg-transparent hover:bg-[#25D366]/10"
                      title={data.worker_phones?.[w] ? `WhatsApp ${w} their ${ids.length} customer${ids.length === 1 ? '' : 's'}` : `No mobile saved for ${w}`}
                    >
                      {w}
                      <span className="tabular-nums opacity-80">{ids.length}</span>
                      {!data.worker_phones?.[w] && <AlertCircle className="w-3.5 h-3.5 text-amber-500" />}
                    </button>
                  ))}
                </div>
              )}

              {showMessage && !current.stuck && !workers && (
                <div className="mx-4 sm:mx-5 mt-4 p-3 rounded-xl border border-dashed border-gray-300 dark:border-white/15 bg-gray-50 dark:bg-white/5 space-y-2">
                  <textarea
                    readOnly value={message} aria-label="WhatsApp message"
                    className="w-full h-44 text-xs font-mono p-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-800 dark:text-gray-100"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button onClick={() => copyText(message, toast)} className={`${btnPrimary} inline-flex items-center gap-1.5`}>
                      <Copy className="w-3.5 h-3.5" /> Copy
                    </button>
                    <span className={`text-xs ${muted}`}>Only jobs that are ready are listed.</span>
                  </div>
                </div>
              )}

              <div>
                {rows.length === 0 ? (
                  searching ? (
                    <div className={`py-10 text-center text-sm ${muted} space-y-2`}>
                      <p>
                        {done.length
                          ? `Nothing left to do in ${current.name} for this search – it's already done (see Done below).`
                          : elsewhere.length || offNowhere.length ? `No match in ${current.name}.` : 'No customer matches this search.'}
                      </p>
                      {elsewhere.length > 0 && (
                        <p className="flex flex-wrap justify-center items-center gap-2">
                          Found in:
                          {elsewhere.map(({ t, n }) => (
                            <button key={t.id} onClick={() => pickTeam(t.id)} className={`${btnPlain} font-semibold`}>
                              {t.name} ({n})
                            </button>
                          ))}
                        </p>
                      )}
                    </div>
                  ) : (
                    <div className={`py-12 text-center text-sm ${muted}`}>
                      <CheckCircle2 className="w-7 h-7 mx-auto mb-2 text-emerald-500/70" />
                      Nothing here right now.
                    </div>
                  )
                ) : split ? (
                  [
                    ['assigned', 'Assigned', sortHint ? `By worker · ${sortHint.toLowerCase()}` : 'By worker', split.assigned],
                    ['paid', 'Payment received', sortHint || 'Most received first', split.paid],
                    ['unpaid', 'No payment', sortHint || 'Newest registered first', split.unpaid],
                  ].map(([kind, title, sub, list]) => {
                    const key = `${current.id}|${kind}`
                    // Assigned starts open (its key in openTables means folded);
                    // the other two start folded. A search opens all three, so
                    // no match hides in a folded one.
                    const shownNow = searching || (kind === 'assigned' ? !openTables.has(key) : openTables.has(key))
                    return (
                      <div key={kind} className="border-b border-gray-100 dark:border-white/5 last:border-b-0">
                        <button
                          onClick={searching ? undefined : () => toggleTable(key)}
                          aria-expanded={shownNow}
                          className="w-full flex items-center gap-2 px-4 sm:px-5 h-10 text-left bg-gray-50/70 dark:bg-white/[0.02] hover:bg-gray-100/70 dark:hover:bg-white/[0.05]"
                        >
                          {shownNow ? <ChevronDown className="w-4 h-4 shrink-0 text-gray-500" /> : <ChevronRight className="w-4 h-4 shrink-0 text-gray-500" />}
                          <span className="text-[13px] font-semibold text-gray-900 dark:text-gray-100">{title}</span>
                          <span className="px-1.5 py-px rounded-full text-[11px] font-bold tabular-nums bg-white dark:bg-white/10 border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200">{list.length}</span>
                          <span className={`text-[12px] ${muted} truncate`}>{sub}</span>
                        </button>
                        {shownNow && (list.length ? renderRows(list) : <p className={`px-4 sm:px-5 py-3 text-[13px] ${muted}`}>None.</p>)}
                      </div>
                    )
                  })
                ) : renderRows(rows)}

                {JOB_DONE[current.id] && (
                  <div className="border-t border-gray-200 dark:border-white/10">
                    <button
                      onClick={searching ? undefined : () => toggleTable(doneKey)}
                      aria-expanded={doneOpen}
                      className="w-full flex items-center gap-2 px-4 sm:px-5 h-10 text-left bg-emerald-50/50 dark:bg-emerald-500/[0.04] hover:bg-emerald-50 dark:hover:bg-emerald-500/[0.08]"
                    >
                      {doneOpen ? <ChevronDown className="w-4 h-4 shrink-0 text-gray-500" /> : <ChevronRight className="w-4 h-4 shrink-0 text-gray-500" />}
                      <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span className="text-[13px] font-semibold text-gray-900 dark:text-gray-100">Done</span>
                      <span className="px-1.5 py-px rounded-full text-[11px] font-bold tabular-nums bg-white dark:bg-white/10 border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200">{done.length}</span>
                      <span className={`text-[12px] ${muted} truncate`}>
                        {searching ? 'Every match, any date · latest first' : `Last ${DONE_DAYS} days · latest first`}
                      </span>
                    </button>
                    {doneOpen && (done.length ? (
                      <ul className="divide-y divide-gray-100 dark:divide-white/5">
                        {done.map((d) => (
                          <DoneRow key={d.id} d={d} p={everyone[d.id]} similar={isSimilar(d.id)} lists={listsOf[d.id]} slots={slots} opening={openingEdit === d.id} onOpen={() => open(d.id)} onEdit={() => openEdit(d.id)} />
                        ))}
                      </ul>
                    ) : (
                      <p className={`px-4 sm:px-5 py-3 text-[13px] ${muted}`}>
                        {searching ? 'None for this search.' : `None in the last ${DONE_DAYS} days.`}
                      </p>
                    ))}
                  </div>
                )}
                {offNowhere.length > 0 && (
                  <div className={`border-t border-gray-200 dark:border-white/10 px-4 sm:px-5 py-2.5 text-[12px] ${muted} space-y-1`}>
                    {offNowhereRanked.map(([id, p]) => (
                      <p key={id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <button onClick={() => open(id)} className="font-semibold text-gray-900 dark:text-gray-100 hover:underline underline-offset-2">
                          {p.name}
                        </button>
                        <CommercialBadge type={p.type} />
                        <PortalBadge customer={p} shape="tag" />
                        <SimilarBadge similar={isSimilar(id)} shape="tag" />
                        <span className={`${chip} ${TONE[OFF_TONE[p.off.kind]] || TONE.plain}`}>{offText(p.off)}</span>
                        <span>No step done yet.</span>
                      </p>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>

          {data.on_hold > 0 && (
            <p className={`mt-3 text-xs ${muted}`}>
              {data.on_hold} customer{data.on_hold === 1 ? ' is' : 's are'} on hold and left out of this page.
            </p>
          )}
        </>
      )}

      {editCustomer && (
        <CustomerModal
          customer={editCustomer}
          onClose={() => setEditCustomer(null)}
          onSaved={() => afterEdit(editCustomer.id)}
        />
      )}

      {manageCustomer && (
        <InstallationModal
          customer={manageCustomer}
          canPayments={can(PERM.PAYMENTS_MANAGE)}
          canHold={can(PERM.CUSTOMERS_HOLD)}
          onClose={() => setManageCustomer(null)}
          onChanged={() => { load(); setInventoryReload((n) => n + 1) }}
        />
      )}
    </div>
  )
}

// One customer in a list's Done table: who, when it was done and by whom
// (Office papers: each part), which lists they are on now, or why they are on
// none. Only Open: undoing a step is done in Installations → Manage.
function DoneRow({ d, p, similar, lists, slots, opening, onOpen, onEdit }) {
  const equipment = [p.panels, p.inverter ? `${p.inverter} inverter` : null].filter(Boolean).join(' · ')
  const doneChip = (key, label, date, by) => (
    <span key={key} className={`${chip} ${TONE.ok} inline-flex items-center gap-1`}>
      <Check className="w-3 h-3" />{label} {date ? fmtDate(date) : '(no date)'}{by ? ` by ${by}` : ''}
    </span>
  )
  return (
    <li className={rowGrid(slots)}>
      <div className="min-w-0">
        <p className="flex items-baseline gap-2 min-w-0">
          <button
            onClick={onOpen}
            className="text-[14px] font-semibold truncate hover:underline underline-offset-2 text-left text-gray-900 dark:text-gray-100"
            title={`Open ${p.name} (Installations → Manage)`}
          >
            {p.name}
          </button>
          {p.type === 'Commercial' && <span className="self-center"><CommercialBadge type={p.type} /></span>}
          <span className="self-center"><PortalBadge customer={p} shape="tag" /></span>
          {similar && <span className="self-center"><SimilarBadge similar shape="tag" /></span>}
          <span className={`text-[12px] ${muted} truncate shrink-0 max-w-[50%]`}>
            {[p.kw ? `${p.kw} kW` : null, p.dealer].filter(Boolean).join(' · ')}
          </span>
        </p>
        <p className={`text-[12px] ${muted} flex flex-wrap items-center gap-x-2 gap-y-0.5`}>
          {p.phone && (
            <a href={`tel:${p.phone}`} className="inline-flex items-center gap-1 tabular-nums hover:text-[#1a3a2a] dark:hover:text-emerald-400">
              <Phone className="w-3 h-3" />{p.phone}
            </a>
          )}
          {p.consumer_no && <span className="tabular-nums">CN {p.consumer_no}</span>}
          {equipment && <span className="truncate">{equipment}</span>}
        </p>
        <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
          {d.parts
            ? d.parts.map((x) => doneChip(x.key, DONE_PART_LABEL[x.key], x.date, x.by))
            : doneChip('done', 'Done', d.date, d.by)}
          {p.off && <span className={`${chip} ${TONE[OFF_TONE[p.off.kind]] || TONE.plain}`}>{offText(p.off)}</span>}
          {lists?.length > 0 && (
            <span className={`text-[11px] ${muted}`}><span className="font-semibold">Now on:</span> {lists.join(' · ')}</span>
          )}
        </div>
      </div>

      <div className={daysCell(slots)}>
        {d.ago == null ? (
          <span className={`text-xs ${muted}`}>no date</span>
        ) : d.ago <= 0 ? (
          <span className="text-[13px] font-semibold text-emerald-700 dark:text-emerald-300">today</span>
        ) : (
          <>
            <span className="text-[17px] font-bold tabular-nums text-gray-900 dark:text-gray-100">{d.ago}</span>
            <span className={`text-[11px] ${muted}`}> {d.ago === 1 ? 'day' : 'days'}</span>
            <span className={`block text-[10.5px] ${muted}`}>ago</span>
          </>
        )}
      </div>

      <div className={actionsCell(slots)}>
        <EmptySlots slots={slots} />
        {slots.edit && <Slot w={SLOT_W.icon}><EditButton name={p.name} opening={opening} onEdit={onEdit} /></Slot>}
        <Slot w={SLOT_W.icon}>
          <button onClick={onOpen} className={iconBtn} title="Open in Installations → Manage" aria-label={`Open ${p.name}`}>
            <ExternalLink className="w-4 h-4" />
          </button>
        </Slot>
      </div>
    </li>
  )
}

// One customer on a list: who (name, size, dealer; phone, consumer no,
// equipment), what's in the way (chips), how long they've waited, and the
// actions (Assign, Send, Hold, Edit, Open).
function Row({ r, p, similar, team, canWrite, busy, jobs, slots, canHold, openingEdit, onAssign, onHold, onSend, onOpen, onEdit }) {
  const assignedTo = (job) => p.assigned?.[job] || ''
  // Office papers: assigning a part only matters while it is pending.
  const canAssign = (j) => !j.actions || j.actions.some((a) => r.actions.includes(a)) || !!assignedTo(j.job)
  // Assigned workers not shown in an Assign box (no box for this user / part): chips.
  const assignedChips = jobs.filter((j) => assignedTo(j.job) && !(canAssign(j) && canWrite))
  // Days since the subsidy portal application date (the 45-day target).
  const days = portalDays(p.portal_date)
  const daysTone = { ok: 'text-emerald-700 dark:text-emerald-400', warn: 'text-amber-600 dark:text-amber-400', bad: 'text-red-600 dark:text-red-400' }[portalDaysTone(days)]
  const equipment = [p.panels, p.inverter ? `${p.inverter} inverter` : null].filter(Boolean).join(' · ')
  const showLeft = p.left?.length > 0 && team.id !== 'structure'
  const link = jobs.length === 1 ? linkStatus(p, jobs[0].job, assignedTo(jobs[0].job)) : null
  const chips = [
    link && (link.url
      ? (
        <button key="ln" type="button" onClick={() => copyLink(link.url)} className={`${chip} ${TONE[link.tone]} hover:underline`}
          title={`Copy ${assignedTo(jobs[0].job)}'s link`}>
          {link.text}
        </button>
      )
      : <span key="ln" className={`${chip} ${TONE[link.tone]}`}>{link.text}</span>),
    !r.ready && <span key="nr" className={`${chip} ${TONE.warn}`}>Not ready</span>,
    jobs.length > 0 && !team.noSplit && p.received > 0 && <span key="rc" className={`${chip} ${TONE.ok}`}>{fmtINR(p.received)} received</span>,
    jobs.length > 0 && !team.noSplit && p.balance != null && (
      <span key="bal" className={`${chip} ${p.balance > 0 ? TONE.warn : TONE.ok}`}>
        {p.balance > 0 ? `${fmtINR(p.balance)} balance` : 'Fully paid'}
      </span>
    ),
    ...(r.office ? Object.entries(r.office).map(([k, done]) => (
      <span key={`o-${k}`} className={`${chip} ${done ? `${TONE.ok} line-through` : TONE.plain}`}>{OFFICE_LABEL[k]}</span>
    )) : []),
    r.last_step && <span key="ls" className={`${chip} ${TONE.bad}`}>Last done: {r.last_step}</span>,
    ...r.notes.map((n, i) => <span key={`n-${i}`} className={`${chip} ${TONE[n.tone] || TONE.plain}`}>{n.text}</span>),
  ].filter(Boolean)

  return (
    <li className={rowGrid(slots)}>
      <div className="min-w-0">
        <p className="flex items-baseline gap-2 min-w-0">
          <button
            onClick={onOpen}
            className={`text-[14px] font-semibold truncate hover:underline underline-offset-2 text-left ${r.ready ? 'text-gray-900 dark:text-gray-100' : 'text-gray-500 dark:text-gray-400'}`}
            title={`Open ${p.name} (Installations → Manage)`}
          >
            {p.name}
          </button>
          {p.type === 'Commercial' && <span className="self-center"><CommercialBadge type={p.type} /></span>}
          <span className="self-center"><PortalBadge customer={p} shape="tag" /></span>
          {similar && <span className="self-center"><SimilarBadge similar shape="tag" /></span>}
          <span className={`text-[12px] ${muted} truncate shrink-0 max-w-[50%]`}>
            {[p.kw ? `${p.kw} kW` : null, p.dealer].filter(Boolean).join(' · ')}
          </span>
        </p>
        <p className={`text-[12px] ${muted} flex flex-wrap items-center gap-x-2 gap-y-0.5`}>
          {p.phone && (
            <a href={`tel:${p.phone}`} className="inline-flex items-center gap-1 tabular-nums hover:text-[#1a3a2a] dark:hover:text-emerald-400">
              <Phone className="w-3 h-3" />{p.phone}
            </a>
          )}
          {p.consumer_no && <span className="tabular-nums">CN {p.consumer_no}</span>}
          {equipment && <span className="truncate">{equipment}</span>}
        </p>
        {(chips.length > 0 || showLeft || assignedChips.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
            {assignedChips.map((j) => (
              <span key={`a-${j.job}`} className={`${chip} ${TONE.acc} inline-flex items-center gap-1`}>
                <UserCheck className="w-3 h-3" />{j.label ? `${j.label}: ` : ''}{assignedTo(j.job)}
              </span>
            ))}
            {chips}
            {showLeft && (
              <span className={`text-[11px] ${muted}`}>
                <span className="font-semibold">Left:</span> {p.left.join(' · ')}
              </span>
            )}
            {p.not_ticked?.length > 0 && (
              <span className={`${chip} ${TONE.warn}`} title="Later steps are ticked, so this work is in place. Tick it in Installations → Manage.">
                Not ticked in Manage: {p.not_ticked.join(', ')}
              </span>
            )}
          </div>
        )}
      </div>

      <div className={daysCell(slots)}>
        {days == null ? (
          <span className={`text-xs ${muted}`}>Not on portal</span>
        ) : (
          <>
            <span className={`text-[17px] font-bold tabular-nums ${daysTone}`}>{days}</span>
            <span className={`text-[11px] ${muted}`}> {days === 1 ? 'day' : 'days'}</span>
            <span className={`block text-[10.5px] ${muted}`}>Portal {fmtDate(p.portal_date)}</span>
          </>
        )}
      </div>

      <div className={actionsCell(slots)}>
        {slots.groups.map((g) => {
          const j = jobs.find((x) => x.job === g.job)
          const who = j ? assignedTo(j.job) : ''
          const open = !!j && canAssign(j)
          const what = j?.label ? ` (${j.label})` : ''
          return (
            <Fragment key={g.job || 'main'}>
              {g.assign && (
                <Slot w={slots.assignW}>
                  {open && canWrite && (
                    <select
                      value={who}
                      disabled={!!busy}
                      onChange={(e) => onAssign(r, j.job, e.target.value)}
                      aria-label={`Assign ${p.name} to a worker${what}`}
                      title={j.label ? `${j.label}: ${who || 'not assigned'}` : undefined}
                      className={`h-8 w-full max-w-[10rem] md:max-w-none pl-2 pr-7 text-[12px] font-semibold rounded-lg border truncate ${who
                        ? 'border-emerald-200 dark:border-emerald-500/30 bg-emerald-50/60 dark:bg-emerald-500/10 text-[#1a3a2a] dark:text-emerald-200'
                        : 'border-dashed border-gray-300 dark:border-white/20 bg-white dark:bg-[#16201b] text-gray-600 dark:text-gray-300'}`}
                    >
                      <option value="">{who ? 'Unassign' : 'Assign…'}</option>
                      {[...new Set([...j.workers, ...(who ? [who] : [])])].map((w) => <option key={w} value={w}>{w}</option>)}
                    </select>
                  )}
                </Slot>
              )}
              {g.send && (
                <Slot w={SLOT_W.icon}>
                  {open && who && (
                    <button onClick={() => onSend(r, who)} className={`${iconBtn} text-[#128C7E] dark:text-[#25D366]`} title={SITE_LINK_JOBS.has(j.job) ? `Send ${who} their photo link for ${p.name} on WhatsApp` : `Send ${p.name}'s details to ${who} on WhatsApp`} aria-label={`Send ${p.name} to ${who} on WhatsApp`}>
                      <WhatsAppIcon className="w-4 h-4" />
                    </button>
                  )}
                </Slot>
              )}
            </Fragment>
          )
        })}
        {slots.hold && (
          <Slot w={SLOT_W.icon}>
            {canHold && (
              <button onClick={() => onHold(r)} className={iconBtn} title="Put on hold: takes them off this page (find them under On hold on the Installations page)" aria-label={`Put ${p.name} on hold`}>
                <PauseCircle className="w-4 h-4" />
              </button>
            )}
          </Slot>
        )}
        {slots.edit && <Slot w={SLOT_W.icon}><EditButton name={p.name} opening={openingEdit === r.id} onEdit={onEdit} /></Slot>}
        <Slot w={SLOT_W.icon}>
          <button onClick={onOpen} className={iconBtn} title="Open in Installations → Manage" aria-label={`Open ${p.name}`}>
            <ExternalLink className="w-4 h-4" />
          </button>
        </Slot>
      </div>
    </li>
  )
}
