import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  Wrench, Search, RefreshCw, Settings2, Printer, X, SlidersHorizontal, CalendarDays,
  ChevronLeft, ChevronRight, Landmark, UserPen, Loader2, ClipboardCheck, ClipboardX, Cpu, Sun,
} from 'lucide-react'
import { getInstallationOverview } from '../api/installations'
import { getCustomer } from '../api/customers'
import { useCatalog } from '../context/CatalogContext'
import { useAuth } from '../context/AuthContext'
import { PERM, canWorkAnywhere } from '../utils/access'
import { fmtINR as fmtINRBlank, fmtKw, fmtDate } from '../utils/format'
import InstallationModal from '../components/InstallationModal'
import PortalBadge from '../components/PortalBadge'
import PortalDays from '../components/PortalDays'
import { PORTAL_FILTER_LABEL } from '../utils/portal'
import CustomerModal from '../components/CustomerModal'
import { printInstallations, openPrintWindow } from '../utils/printInstallations'
import { printPendingByDealer } from '../utils/printPendingByDealer'
import { printFortyFiveDayPlan } from '../utils/printFortyFiveDayPlan'
import toast from 'react-hot-toast'

// Rows per page — same choices as the Customers page (20 by default).
const PAGE_SIZES = [10, 20, 50]
const LIMIT_STORAGE_KEY = 'installations.limit'

const STATUS_LABEL = {
  completed: 'Completed',
  in_progress: 'In Progress',
  not_started: 'Not Started',
}

// The status strip above the list: the counts split the filtered list by
// status (the summary follows every filter except status); clicking one sets
// the status filter. '' = every status.
const STATUS_TABS = [
  { key: '', label: 'All', count: 'total_customers', dot: 'bg-gray-400' },
  { key: 'not_started', label: 'Not started', count: 'not_started', dot: 'bg-gray-300 dark:bg-gray-500' },
  { key: 'in_progress', label: 'In progress', count: 'in_progress', dot: 'bg-amber-400' },
  { key: 'completed', label: 'Completed', count: 'completed', dot: 'bg-emerald-500' },
]

// Which customers, as tabs (same as the Customers page). New and Old leave
// on-hold customers out; On hold is admin-only. A search looks at everyone.
const CATEGORY_TABS = [
  { key: 'new', label: 'New' },
  { key: 'old', label: 'Old' },
  { key: 'on_hold', label: 'On hold', hold: true },
  { key: '', label: 'All' },
]

// ₹ with Indian thousands grouping (e.g. ₹50,000); blank shows ₹0.
const fmtINR = (n) => fmtINRBlank(n || 0)

// Payment filter options — values match the server's stored `payment_status`.
const PAYMENT_LABEL = {
  paid: 'Fully paid',
  due: 'Balance due',
  no_cost: 'Cost not set',
}

// Sort options — values match the server's `sort` param.
const SORT_LABEL = {
  portal_date_desc: 'Portal date (latest)',
  portal_date_asc: 'Portal date (oldest)',
  progress: 'Progress',
  money_ahead: 'Money ahead of work',
  registered_desc: 'Registered date (latest)',
  registered_asc: 'Registered date (earliest)',
}
// Registered date = portal date, else application date, else the day added
// (the same order Customers, Today and Sales use).
const SORT_HINT = {
  portal_date_desc: 'Latest subsidy portal application date first; customers without one last',
  portal_date_asc: 'Oldest subsidy portal application date first (most days since it); customers without one last',
  progress: 'Most steps done first; equal progress shows the latest registered date first',
  money_ahead: 'Paid % minus work-done % — customers who have paid but whose work is behind come first; ties show the latest registered date first',
  registered_desc: 'Latest registered first (portal date, else application date, else the day added)',
  registered_asc: 'Earliest registered first (portal date, else application date, else the day added)',
}

// The chosen sort and rows per page are remembered per browser (storage can
// be unavailable, e.g. in a private window — fall back to the default).
// v3: everyone starts on the portal date (latest first) once.
const DEFAULT_SORT = 'portal_date_desc'
const SORT_STORAGE_KEY = 'installations.sort.v3'
function loadSort() {
  try {
    const v = localStorage.getItem(SORT_STORAGE_KEY)
    return v && SORT_LABEL[v] ? v : DEFAULT_SORT
  } catch {
    return DEFAULT_SORT
  }
}
function loadLimit() {
  try {
    const v = Number(localStorage.getItem(LIMIT_STORAGE_KEY))
    return PAGE_SIZES.includes(v) ? v : 20
  } catch {
    return 20
  }
}
function remember(key, v) {
  try { localStorage.setItem(key, String(v)) } catch { /* ignore */ }
}

// Page numbers to show: first, last, and the two around the current page.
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

const control = 'h-9 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-lg text-[13px] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'
// A filter in use gets a tinted border so it's easy to spot in the menu.
const filterControl = (active) => `${control} w-full pl-2.5 pr-7 ${active ? '!border-amber-400 bg-amber-50/60 dark:!border-amber-400/60 dark:bg-amber-500/10' : ''}`

// Panel watt and count are stored as bare numbers ("540", "10").
function panelText(c) {
  const watt = c.PANEL_WATT != null && c.PANEL_WATT !== '' && /^\d+(\.\d+)?$/.test(String(c.PANEL_WATT).trim())
    ? `${String(c.PANEL_WATT).trim()} W` : (c.PANEL_WATT || '')
  const size = c.NO_OF_PANEL && watt ? `${c.NO_OF_PANEL} × ${watt}` : (watt || (c.NO_OF_PANEL ? `${c.NO_OF_PANEL} panels` : ''))
  return [c.PANEL_COMPANY, size].filter(Boolean).join(' ')
}
function inverterText(c) {
  return [c.INVERTER_MAKE, fmtKw(c.INVERTER_CAPACITY)].filter(Boolean).join(' ')
}
// "Growatt 5 kW · Waaree 10 × 540 W" — the equipment, as a tooltip.
function equipmentText(c) {
  return [inverterText(c), panelText(c)].filter(Boolean).join(' · ')
}

// The equipment on its own line under the phone: "Inverter UTL 3 kW · Panels
// Waaree 6 × 550 W". A side not filled in yet says so in grey.
function EquipmentLine({ customer: c }) {
  const inverter = inverterText(c)
  const panels = panelText(c)
  const part = (Icon, label, text) => (
    <span className="inline-flex items-center gap-1 min-w-0">
      <Icon className="w-3 h-3 flex-shrink-0 text-gray-400 dark:text-gray-500" />
      <span className="text-gray-500 dark:text-gray-400">{label}</span>
      {text
        ? <span className="font-medium text-gray-700 dark:text-gray-200">{text}</span>
        : <span className="italic text-gray-400 dark:text-gray-500">not set</span>}
    </span>
  )
  return (
    <p className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px]">
      {part(Cpu, 'Inverter', inverter)}
      <span aria-hidden="true" className="text-gray-300 dark:text-gray-600">|</span>
      {part(Sun, 'Panels', panels)}
    </p>
  )
}

// The customer's type, as the category filter splits them: On hold wins over
// New / Old (a held customer keeps its category underneath).
const TYPE_TAG = {
  on_hold: ['On hold', 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-500/10 dark:text-sky-300 dark:border-sky-500/20'],
  old: ['Old', 'bg-gray-100 text-gray-700 border-gray-200 dark:bg-white/10 dark:text-gray-300 dark:border-white/15'],
  new: ['New', 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/20'],
}
function TypeTag({ customer: c }) {
  const type = c.on_hold ? 'on_hold' : c.customer_category === 'old' ? 'old' : 'new'
  const [label, cls] = TYPE_TAG[type]
  const tip = c.on_hold
    ? `On hold${c.hold?.by_name ? ` (by ${c.hold.by_name})` : ''}${c.hold?.reason ? `: ${c.hold.reason}` : ''}`
    : `${label} customer`
  return (
    <span title={tip} className={`inline-block flex-shrink-0 text-[10.5px] font-semibold px-1.5 py-px rounded border ${cls}`}>{label}</span>
  )
}

// The "Only" filter (server: FLAG_QUERIES in routers/installations.py).
const FLAG_LABEL = {
  bank_loan: 'Bank loan',
  name_change: 'Name change',
  inspection_pending: 'Inspection pending',
  inspection_done: 'Inspection done',
}

// Badges beside the name: the customer has a bank
// loan (the bank in the tooltip), and the consumer's name has changed.
const FLAG_BADGE = 'inline-flex items-center gap-1 flex-shrink-0 text-[10.5px] font-semibold px-1.5 py-px rounded border'
function FlagBadges({ customer: c }) {
  return (
    <>
      {c.BANK_LOAN && (
        <span
          title={`Bank loan: ${c.BANK_LOAN}`}
          className={`${FLAG_BADGE} bg-indigo-50 text-indigo-700 border-indigo-200 dark:bg-indigo-500/10 dark:text-indigo-300 dark:border-indigo-500/30`}
        >
          <Landmark className="w-3 h-3" />
          Bank loan
        </span>
      )}
      {c.NAME_CHANGE && (
        <span
          title="The consumer's name has changed"
          className={`${FLAG_BADGE} bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200 dark:bg-fuchsia-500/10 dark:text-fuchsia-300 dark:border-fuchsia-500/30`}
        >
          <UserPen className="w-3 h-3" />
          Name change
        </span>
      )}
      <InspectionBadge customer={c} />
    </>
  )
}

// Inspection done / pending (INSPECTION_DONE, a tick box on the customer form;
// the server sends a yes / no for everyone).
function InspectionBadge({ customer: c }) {
  if (c.INSPECTION_DONE == null) return null
  const done = c.INSPECTION_DONE === true
  const Icon = done ? ClipboardCheck : ClipboardX
  return (
    <span
      title={done ? 'Inspection done' : 'Inspection not done yet (tick it in the customer form)'}
      className={`${FLAG_BADGE} ${done
        ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/30'
        : 'bg-orange-50 text-orange-700 border-orange-200 dark:bg-orange-500/10 dark:text-orange-300 dark:border-orange-500/30'}`}
    >
      <Icon className="w-3 h-3" />
      {done ? 'Inspection done' : 'Inspection pending'}
    </span>
  )
}

// The 15 steps as small boxes under the customer's name and phone — green =
// done, red = pending — in checklist order (the step list from the server;
// a row's steps carry only key / status / date / who). Hover for the step's
// name, date and who did it.
function StepChips({ customer: c, stepDefs }) {
  const byKey = new Map((c.steps || []).map((s) => [s.key, s]))
  const known = new Set(stepDefs.map((s) => s.key))
  const steps = [
    ...stepDefs.filter((d) => byKey.has(d.key)).map((d) => ({ ...d, ...byKey.get(d.key) })),
    ...(c.steps || []).filter((s) => !known.has(s.key)),
  ]
  if (!steps.length) return null
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-[3px]">
      {steps.map((s) => {
        const done = s.status === 'done'
        const label = s.label || s.key
        const who = [s.completed_date && fmtDate(s.completed_date), s.performed_by].filter(Boolean).join(' · ')
        return (
          <span
            key={s.key}
            title={done ? `${label} — Done${who ? ` (${who})` : ''}` : `${label} — Pending`}
            className={`inline-flex items-center justify-center min-w-[22px] h-[18px] px-0.5 rounded text-[9.5px] font-bold leading-none cursor-default select-none ${
              done
                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                : 'bg-red-50 text-red-500 ring-1 ring-inset ring-red-200 dark:bg-red-500/10 dark:text-red-400 dark:ring-red-500/25'
            }`}
          >
            {s.short || label.slice(0, 2)}
          </span>
        )
      })}
    </div>
  )
}

// Received of total with a thin bar; "₹80,000 due" / "Fully paid" under it.
// With `showGap` (the "money ahead of work" sort) it also shows the numbers
// that sort is based on, e.g. "50% paid · 0% done · +50".
function PaymentCell({ customer: c, showGap }) {
  const received = c.received_payment || 0
  const total = c.total_payment || 0
  const paidPct = Math.round(c.paid_percent || 0)
  const workPct = c.total ? Math.round((c.done_count / c.total) * 100) : 0
  const gap = paidPct - workPct
  return (
    <div className="min-w-0 text-[12px] leading-tight">
      <p className="tabular-nums truncate">
        <span className="font-semibold text-gray-800 dark:text-gray-100">{fmtINR(received)}</span>
        <span className="text-gray-400 dark:text-gray-500"> / {total > 0 ? fmtINR(total) : 'no cost'}</span>
      </p>
      {total > 0 && (
        <div className="mt-1 h-1 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden">
          <div
            className={`h-full rounded-full ${c.remaining_payment > 0 ? 'bg-amber-400' : 'bg-emerald-500'}`}
            style={{ width: `${Math.min(100, Math.max(0, total ? (received / total) * 100 : 0))}%` }}
          />
        </div>
      )}
      <p className="mt-1 flex items-center gap-1.5 text-[11px] tabular-nums">
        {total > 0 ? (
          c.remaining_payment > 0
            ? <span className="font-medium text-amber-700 dark:text-amber-400">{fmtINR(c.remaining_payment)} due</span>
            : <span className="font-medium text-emerald-700 dark:text-emerald-400">Fully paid</span>
        ) : (
          <span className="italic text-gray-400 dark:text-gray-500">Total not set</span>
        )}
        {showGap && (
          <span
            title={`Paid % minus work-done %: ${paidPct}% paid · ${workPct}% done`}
            className={`px-1 rounded text-[10.5px] font-semibold ${gap > 0
              ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300'
              : 'bg-gray-100 text-gray-500 dark:bg-white/5 dark:text-gray-400'}`}
          >
            {gap > 0 ? '+' : ''}{gap}
          </span>
        )}
      </p>
    </div>
  )
}

// The list's columns (narrow fixed widths for "7/15 done" and the button, so
// every row lines up with the titles). Static strings so Tailwind sees them. Dealer & site gets
// its own column from xl; below that it rides on the customer's second line.
// On phones each row is a small card (no grid).
const GRID_PAY = 'lg:grid lg:grid-cols-[minmax(0,1.4fr)_150px_minmax(140px,0.7fr)_92px] xl:grid-cols-[minmax(0,1.6fr)_minmax(0,0.9fr)_150px_minmax(150px,0.75fr)_92px]'
const GRID_NOPAY = 'lg:grid lg:grid-cols-[minmax(0,1.4fr)_150px_92px] xl:grid-cols-[minmax(0,1.6fr)_minmax(0,0.9fr)_150px_92px]'
// Admins' last column also holds Edit (written out: Tailwind only builds classes it sees).
const GRID_PAY_EDIT = 'lg:grid lg:grid-cols-[minmax(0,1.4fr)_150px_minmax(140px,0.7fr)_132px] xl:grid-cols-[minmax(0,1.6fr)_minmax(0,0.9fr)_150px_minmax(150px,0.75fr)_132px]'
const GRID_NOPAY_EDIT = 'lg:grid lg:grid-cols-[minmax(0,1.4fr)_150px_132px] xl:grid-cols-[minmax(0,1.6fr)_minmax(0,0.9fr)_150px_132px]'

export default function InstallationsPage() {
  const [rows, setRows] = useState([])
  // Rows matching every filter (all pages) — drives the pager.
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [limit, setLimit] = useState(loadLimit)
  const [printing, setPrinting] = useState(false)
  const [printingPending, setPrintingPending] = useState(false)
  // Which plan print is loading: '' | 'found' (45-day plan) | 'dealer' (45-day plan by
  // dealer) | 'missing' (Portal missing plan) | 'flat' (45-day list: one table, most days first).
  const [printingPlan, setPrintingPlan] = useState('')
  const [summary, setSummary] = useState(null)
  const [stepDefs, setStepDefs] = useState([])
  const [search, setSearch] = useState('')
  // Debounced copy of `search` so a full-scan overview isn't re-run on every
  // keystroke — only once typing settles. Other filters are dropdowns (one
  // change at a time), so they fetch immediately.
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const searching = debouncedSearch.trim() !== ''
  const [statusFilter, setStatusFilter] = useState('')
  const [pendingStep, setPendingStep] = useState('')
  const [paymentFilter, setPaymentFilter] = useState('')
  const [dealerFilter, setDealerFilter] = useState('')
  // '' = all, 'new' (work still to do: the default), 'old' (work done, or
  // installed before the app), 'on_hold' (admin only; left out of New and Old).
  // A search ignores it and looks at everyone.
  const [categoryFilter, setCategoryFilter] = useState('new')
  // Portal application date range (YYYY-MM-DD), '' = open.
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  // '' = no filter, 'any' = some customer detail blank, else one field's key.
  const [missingFilter, setMissingFilter] = useState('')
  // '' = everyone, else only customers with that flag (FLAG_LABEL).
  const [flagFilter, setFlagFilter] = useState('')
  // '' = everyone, 'found' / 'missing' = on / not on the portal list (PortalBadge).
  const [portalFilter, setPortalFilter] = useState('')
  // [{key, label}] — the fields every customer should have (from the server).
  const [expectedFields, setExpectedFields] = useState([])
  // The customer whose details are open for filling in (full record).
  const [savedSort, setSortBy] = useState(loadSort)
  // The Filters menu (dealer, pending step, payment, missing, portal dates).
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filtersRef = useRef(null)
  const { values: catalogValues, items: catalogItems } = useCatalog()
  const { can, user } = useAuth()
  // Admin: Edit (the customer form) next to Manage on every row.
  const workAnywhere = canWorkAnywhere(user)
  const [editCustomer, setEditCustomer] = useState(null)
  const [openingEdit, setOpeningEdit] = useState(null)   // the row whose record is loading
  // Payments (amounts, the ₹ chip, payment filter, money sort) are admin-only.
  const canPayments = can(PERM.PAYMENTS_MANAGE)
  // The Payment card in Manage: installation staff too (add / edit, no removing).
  const canRecordPayments = can(PERM.PAYMENTS_RECORD)
  // A remembered money sort from an admin session falls back for everyone else.
  const sortBy = !canPayments && savedSort === 'money_ahead' ? DEFAULT_SORT : savedSort
  // Printing the report is admin-only too.
  const canPrint = can(PERM.INSTALLATIONS_PRINT)
  // On hold: only admins move customers there (in Manage) and see that list.
  const canHold = can(PERM.CUSTOMERS_HOLD)
  const categoryTabs = CATEGORY_TABS.filter((t) => !t.hold || canHold)
  // True from the start so the first paint shows the spinner, not the empty state.
  const [loading, setLoading] = useState(true)
  const [manageCustomer, setManageCustomer] = useState(null)

  useEffect(() => {
    if (search === debouncedSearch) return
    // A new search shows its first page.
    const t = setTimeout(() => {
      setDebouncedSearch(search)
      setPage(1)
    }, 350)
    return () => clearTimeout(t)
  }, [search, debouncedSearch])

  // The Filters menu closes on a click outside it or on Escape.
  useEffect(() => {
    if (!filtersOpen) return
    const onDown = (e) => { if (!filtersRef.current?.contains(e.target)) setFiltersOpen(false) }
    const onKey = (e) => { if (e.key === 'Escape') setFiltersOpen(false) }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [filtersOpen])

  // The filters as API params — shared by the page fetch and Print.
  const filterParams = useCallback(() => ({
    search: debouncedSearch,
    status: statusFilter,
    pending_step: pendingStep,
    payment: canPayments ? paymentFilter : '',
    dealer: dealerFilter,
    category: searching || (!canHold && categoryFilter === 'on_hold') ? '' : categoryFilter,
    date_from: dateFrom,
    date_to: dateTo,
    missing: missingFilter,
    flag: flagFilter,
    portal: portalFilter,
    sort: sortBy,
  }), [debouncedSearch, statusFilter, pendingStep, paymentFilter, dealerFilter, categoryFilter,
    searching, dateFrom, dateTo, missingFilter, flagFilter, portalFilter, sortBy, canPayments, canHold])

  // Only the newest request may update the list (an older, slower response
  // must not overwrite it).
  const requestIdRef = useRef(0)

  // The summary counts follow every filter except status (the strip splits the
  // filtered list by status), so they're asked for again only when one of those
  // filters changes (or a change was saved); paging, sorting and the status
  // filter reuse the counts already shown. The step list and the missing-field
  // options never change: asked for once.
  const summaryKeyRef = useRef(null)
  const metaLoadedRef = useRef(false)

  // fresh: a change was saved, so the counts must be re-read too.
  const fetchData = useCallback(async ({ fresh = false } = {}) => {
    const id = ++requestIdRef.current
    setLoading(true)
    const params = filterParams()
    const { status: _status, sort: _sort, ...summaryParams } = params
    const summaryKey = JSON.stringify(summaryParams)
    const wantSummary = fresh || summaryKeyRef.current !== summaryKey
    try {
      const res = await getInstallationOverview({
        ...params, page, limit, summary: wantSummary, meta: !metaLoadedRef.current,
      })
      if (id !== requestIdRef.current) return
      const { data, total: count, summary: sum, steps, expected_fields: fields } = res.data
      // The current page can empty out (e.g. after Manage moves a customer to
      // another status under an active filter) — step back to the last page.
      const lastPage = Math.max(1, Math.ceil(count / limit))
      if (page > lastPage) {
        setPage(lastPage)
        return
      }
      setRows(data || [])
      setTotal(count || 0)
      if (sum) {
        setSummary(sum)
        summaryKeyRef.current = summaryKey
      }
      if (steps) {
        setStepDefs(steps)
        setExpectedFields(fields || [])
        metaLoadedRef.current = true
      }
    } catch {
      if (id === requestIdRef.current) toast.error('Failed to load installation progress')
    } finally {
      if (id === requestIdRef.current) setLoading(false)
    }
  }, [filterParams, page, limit])

  useEffect(() => {
    fetchData()
  }, [fetchData])

  const totalPages = Math.max(1, Math.ceil(total / limit))
  const first = total === 0 ? 0 : (page - 1) * limit + 1
  const lastShown = Math.min(total, page * limit)

  const fieldLabel = useCallback(
    (key) => expectedFields.find((f) => f.key === key)?.label || key,
    [expectedFields],
  )

  const stepLabel = useCallback(
    (key) => (key ? stepDefs.find((s) => s.key === key)?.label || key : ''),
    [stepDefs],
  )

  // The first step still pending, in checklist order: what's next for them.
  const nextStep = useCallback((c) => {
    const pending = new Set(c.steps.filter((s) => s.status !== 'done').map((s) => s.key))
    const step = stepDefs.find((s) => pending.has(s.key))
    return step?.label || ''
  }, [stepDefs])

  // Every filter in use, for the chips row and the printout. `clear` removes
  // that one filter. `menu` = set from the Filters menu (counted on its button).
  const activeFilters = useMemo(() => {
    const list = [
      { label: 'Search', value: debouncedSearch.trim(), clear: () => { setSearch(''); setDebouncedSearch('') } },
      { label: 'Customers', value: searching ? '' : { new: 'New', old: 'Old', on_hold: 'On hold' }[categoryFilter] || '',
        clear: () => setCategoryFilter(''), tab: true },
      { label: 'Status', value: STATUS_LABEL[statusFilter] || '', clear: () => setStatusFilter(''), tab: true },
      { label: 'Dealer', value: dealerFilter, clear: () => setDealerFilter(''), menu: true },
      { label: 'Pending', value: stepLabel(pendingStep), clear: () => setPendingStep(''), menu: true },
      { label: 'Payment', value: canPayments ? PAYMENT_LABEL[paymentFilter] || '' : '', clear: () => setPaymentFilter(''), menu: true },
      { label: 'Missing', value: missingFilter === 'any' ? 'Any detail' : missingFilter ? fieldLabel(missingFilter) : '',
        clear: () => setMissingFilter(''), menu: true },
      { label: 'Only', value: FLAG_LABEL[flagFilter] || '', clear: () => setFlagFilter(''), menu: true },
      { label: 'Portal', value: PORTAL_FILTER_LABEL[portalFilter] || '', clear: () => setPortalFilter(''), menu: true },
      { label: 'Portal date', value: dateFrom || dateTo
        ? `${dateFrom ? fmtDate(dateFrom) : '…'} to ${dateTo ? fmtDate(dateTo) : '…'}` : '',
        clear: () => { setDateFrom(''); setDateTo('') }, menu: true },
    ]
    return list.filter((f) => f.value)
  }, [debouncedSearch, searching, categoryFilter, dealerFilter, statusFilter, pendingStep,
    paymentFilter, canPayments, missingFilter, flagFilter, portalFilter, dateFrom, dateTo, stepLabel, fieldLabel])

  // The chips row shows only what the tabs / search box don't already show.
  const menuFilters = activeFilters.filter((f) => f.menu)

  function clearFilter(f) {
    f.clear()
    setPage(1)
  }

  function clearMenuFilters() {
    menuFilters.forEach((f) => f.clear())
    setPage(1)
  }

  // A filter change shows its first page.
  function changeFilter(setter) {
    return (e) => {
      setter(e.target.value)
      setPage(1)
    }
  }

  // Print covers every customer matching the filters, not just this page, so
  // fetch them all (already sorted by the server) only when Print is clicked.
  async function handlePrint() {
    if (total === 0) {
      toast.error('Nothing to print — no customers match the current filters')
      return
    }
    const win = openPrintWindow()
    if (!win) {
      toast.error('Allow pop-ups to print the report')
      return
    }
    setPrinting(true)
    try {
      const res = await getInstallationOverview({ ...filterParams(), all: true })
      const ok = await printInstallations(res.data.data, {
        win,
        filters: [
          ...activeFilters.map(({ label, value }) => ({ label, value })),
          { label: 'Sorted by', value: sortBy === DEFAULT_SORT ? '' : SORT_LABEL[sortBy] },
        ],
      })
      if (!ok) toast.error('The print window was closed')
    } catch {
      win.close()
      toast.error('Failed to load customers for printing')
    } finally {
      setPrinting(false)
    }
  }

  // Pending work by dealer: every new customer (not on hold) with a step
  // before Subsidy Received still to do, one page per dealer. Follows only
  // the Dealer filter (to print one dealer's pages); the other filters don't apply.
  async function handlePrintPending() {
    const win = openPrintWindow()
    if (!win) {
      toast.error('Allow pop-ups to print the report')
      return
    }
    setPrintingPending(true)
    try {
      const res = await getInstallationOverview({
        category: 'new', dealer: dealerFilter, sort: 'registered_asc', all: true, summary: false, meta: false,
      })
      const dealerPhones = Object.fromEntries(
        (catalogItems?.dealer || []).filter((d) => d.phone).map((d) => [d.value, d.phone]),
      )
      const ok = printPendingByDealer(res.data.data, {
        win, dealerPhones, showMoney: canPayments, dealerFilter,
      })
      if (!ok) toast.error('The print window was closed')
    } catch {
      win.close()
      toast.error('Failed to load customers for printing')
    } finally {
      setPrintingPending(false)
    }
  }

  // 45-day plan: new customers on the portal (not on hold) whose work up to
  // the net meter isn't finished, in priority groups (most site work done
  // first), most days since the portal date first. Ignores the page's filters.
  // portal='missing' = the same report for customers not on the portal's list,
  // new and on hold (on hold: admins only; any category).
  // 'dealer' = the 45-day plan (portal found) split by dealer, one dealer per
  // page, each dealer's portal-missing customers in one table at the end;
  // follows the Dealer filter (to print one dealer's pages).
  // 'flat' = the 45-day plan's customers in one table, most days first.
  async function handlePrintPlan(which = 'found') {
    const byDealer = which === 'dealer'
    const flat = which === 'flat'
    const portal = byDealer ? '' : flat ? 'found' : which // dealer-wise: found + missing in one call
    const win = openPrintWindow()
    if (!win) {
      toast.error('Allow pop-ups to print the report')
      return
    }
    setPrintingPlan(which)
    try {
      const ask = (category, portalFor = portal) => getInstallationOverview({
        category, ...(portalFor ? { portal: portalFor } : {}),
        sort: 'portal_date_asc', all: true, summary: false, meta: false,
        ...(byDealer && dealerFilter ? { dealer: dealerFilter } : {}),
      }).then((r) => r.data.data)
      const lists = await Promise.all([
        ask('new'),
        (portal === 'missing' || byDealer) && canHold ? ask('on_hold', 'missing') : [],
      ])
      const dealerPhones = byDealer ? Object.fromEntries(
        (catalogItems?.dealer || []).filter((d) => d.phone).map((d) => [d.value, d.phone]),
      ) : undefined
      const ok = printFortyFiveDayPlan(lists.flat(), {
        win, showMoney: canPayments, portal: portal || 'found', byDealer, flat, dealerPhones, dealerFilter: byDealer ? dealerFilter : '',
      })
      if (!ok) toast.error('The print window was closed')
    } catch {
      win.close()
      toast.error('Failed to load customers for printing')
    } finally {
      setPrintingPlan('')
    }
  }

  const tabLabel = categoryTabs.find((t) => t.key === categoryFilter)?.label || 'All'
  const grid = workAnywhere
    ? (canPayments ? GRID_PAY_EDIT : GRID_NOPAY_EDIT)
    : (canPayments ? GRID_PAY : GRID_NOPAY)

  // Edit customer details: load the full record, then open the same customer
  // form as the Customers page (and the Today page's Edit).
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
  const s = summary || {}

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <div className="flex items-baseline gap-3 flex-1 min-w-[200px]">
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Installations</h1>
          <p className="text-[13px] text-gray-500 dark:text-gray-400 tabular-nums">
            {loading && !summary
              ? 'Loading…'
              : searching
                ? `${total} found in all customers`
                : `${total} ${tabLabel === 'All' ? '' : `${tabLabel.toLowerCase()} `}${total === 1 ? 'customer' : 'customers'}${activeFilters.some((f) => f.menu || f.label === 'Status') ? ' match' : ''}`}
          </p>
        </div>
        {canPrint && (
          <button
            onClick={handlePrint}
            disabled={loading || printing || total === 0}
            title="Print every customer matching the filters (all pages)"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {printing ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
            Print list
          </button>
        )}
        {canPrint && (
          <button
            onClick={handlePrintPending}
            disabled={printingPending}
            title="Print the work still to do (before subsidy) for new customers, one page per dealer"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {printingPending ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
            Pending by dealer
          </button>
        )}
        {canPrint && (
          <button
            onClick={() => handlePrintPlan('found')}
            disabled={!!printingPlan}
            title="Print the 45-day plan: customers on the portal still in progress, most site work done first, most days since the portal date first"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {printingPlan === 'found' ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
            45-day plan
          </button>
        )}
        {canPrint && (
          <button
            onClick={() => handlePrintPlan('flat')}
            disabled={!!printingPlan}
            title="Print the 45-day plan's customers in one table (no groups), the most days since the portal date first"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {printingPlan === 'flat' ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
            45-day list
          </button>
        )}
        {canPrint && (
          <button
            onClick={() => handlePrintPlan('dealer')}
            disabled={!!printingPlan}
            title="Print the 45-day plan dealer-wise: customers on the portal still in progress, one dealer per page (follows the Dealer filter)"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {printingPlan === 'dealer' ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
            45-day plan by dealer
          </button>
        )}
        {canPrint && (
          <button
            onClick={() => handlePrintPlan('missing')}
            disabled={!!printingPlan}
            title="Print the same plan for Portal missing customers (new and on hold): in the app but not on the portal's list, still in progress"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {printingPlan === 'missing' ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
            Portal missing plan
          </button>
        )}
      </div>

      <div className="bg-white dark:bg-[#16201b] rounded-xl border border-gray-200 dark:border-white/10">
        {/* Bar 1: which customers (tabs) + search, Filters menu, sort */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 sm:px-4 pt-1 pb-2 sm:py-0 border-b border-gray-200 dark:border-white/10">
          <div role="tablist" aria-label="Which customers" className="flex items-center -mb-px overflow-x-auto [scrollbar-width:none]">
            {categoryTabs.map((t) => {
              const active = !searching && categoryFilter === t.key
              return (
                <button
                  key={t.key || 'all'}
                  role="tab"
                  aria-selected={active}
                  disabled={searching}
                  title={searching ? 'Searching looks at all customers' : undefined}
                  onClick={() => { setCategoryFilter(t.key); setPage(1) }}
                  className={`flex items-center gap-2 h-11 px-3 border-b-2 text-[13px] font-semibold whitespace-nowrap transition-colors disabled:opacity-50 ${active
                    ? 'border-[#1a3a2a] dark:border-emerald-400 text-[#1a3a2a] dark:text-emerald-300'
                    : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100'}`}
                >
                  {t.label}
                </button>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto lg:flex-1 lg:justify-end pb-1 lg:py-2">
            <label className="relative flex-1 min-w-[200px] lg:max-w-sm">
              <span className="sr-only">Search all customers</span>
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
              <input
                type="text"
                placeholder="Search name, phone, city, DISCOM…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className={`${control} w-full pl-9 pr-8 placeholder-gray-400 dark:placeholder-gray-500`}
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch('')}
                  aria-label="Clear search"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </label>

            {/* Filters menu */}
            <div ref={filtersRef} className="relative">
              <button
                type="button"
                onClick={() => setFiltersOpen((o) => !o)}
                aria-expanded={filtersOpen}
                className={`${control} inline-flex items-center gap-1.5 px-3 font-semibold ${menuFilters.length
                  ? '!border-amber-400 bg-amber-50 text-amber-900 dark:!border-amber-400/60 dark:bg-amber-500/10 dark:text-amber-200'
                  : 'hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40'}`}
              >
                <SlidersHorizontal className="w-4 h-4" />
                Filters
                {menuFilters.length > 0 && (
                  <span className="min-w-[18px] h-[18px] px-1 rounded-full bg-amber-500 text-white text-[11px] leading-[18px] text-center tabular-nums">
                    {menuFilters.length}
                  </span>
                )}
              </button>
              {filtersOpen && (
                <div className="absolute right-0 top-full mt-2 z-30 w-[min(92vw,26rem)] rounded-xl border border-gray-200 dark:border-white/10 bg-white dark:bg-[#1b2620] shadow-xl p-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <label className="block">
                      <span className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Dealer</span>
                      <select value={dealerFilter} onChange={changeFilter(setDealerFilter)} className={filterControl(!!dealerFilter)}>
                        <option value="">All dealers</option>
                        {/* Hidden dealers too: older customers still carry them. */}
                        {catalogValues('dealer', { includeInactive: true }).map((d) => (
                          <option key={d} value={d}>{d}</option>
                        ))}
                      </select>
                    </label>
                    <label className="block">
                      <span className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Step still pending</span>
                      <select value={pendingStep} onChange={changeFilter(setPendingStep)} className={filterControl(!!pendingStep)}>
                        <option value="">Any step</option>
                        {stepDefs.map((st) => (
                          <option key={st.key} value={st.key}>{st.label}</option>
                        ))}
                      </select>
                    </label>
                    {canPayments && (
                      <label className="block">
                        <span className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Payment</span>
                        <select value={paymentFilter} onChange={changeFilter(setPaymentFilter)} className={filterControl(!!paymentFilter)}>
                          <option value="">All payments</option>
                          {Object.entries(PAYMENT_LABEL).map(([value, label]) => (
                            <option key={value} value={value}>{label}</option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className="block" title="Customers whose details are not filled in yet">
                      <span className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Missing details</span>
                      <select value={missingFilter} onChange={changeFilter(setMissingFilter)} className={filterControl(!!missingFilter)}>
                        <option value="">Don't filter</option>
                        <option value="any">Any detail missing</option>
                        {expectedFields.map((f) => (
                          <option key={f.key} value={f.key}>{f.label}</option>
                        ))}
                      </select>
                    </label>
                    <label className="block" title="Only customers with a bank loan, or whose name has changed">
                      <span className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Bank loan / name change</span>
                      <select value={flagFilter} onChange={changeFilter(setFlagFilter)} className={filterControl(!!flagFilter)}>
                        <option value="">Don't filter</option>
                        {Object.entries(FLAG_LABEL).map(([value, label]) => (
                          <option key={value} value={value}>{label}</option>
                        ))}
                      </select>
                    </label>
                    <label className="block" title="Is the customer's consumer number on the government portal's application list?">
                      <span className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">In portal / missing</span>
                      <select value={portalFilter} onChange={changeFilter(setPortalFilter)} className={filterControl(!!portalFilter)}>
                        <option value="">Don't filter</option>
                        {Object.entries(PORTAL_FILTER_LABEL).map(([value, label]) => (
                          <option key={value} value={value}>{label}</option>
                        ))}
                      </select>
                    </label>
                    <div className="sm:col-span-2" title="Date the application was made on the government portal">
                      <span className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">
                        <CalendarDays className="w-3.5 h-3.5" /> Portal date
                      </span>
                      <div className="flex items-center gap-2">
                        <input
                          type="date"
                          value={dateFrom}
                          max={dateTo || undefined}
                          onChange={changeFilter(setDateFrom)}
                          aria-label="Portal date from"
                          className={`${filterControl(!!dateFrom)} !pr-2 min-w-0`}
                        />
                        <span className="text-xs text-gray-400">to</span>
                        <input
                          type="date"
                          value={dateTo}
                          min={dateFrom || undefined}
                          onChange={changeFilter(setDateTo)}
                          aria-label="Portal date to"
                          className={`${filterControl(!!dateTo)} !pr-2 min-w-0`}
                        />
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center justify-between mt-4 pt-3 border-t border-gray-100 dark:border-white/10">
                    <button
                      type="button"
                      onClick={clearMenuFilters}
                      disabled={!menuFilters.length}
                      className="text-[13px] font-medium text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100 disabled:opacity-40"
                    >
                      Clear filters
                    </button>
                    <button
                      type="button"
                      onClick={() => setFiltersOpen(false)}
                      className="h-8 px-3.5 rounded-lg text-[13px] font-semibold bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] tabular-nums"
                    >
                      Show {loading ? '…' : total}
                    </button>
                  </div>
                </div>
              )}
            </div>

            <label className="flex items-center">
              <span className="sr-only">Sort by</span>
              <select
                value={sortBy}
                onChange={(e) => { setSortBy(e.target.value); remember(SORT_STORAGE_KEY, e.target.value); setPage(1) }}
                title={SORT_HINT[sortBy]}
                className={`${control} pl-2.5 pr-7`}
              >
                {Object.entries(SORT_LABEL).filter(([value]) => canPayments || value !== 'money_ahead').map(([value, label]) => (
                  <option key={value} value={value} title={SORT_HINT[value]}>Sort: {label}</option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {/* Bar 2: status counts (click to filter) + the filters in use */}
        <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5 px-3 sm:px-4 py-2 border-b border-gray-200 dark:border-white/10 bg-gray-50/70 dark:bg-white/[0.02]" aria-live="polite">
          {STATUS_TABS.map((t) => {
            const active = statusFilter === t.key
            return (
              <button
                key={t.key || 'all'}
                type="button"
                onClick={() => { setStatusFilter(t.key); setPage(1) }}
                aria-pressed={active}
                title={t.key ? `Show only ${t.label.toLowerCase()}` : 'Show every status'}
                className={`inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md text-[12.5px] font-medium transition-colors ${active
                  ? 'bg-white text-gray-900 shadow-sm ring-1 ring-gray-200 dark:bg-white/10 dark:text-gray-100 dark:ring-white/10'
                  : 'text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100'}`}
              >
                <span className={`w-2 h-2 rounded-full ${t.dot}`} />
                {t.label}
                <span className="tabular-nums font-semibold">{summary ? s[t.count] ?? 0 : '…'}</span>
              </button>
            )
          })}

          {menuFilters.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 lg:ml-auto">
              {menuFilters.map((f) => (
                <span
                  key={f.label}
                  className="inline-flex items-center gap-1 h-6 pl-2 pr-0.5 rounded-full text-[11.5px] bg-amber-50 text-amber-900 border border-amber-200 dark:bg-amber-500/10 dark:text-amber-200 dark:border-amber-400/30"
                >
                  <span className="opacity-70">{f.label}:</span>
                  <span className="font-semibold max-w-[14rem] truncate">{f.value}</span>
                  <button
                    type="button"
                    onClick={() => clearFilter(f)}
                    aria-label={`Remove filter ${f.label}`}
                    title="Remove this filter"
                    className="p-0.5 rounded-full hover:bg-amber-100 dark:hover:bg-white/10"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
              <button
                type="button"
                onClick={clearMenuFilters}
                className="text-[12px] font-medium text-gray-500 hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-100 underline"
              >
                Clear all
              </button>
            </div>
          )}
        </div>

        {/* Column titles (wide screens) */}
        {rows.length > 0 && (
          <div className={`hidden ${grid} gap-x-5 items-center px-4 py-2 border-b border-gray-100 dark:border-white/10 text-[11px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500`}>
            <span>Customer</span>
            <span className="hidden xl:block">Dealer · site</span>
            <span>Progress</span>
            {canPayments && <span>Payment</span>}
            <span />
          </div>
        )}

        {/* List */}
        {loading && rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-24 gap-3">
            <RefreshCw className="w-6 h-6 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
            <p className="text-sm text-gray-400 dark:text-gray-500">Loading…</p>
          </div>
        ) : rows.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20">
            <div className="w-12 h-12 rounded-xl bg-gray-100 dark:bg-white/5 flex items-center justify-center mb-3">
              <Wrench className="w-5 h-5 text-gray-400 dark:text-gray-500" />
            </div>
            <p className="text-gray-700 dark:text-gray-200 font-medium mb-1">No customers found</p>
            <p className="text-sm text-gray-500 dark:text-gray-400">Try other filters</p>
          </div>
        ) : (
          /* A background refetch (e.g. after a Manage save) keeps the rows
             visible, dimmed, so the scroll position survives it. */
          <ul className={`divide-y divide-gray-100 dark:divide-white/10 transition-opacity ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
            {rows.map((c) => {
              const site = c.INSTALLATION_CITY || ''
              const equipment = equipmentText(c)
              const next = c.done_count < c.total ? nextStep(c) : ''
              return (
                <li
                  key={c.id}
                  className={`relative ${grid} gap-x-5 gap-y-2 items-center px-4 py-2.5 hover:bg-gray-50/80 dark:hover:bg-white/[0.03] transition-colors`}
                >
                  {/* Customer */}
                  <div className={`min-w-0 ${workAnywhere ? "pr-32" : "pr-24"} lg:pr-0`}>
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-1 min-w-0">
                      <button
                        type="button"
                        onClick={() => setManageCustomer(c)}
                        title={[c.CONSUMER_NAME, equipment].filter(Boolean).join(' — ') || undefined}
                        className="text-[13.5px] font-semibold text-gray-900 dark:text-gray-100 break-words hover:text-[#1a3a2a] dark:hover:text-emerald-300 text-left"
                      >
                        {c.CONSUMER_NAME || 'Unnamed'}
                      </button>
                      <TypeTag customer={c} />
                      <FlagBadges customer={c} />
                      <PortalBadge customer={c} shape="tag" />
                    </div>
                    <p className="mt-0.5 text-[12px] text-gray-500 dark:text-gray-400 truncate">
                      {/* Below xl the dealer and city ride on this line. */}
                      <span className="xl:hidden">
                        {[c.DEALER_NAME, c.INSTALLATION_CITY].filter(Boolean).join(' · ')}
                        {(c.DEALER_NAME || c.INSTALLATION_CITY) && (c.CONSUMER_PHONE || c.CONSUMER_NO) ? ' · ' : ''}
                      </span>
                      {[c.CONSUMER_PHONE, c.CONSUMER_NO].filter(Boolean).join(' · ') || (c.DEALER_NAME || c.INSTALLATION_CITY ? '' : '—')}
                    </p>
                    <EquipmentLine customer={c} />
                    <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-gray-500 dark:text-gray-400">
                      <span>Portal date: <span className="font-medium text-gray-700 dark:text-gray-200 tabular-nums">{c.SUBSIDY_APP_DATE ? fmtDate(c.SUBSIDY_APP_DATE) : '—'}</span></span>
                      <PortalDays date={c.SUBSIDY_APP_DATE} />
                    </p>
                    <StepChips customer={c} stepDefs={stepDefs} />
                  </div>

                  {/* Dealer · site (xl and up) */}
                  <div className="hidden xl:block min-w-0 text-[12px]" title={equipment || undefined}>
                    <p className={`truncate ${c.DEALER_NAME ? 'font-medium text-gray-700 dark:text-gray-200' : 'italic text-gray-400 dark:text-gray-500'}`}>
                      {c.DEALER_NAME || 'No dealer'}
                    </p>
                    <p className="mt-0.5 truncate text-gray-500 dark:text-gray-400">{site || '—'}</p>
                  </div>

                  {/* Progress */}
                  <div className="min-w-0">
                    <p
                      title={next ? `Next: ${next}` : 'All steps done'}
                      className={`text-[13px] font-semibold tabular-nums ${c.done_count === c.total
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : 'text-gray-800 dark:text-gray-100'}`}
                    >
                      {c.done_count}/{c.total} <span className="font-normal text-[11.5px] text-gray-500 dark:text-gray-400">done</span>
                    </p>
                    {next && (
                      <p className="mt-0.5 text-[11.5px] text-gray-500 dark:text-gray-400 truncate">Next: {next}</p>
                    )}
                  </div>

                  {/* Payment */}
                  {canPayments && (
                    <PaymentCell customer={c} showGap={sortBy === 'money_ahead'} />
                  )}

                  {/* Manage — top-right of the card on phones */}
                  <div className="absolute right-4 top-2.5 flex items-center gap-1.5 lg:static lg:justify-end">
                    {workAnywhere && (
                      <button
                        onClick={() => openEdit(c.id)}
                        disabled={!!openingEdit}
                        title="Edit customer details"
                        aria-label={`Edit ${c.CONSUMER_NAME || 'customer'}'s details`}
                        className="inline-flex items-center justify-center h-8 w-8 rounded-lg border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/10 disabled:opacity-50 transition-colors"
                      >
                        {openingEdit === c.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UserPen className="w-3.5 h-3.5" />}
                      </button>
                    )}
                    <button
                      onClick={() => setManageCustomer(c)}
                      className="inline-flex items-center gap-1.5 h-8 px-3 text-[12.5px] font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] transition-colors"
                    >
                      <Settings2 className="w-3.5 h-3.5" />
                      Manage
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        )}

        {/* Footer: what's shown, rows per page, pages */}
        {total > 0 && (
          <div className="flex flex-wrap items-center gap-3 px-4 py-2.5 border-t border-gray-200 dark:border-white/10 text-[13px] text-gray-500 dark:text-gray-400">
            <span className="tabular-nums">Showing <b className="font-semibold text-gray-800 dark:text-gray-200">{first}–{lastShown}</b> of {total}</span>
            <label className="flex items-center gap-1.5">
              Rows
              <select
                value={limit}
                onChange={(e) => { const v = Number(e.target.value); setLimit(v); remember(LIMIT_STORAGE_KEY, v); setPage(1) }}
                className={`${control} h-8 pl-2 pr-6`}
              >
                {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            {totalPages > 1 && (
              <nav aria-label="Pages" className="ml-auto flex items-center gap-1">
                <button
                  disabled={page === 1 || loading}
                  onClick={() => setPage((p) => p - 1)}
                  aria-label="Previous page"
                  className="w-8 h-8 flex items-center justify-center rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 disabled:opacity-40 hover:bg-gray-50 dark:hover:bg-white/5"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                {pageList(page, totalPages).map((p) => (typeof p === 'string' ? (
                  <span key={p} className="px-1">…</span>
                ) : (
                  <button
                    key={p}
                    onClick={() => setPage(p)}
                    aria-current={p === page ? 'page' : undefined}
                    className={`min-w-8 h-8 px-2 rounded-lg text-[13px] font-semibold tabular-nums ${p === page
                      ? 'bg-[#1a3a2a] text-white dark:bg-emerald-500 dark:text-[#0f2419]'
                      : 'border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5'}`}
                  >
                    {p}
                  </button>
                )))}
                <button
                  disabled={page === totalPages || loading}
                  onClick={() => setPage((p) => p + 1)}
                  aria-label="Next page"
                  className="w-8 h-8 flex items-center justify-center rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 disabled:opacity-40 hover:bg-gray-50 dark:hover:bg-white/5"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </nav>
            )}
          </div>
        )}
      </div>

      {editCustomer && (
        <CustomerModal
          customer={editCustomer}
          onClose={() => setEditCustomer(null)}
          onSaved={() => { setEditCustomer(null); fetchData({ fresh: true }) }}
        />
      )}

      {manageCustomer && (
        <InstallationModal
          customer={manageCustomer}
          canPayments={canRecordPayments}
          canHold={canHold}
          onClose={() => setManageCustomer(null)}
          onChanged={() => { fetchData({ fresh: true }) }}
        />
      )}
    </div>
  )
}
