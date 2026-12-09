import { useCallback, useEffect, useMemo, useState } from 'react'
import { ListChecks, Search, RefreshCw, Phone, Copy, X, AlertCircle, MessageCircle, PauseCircle, ChevronRight, ChevronDown, ArrowUpDown } from 'lucide-react'
import toast from 'react-hot-toast'
import { getToday, getTodayCustomer, assignWorker } from '../api/today'
import { updateInstallationStep, updateInstallationGroup, updateInstallationHold, updateInstallationSerials } from '../api/installations'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR } from '../utils/format'
import { openWhatsApp } from '../utils/share'
import { searchWords, searchPlan, matchesWords } from '../utils/search'
import InstallationModal from '../components/InstallationModal'
import InventoryOrdersTab from '../components/today/InventoryOrdersTab'
import {
  card, muted, select, chip, TONE, ACTION_LABEL, btnPrimary, btnPlain,
  dateLine, copyText,
} from '../components/today/shared'

// Today page: the server (GET /api/today) decides which list each customer is
// on, what blocks them and how long they've waited. Jobs with workers
// (data.workers: structure … panels) are split into Assigned (a worker is
// assigned for this job; on top, open), Payment received (most received first)
// and No payment (newest registered first); each row can be
// assigned to one of that task's workers, sent to them on WhatsApp, or put on
// hold. Both tables start folded; the admin opens the one they want.
// The search box filters the list on screen (and the counts on every list) in
// the browser, with the same rules as the Customers / Installations search.

const TEAMS = [
  { id: 'structure', name: 'Structure', who: 'Structure team', section: 'Site work',
    rule: 'Nothing started yet. Longest waiting first.', since: 'since registered' },
  { id: 'grouting', name: 'Cement grouting', who: 'Grouting', section: 'Site work',
    rule: 'Structure done, grouting not done. Can be done the same day as the structure.', since: 'since structure' },
  { id: 'painting', name: 'Colour / coating', who: 'Colour', section: 'Site work',
    rule: 'Structure done, colour not done. Can be done the same day as the structure.', since: 'since structure' },
  { id: 'wiring', name: 'Wiring', who: 'Wiring & fitting team', section: 'Site work',
    rule: 'Structure done, wiring not done. The inverter usually goes in on the same visit (see Inverter).',
    since: 'since structure' },
  { id: 'inverter', name: 'Inverter', who: 'Wiring & fitting team', section: 'Site work',
    rule: 'Structure done, inverter not installed. Longest waiting first.',
    since: 'since structure' },
  { id: 'panels', name: 'Panels', who: 'Wiring & fitting team', section: 'Site work',
    rule: 'Structure done. Ready once their share (cost − subsidy) is paid; the rest show what is missing, but can still be marked done. Wiring and inverter can come before or after.',
    since: 'since structure' },
  // Office papers: only Documents ready is assigned (workerAction); DCR and
  // RTS are the admin's. One flat list (no payment split, no Hold).
  { id: 'office', name: 'Office papers', who: 'Documents: assigned worker · DCR & RTS: admin', section: 'After installation',
    rule: 'Panels installed. Documents ready (assign a worker), DCR ready and RTS upload. Leaves this list once all three are done.',
    since: 'since last step', workerAction: 'document_upload', noSplit: true },
  { id: 'net_meter', name: 'Net meter', who: 'Wiring team or anyone free', section: 'After installation',
    rule: 'Documents ready, DCR ready and RTS uploaded; net meter not installed yet. Red after 14 days.', since: 'since office papers' },
  { id: 'subsidy', name: 'Subsidy follow-up', who: 'Ask the dealer or customer', section: 'After installation',
    rule: 'Net meter installed, subsidy not received yet. Red after 60 days.', since: 'since net meter' },
  { id: 'stuck', name: 'Stuck', who: 'Nobody has moved these', section: 'Needs attention', stuck: true,
    rule: 'Work started but no step ticked in {stuck} days, and the net meter is not in yet. Goal: structure to net meter in {target} days.',
    since: 'since last step' },
]
const OFFICE_LABEL = { document_upload: 'Documents', dcr_ready: 'DCR', rts_upload: 'RTS' }

// Does this action save the assigned worker as "Done by" (and wait for one)?
const usesWorker = (team, workers, action) => !!workers && (!team.workerAction || action === team.workerAction)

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

// One customer's details for a worker: name, phone, address, panels,
// inverter and dealer (no kW, map link or consumer no).
function customerLines(p, n) {
  const place = [p.city, p.district].filter(Boolean).join(', ')
  const address = [p.address, place, p.pin].filter(Boolean).join(', ')
  const out = [`*${n}. ${p.name}*`]
  if (p.phone) out.push(`Phone: ${p.phone}`)
  if (address) out.push(`Address: ${address}`)
  if (p.panels) out.push(`Panels: ${p.panels}`)
  if (p.inverter) out.push(`Inverter: ${p.inverter}`)
  if (p.dealer) out.push(`Dealer: ${p.dealer}`)
  return out
}

// Drop one customer's rows from every list (put on hold): no reload, so the
// other rows keep their place.
function withoutCustomer(prev, id) {
  const jobs = Object.fromEntries(Object.entries(prev.jobs).map(([job, rows]) => [job, rows.filter((r) => r.id !== id)]))
  const next = { ...prev, jobs, on_hold: (prev.on_hold || 0) + 1 }
  return next
}

// The message for one worker: their customers on this job's list.
function workerText(team, worker, ids, people, today) {
  const lines = [`*${team.name} · ${dateLine(today)}*`, `${worker}: ${ids.length} customer${ids.length === 1 ? '' : 's'}`]
  ids.forEach((id, i) => lines.push('', ...customerLines(people[id], i + 1)))
  return lines.join('\n')
}

// Payment received: most received first; No payment: newest registered first.
// Equal amounts → newest registered first. No date → last.
const newestFirst = (a, b) => (b.registered || '').localeCompare(a.registered || '')
// Assigned: rows with a worker for this job, grouped by worker (A–Z), each
// worker's in the same order as the two tables below. Assigning moves a row
// there at once; Mark done takes it off the board.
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

// "Sort by" on a list, by the days each row shows (r.wait) or money received.
// 'default' = the list's own order. Rows without a date go last; equal values
// keep the list's own order (Array.sort is stable).
const SORTS = [
  ['default', 'Default', null],
  ['oldest', 'Oldest → Latest', 'Most days waiting first'],
  ['latest', 'Latest → Oldest', 'Fewest days waiting first'],
  ['money', 'Money received', 'Most money received first'],
]
function sortRows(rows, people, how) {
  if (how === 'default') return rows
  const days = (r) => (r.wait == null ? null : r.wait)
  const byDays = (a, b, dir) => {
    const x = days(a), y = days(b)
    if (x == null || y == null) return (x == null) - (y == null)
    return dir * (x - y)
  }
  const cmp = {
    oldest: (a, b) => byDays(a, b, -1),
    latest: (a, b) => byDays(a, b, 1),
    money: (a, b) => (people[b.id]?.received || 0) - (people[a.id]?.received || 0) || byDays(a, b, -1),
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
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [team, setTeam] = useState(() => saved('today.team', 'structure'))
  const [district, setDistrict] = useState('')
  const [dealer, setDealer] = useState('')
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')         // `search`, once typing pauses
  const [busy, setBusy] = useState(null)          // `${id}:${action}` being saved
  const [showMessage, setShowMessage] = useState(false)
  const [manageCustomer, setManageCustomer] = useState(null)
  const [openTables, setOpenTables] = useState(() => new Set())   // `${job}|paid|unpaid` = shown (folded at first); `${job}|assigned` = folded (open at first)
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
    } catch {
      setFailed(true)
      toast.error("Couldn't load today's work")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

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
  const afterChange = useCallback(
    (id) => refreshCustomer(id),
    [refreshCustomer],
  )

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
  const shown = useCallback((id) => {
    const p = people[id]
    return p && (!district || p.district === district) && (!dealer || p.dealer === dealer)
      && matchesWords(words, todaySearchable(p))
  }, [people, district, dealer, words])
  const rowsFor = useCallback((job) => (data?.jobs?.[job] || []).filter((r) => shown(r.id)), [data, shown])

  const districts = useMemo(() => [...new Set(Object.values(people).map((p) => p.district).filter(Boolean))].sort(), [people])
  const dealers = useMemo(() => [...new Set(Object.values(people).map((p) => p.dealer).filter(Boolean))].sort(), [people])

  const current = TEAMS.find((t) => t.id === team) || TEAMS[0]
  // Money amounts reach the page only for payments:manage, so only they get that sort.
  const canMoney = can(PERM.PAYMENTS_MANAGE)
  const [savedSort, setSavedSort] = useState(() => saved('today.sort', 'default'))
  const sortBy = SORTS.some(([v]) => v === savedSort) && (canMoney || savedSort !== 'money') ? savedSort : 'default'
  function pickSort(v) { setSavedSort(v); save('today.sort', v) }
  const sortHint = SORTS.find(([v]) => v === sortBy)[2]
  const rows = sortRows(rowsFor(current.id), people, sortBy)
  const open = (id) => setManageCustomer({ id, CONSUMER_NAME: people[id]?.name })

  // Mark done saves exactly what Installations → Manage saves: today's date
  // (the server's default) and, on lists with workers, the assigned worker as
  // "Done by". The inverter also needs its serial number, saved first.
  async function markDone(row, action, { serial } = {}) {
    const p = people[row.id]
    const name = p?.name
    const worker = (usesWorker(current, data?.workers?.[current.id], action) && p?.assigned?.[current.id]) || null
    setBusy(`${row.id}:${action}`)
    let undo
    try {
      if (action === 'group:wiring') {
        await updateInstallationGroup(row.id, 'wiring', { done_keys: data.wiring_keys, performed_by: worker })
        undo = () => updateInstallationGroup(row.id, 'wiring', {
          done_keys: row.wiring_done || [], completed_date: row.wiring_date || null, performed_by: row.wiring_by || null,
        })
      } else {
        if (action === 'inverter' && serial != null && serial !== (p?.inverter_sr || '')) {
          await updateInstallationSerials(row.id, { INVERTER_SR_NO: serial })
        }
        await updateInstallationStep(row.id, action, { status: 'done', ...(worker ? { performed_by: worker } : {}) })
        undo = () => updateInstallationStep(row.id, action, { status: 'pending' })
      }
    } catch (err) {
      toast.error(err?.response?.data?.detail || "Couldn't save. Try again.")
      setBusy(null)
      return
    }
    setBusy(null)
    await afterChange(row.id, [action])
    toast((tt) => (
      <span className="flex items-center gap-3 text-sm">
        <span>{ACTION_LABEL[action]} for {name}.</span>
        <button
          className="font-semibold underline"
          onClick={async () => {
            toast.dismiss(tt.id)
            try { await undo(); toast.success('Undone'); afterChange(row.id, [action]) } catch { toast.error("Couldn't undo. Fix it on the Installations page.") }
          }}
        >
          Undo
        </button>
      </span>
    ), { duration: 6000 })
  }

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
  const workers = data?.workers?.[current.id] || null   // null = no workers for this job
  const split = workers && !current.noSplit ? splitByPayment(rows, people, current.id, sortBy !== 'default') : null
  // Assigned customers per worker on this list, in the order shown.
  const byWorker = new Map()
  if (workers) {
    for (const r of split ? [...split.assigned, ...split.paid, ...split.unpaid] : rows) {
      const w = people[r.id]?.assigned?.[current.id]
      if (!w) continue
      if (!byWorker.has(w)) byWorker.set(w, [])
      byWorker.get(w).push(r.id)
    }
  }

  async function assign(row, worker) {
    const job = current.id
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

  function sendToWorker(worker, ids) {
    const phone = data?.worker_phones?.[worker]
    openWhatsApp(phone, workerText(current, worker, ids, people, data.today))
    if (!phone) toast(`No mobile saved for ${worker}. Pick the chat in WhatsApp, or add it in Dropdown Lists → Workers.`, { duration: 6000 })
  }

  // Put on hold: the customer leaves every list at once and the save runs
  // behind it. Nothing reloads, so the rest of the list stays where it was.
  // If the save fails they come back (their fresh rows from the server).
  async function hold(row) {
    const id = row.id
    const name = people[id]?.name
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

  const rowProps = {
    since: current.since, team: current, target: data?.target_days, canWrite, busy, workers,
    canHold: can(PERM.CUSTOMERS_HOLD), onDone: markDone, onAssign: assign, onHold: hold,
    onSend: (r) => sendToWorker(people[r.id].assigned[current.id], [r.id]),
  }
  // Hold only for customers with no payment (on any table).
  const renderRows = (list) => (
    <ul className="divide-y divide-gray-100 dark:divide-white/5">
      {list.map((r) => (
        <Row key={r.id} r={r} p={people[r.id]} {...rowProps} canHold={rowProps.canHold && !!split && !people[r.id]?.paid} since={r.since_what || current.since} onOpen={() => open(r.id)} />
      ))}
    </ul>
  )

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
              {data ? `${dateLine(data.today)} · what each team can do, and who does it` : 'Loading…'}
            </p>
          </div>
          {tab === 'today' && <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full sm:w-72">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 dark:text-gray-500 pointer-events-none" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Escape') { setSearch(''); setQuery('') } }}
                placeholder={`Search in ${current.name}: name, phone, consumer no…`}
                aria-label={`Search in ${current.name}`}
                className={`${select} w-full pl-9 pr-8 ${searching ? 'ring-2 ring-[#1a3a2a]/25 dark:ring-emerald-500/30' : ''}`}
              />
              {search && (
                <button
                  onClick={() => { setSearch(''); setQuery('') }}
                  className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
                  aria-label="Clear search" title="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <>
                <select className={select} value={district} onChange={(e) => setDistrict(e.target.value)} aria-label="District">
                  <option value="">All districts</option>
                  {districts.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
                <select className={select} value={dealer} onChange={(e) => setDealer(e.target.value)} aria-label="Dealer">
                  <option value="">All dealers</option>
                  {dealers.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
            </>
            <button onClick={load} className={`${select} inline-flex items-center gap-1.5`} title="Fetch the latest">
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
            </button>
          </div>}
        </div>

        {canInventory && (
          <div className="flex gap-1 overflow-x-auto border-b border-gray-200 dark:border-white/10" role="tablist">
            {[['today', 'Today'], ['inventory', 'Inventory & Orders']].map(([id, label]) => (
              <button
                key={id}
                role="tab"
                aria-selected={tab === id}
                onClick={() => pickView(id)}
                className={`px-4 py-2.5 -mb-px border-b-2 text-sm font-semibold whitespace-nowrap ${
                  tab === id
                    ? 'border-[#1a3a2a] dark:border-emerald-400 text-[#1a3a2a] dark:text-emerald-400'
                    : `border-transparent ${muted} hover:text-gray-800 dark:hover:text-gray-200`
                }`}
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
                            {!t.stuck && n.notReady > 0 && <span className="text-amber-600 dark:text-amber-400"> · {n.notReady} not ready</span>}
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
                  {!current.stuck && !workers && (
                    <button onClick={() => setShowMessage((v) => !v)} className={`${btnPlain} inline-flex items-center gap-1.5`}>
                      {showMessage ? <X className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                      {showMessage ? 'Close' : 'List for WhatsApp'}
                    </button>
                  )}
                </div>

                {workers && byWorker.size > 0 && (
                  <div className="mx-4 sm:mx-5 mt-4 p-3 rounded-xl bg-gray-50 dark:bg-white/5 space-y-2">
                    <p className={`text-xs font-semibold ${muted}`}>Send each worker their customers on WhatsApp</p>
                    <div className="flex flex-wrap gap-2">
                      {[...byWorker.entries()].map(([w, ids]) => (
                        <button key={w} onClick={() => sendToWorker(w, ids)} className={`${btnPlain} inline-flex items-center gap-1.5`}>
                          <MessageCircle className="w-3.5 h-3.5" /> {w} · {ids.length}
                          {!data.worker_phones?.[w] && <span className="text-amber-600 dark:text-amber-400" title="No mobile saved">!</span>}
                        </button>
                      ))}
                    </div>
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

                {/* Sort by: applies inside every table of this list; remembered on this device */}
                <div role="radiogroup" aria-label="Sort customers" className="mx-4 sm:mx-5 mt-4 flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-gray-700 dark:text-gray-200 mr-1">
                    <ArrowUpDown className="w-3.5 h-3.5" /> Sort by
                  </span>
                  {SORTS.filter(([v]) => canMoney || v !== 'money').map(([v, label, hint]) => {
                    const active = sortBy === v
                    return (
                      <button
                        key={v}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        title={hint || "The list's own order"}
                        onClick={() => pickSort(v)}
                        className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-colors ${
                          active
                            ? 'bg-[#1a3a2a] text-white border-[#1a3a2a] dark:bg-emerald-600 dark:border-emerald-600'
                            : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50 dark:bg-white/5 dark:text-gray-200 dark:border-white/10 dark:hover:bg-white/10'
                        }`}
                      >
                        {label}
                      </button>
                    )
                  })}
                </div>

                <div className="px-4 sm:px-5 pb-4">
                  {rows.length === 0 ? (
                    searching ? (
                      <div className={`py-8 text-center text-sm ${muted} space-y-2`}>
                        <p>No match in {current.name}.</p>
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
                      <p className={`py-8 text-center text-sm ${muted}`}>Nothing here right now.</p>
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
                        <div key={kind} className="pt-3">
                          <button
                            onClick={searching ? undefined : () => toggleTable(key)}
                            aria-expanded={shownNow}
                            className="w-full flex items-center gap-1.5 py-2 px-2 -mx-2 rounded-lg text-left hover:bg-gray-50 dark:hover:bg-white/5"
                          >
                            {shownNow ? <ChevronDown className="w-4 h-4 shrink-0 text-[#1a3a2a] dark:text-emerald-400" /> : <ChevronRight className="w-4 h-4 shrink-0 text-[#1a3a2a] dark:text-emerald-400" />}
                            <span className="text-sm font-bold text-[#1a3a2a] dark:text-emerald-400">{title}</span>
                            <span className={`text-xs ${muted}`}>· {list.length} · {sub}</span>
                          </button>
                          {shownNow && (list.length ? renderRows(list) : <p className={`py-4 text-sm ${muted}`}>None.</p>)}
                        </div>
                      )
                    })
                  ) : renderRows(rows)}
                </div>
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
          onChanged={() => { load(); setInventoryReload((n) => n + 1) }}
        />
      )}
    </div>
  )
}

function Row({ r, p, since, team, target, canWrite, busy, workers, canHold, onDone, onAssign, onHold, onSend, onOpen }) {
  const assigned = p.assigned?.[team.id] || ''
  const [serial, setSerial] = useState(null)   // inverter serial being entered (null = closed)
  // On lists with workers, Done stays off until someone is assigned (on Office
  // papers only Documents ready needs one; DCR and RTS are the admin's).
  const needsWorker = (a) => usesWorker(team, workers, a) && !assigned
  // Office papers: assigning only matters while Documents ready is pending.
  const canAssign = !!workers && (!team.workerAction || r.actions.includes(team.workerAction) || !!assigned)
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
          {p.consumer_no && <span className="tabular-nums">Consumer no {p.consumer_no}</span>}
        </p>
        {p.left?.length > 0 && team.id !== 'structure' && (
          <p className={`text-xs ${muted} mt-0.5`}>
            <span className="font-medium">Left:</span> {p.left.join(' · ')}
          </p>
        )}
        <div className="flex flex-wrap gap-1.5 mt-1.5">
          {!r.ready && <span className={`${chip} ${TONE.warn}`}>Not ready</span>}
          {workers && !team.noSplit && p.received > 0 && <span className={`${chip} ${TONE.ok}`}>{fmtINR(p.received)} received</span>}
          {workers && !team.noSplit && p.balance != null && (
            <span className={`${chip} ${p.balance > 0 ? TONE.warn : TONE.ok}`}>
              {p.balance > 0 ? `${fmtINR(p.balance)} balance` : 'Fully paid'}
            </span>
          )}
          {assigned && <span className={`${chip} ${TONE.acc}`}>Assigned: {assigned}</span>}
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
            disabled={!!busy || needsWorker(a)}
            onClick={() => (a === 'inverter' ? setSerial(p.inverter_sr || '') : onDone(r, a))}
            className={btnPrimary}
            title={needsWorker(a) ? 'Assign a worker first' : undefined}
          >
            {busy === `${r.id}:${a}` ? 'Saving…' : ACTION_LABEL[a]}
          </button>
        ))}
        {canAssign && canWrite && (
          <select
            value={assigned}
            disabled={!!busy}
            onChange={(e) => onAssign(r, e.target.value)}
            aria-label={`Assign ${p.name} to a worker`}
            className="px-2 py-1.5 text-xs font-semibold rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200 max-w-[11rem]"
          >
            <option value="">{assigned ? 'Unassign' : 'Assign…'}</option>
            {[...new Set([...workers, ...(assigned ? [assigned] : [])])].map((w) => <option key={w} value={w}>{w}</option>)}
          </select>
        )}
        {canAssign && assigned && (
          <button onClick={() => onSend(r)} className={`${btnPlain} inline-flex items-center gap-1`} title={`Send ${p.name}'s details to ${assigned} on WhatsApp`}>
            <MessageCircle className="w-3.5 h-3.5" /> Send
          </button>
        )}
        {workers && canHold && (
          <button onClick={() => onHold(r)} className={`${btnPlain} inline-flex items-center gap-1`} title="Take off this page; find them under On hold on the Installations page">
            <PauseCircle className="w-3.5 h-3.5" /> Hold
          </button>
        )}
        <button onClick={onOpen} className={btnPlain}>Open</button>
      </div>
      {serial != null && (
        <div className="col-span-full flex flex-wrap items-center gap-2 rounded-lg bg-gray-50 dark:bg-white/5 p-2">
          <input
            autoFocus
            value={serial}
            onChange={(e) => setSerial(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && serial.trim()) { onDone(r, 'inverter', { serial: serial.trim() }); setSerial(null) } }}
            placeholder="Inverter serial number (e.g. A1, A2)"
            aria-label={`Inverter serial number for ${p.name}`}
            className="flex-1 min-w-[12rem] px-2.5 py-1.5 text-xs rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200"
          />
          <button
            disabled={!serial.trim() || !!busy}
            onClick={() => { onDone(r, 'inverter', { serial: serial.trim() }); setSerial(null) }}
            className={btnPrimary}
          >
            Save &amp; mark installed
          </button>
          <button onClick={() => setSerial(null)} className={btnPlain}>Cancel</button>
        </div>
      )}
    </li>
  )
}
