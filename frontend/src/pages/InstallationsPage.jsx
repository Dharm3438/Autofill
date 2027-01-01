import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import {
  Wrench, Search, RefreshCw, Settings2, Printer, X, SlidersHorizontal, CalendarDays,
  ChevronLeft, ChevronRight, Landmark, UserPen, Loader2, Cpu, Sun,
} from 'lucide-react'
import { getInstallationOverview } from '../api/installations'
import { getCustomer } from '../api/customers'
import { useCatalog } from '../context/CatalogContext'
import { useAuth } from '../context/AuthContext'
import { PERM, canWorkAnywhere } from '../utils/access'
import { fmtINR as fmtINRBlank, fmtKw, fmtDate } from '../utils/format'
import InstallationModal from '../components/InstallationModal'
import CommercialBadge from '../components/CommercialBadge'
import PortalBadge from '../components/PortalBadge'
import PortalStageBadge from '../components/PortalStageBadge'
import { STAGE_FILTER_LABEL, DEFAULT_STAGE_FILTER } from '../utils/portalStage'
import SerialMatch from '../components/SerialMatch'
import SimilarBadge from '../components/SimilarBadge'
import PortalDays from '../components/PortalDays'
import { PORTAL_FILTER_LABEL } from '../utils/portal'
import CustomerModal from '../components/CustomerModal'
import { listPrintUrl, planPrintUrl } from '../utils/printLinks'
import toast from 'react-hot-toast'

// Rows per page — same choices as the Customers page (20 by default).
const PAGE_SIZES = [10, 20, 50]
const LIMIT_STORAGE_KEY = 'installations.limit'

const STATUS_LABEL = {
  completed: 'Completed',
  in_progress: 'In Progress',
  rts_subsidy: 'RTS & Subsidy',
  not_started: 'Not Started',
}

// The status strip above the list: the counts split the filtered list by
// status (the summary follows every filter except status); clicking one sets
// the status filter. '' = every status. Once RTS upload or the net meter is
// ticked a customer leaves In progress for RTS & subsidy (the server's
// compute_overall_status).
const STATUS_TABS = [
  { key: '', label: 'All', count: 'total_customers', dot: 'bg-gray-400' },
  { key: 'not_started', label: 'Not started', count: 'not_started', dot: 'bg-gray-300 dark:bg-gray-500' },
  { key: 'in_progress', label: 'In progress', count: 'in_progress', dot: 'bg-amber-400' },
  { key: 'rts_subsidy', label: 'RTS & subsidy', count: 'rts_subsidy', dot: 'bg-sky-500',
    title: 'RTS upload or net meter done: waiting for the net meter / subsidy' },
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
  money_received: 'Money received (most first)',
  registered_desc: 'Registered date (latest)',
  registered_asc: 'Registered date (earliest)',
}
// Registered date = portal date, else application date, else the day added
// (the same order Customers, Today and Sales use).
const SORT_HINT = {
  portal_date_desc: 'Latest subsidy portal application date first; customers without one last',
  portal_date_asc: 'Oldest subsidy portal application date first (most days since it); customers without one last',
  progress: 'Most steps done first; equal progress shows the latest registered date first',
  money_received: 'Most ₹ received first; ties show the latest registered date first',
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
    // The retired "money ahead of work" sort became "money received".
    const stored = localStorage.getItem(SORT_STORAGE_KEY)
    const v = stored === 'money_ahead' ? 'money_received' : stored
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

// The Bank loan filter's two fixed choices; any other value is a bank's name
// (server: _bank_filter in routers/installations.py).
const BANK_ANY_LABEL = { any: 'Any bank', none: 'No bank loan' }

// The "Only" filter (server: FLAG_QUERIES in routers/installations.py).
const FLAG_LABEL = {
  name_change: 'Name change',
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
      {/* Where it stands on the portal (the Portal page's MIS upload); "Portal missing" says the rest. */}
      <PortalStageBadge customer={c} hideNotOnPortal />
    </>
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
        // Pending but given to a worker (Today / Manage "Assign to…"): amber.
        const assigned = !done && s.assigned_to
        const label = s.label || s.key
        const who = [s.completed_date && fmtDate(s.completed_date), s.performed_by].filter(Boolean).join(' · ')
        return (
          <span
            key={s.key}
            title={done ? `${label} — Done${who ? ` (${who})` : ''}`
              : assigned ? `${label} — Assigned to ${s.assigned_to}` : `${label} — Pending`}
            className={`inline-flex items-center justify-center min-w-[22px] h-[18px] px-0.5 rounded text-[9.5px] font-bold leading-none cursor-default select-none ${
              done
                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                : assigned
                  ? 'bg-amber-100 text-amber-800 ring-1 ring-inset ring-amber-300 dark:bg-amber-500/20 dark:text-amber-300 dark:ring-amber-500/30'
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
function PaymentCell({ customer: c }) {
  const received = c.received_payment || 0
  const total = c.total_payment || 0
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
  // ?portal_stage=… (the Portal page's stage tiles) opens on that stage, every customer type.
  const [linkedStage] = useState(() => {
    const v = new URLSearchParams(window.location.search).get('portal_stage') || ''
    return v in STAGE_FILTER_LABEL ? v : ''
  })
  const [categoryFilter, setCategoryFilter] = useState(linkedStage ? '' : 'new')
  // Portal application date range (YYYY-MM-DD), '' = open.
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  // '' = no filter, 'any' = some customer detail blank, else one field's key.
  const [missingFilter, setMissingFilter] = useState('')
  // '' = everyone, else only customers with that flag (FLAG_LABEL).
  const [flagFilter, setFlagFilter] = useState('')
  // '' = everyone, 'any' / 'none' = with / without a bank loan, else one bank's name.
  const [bankFilter, setBankFilter] = useState('')
  // Customers per bank under the other filters: { none, list: [{name, count}] }.
  const [banks, setBanks] = useState(null)
  // '' = everyone, 'found' / 'missing' = on / not on the portal list (PortalBadge).
  const [portalFilter, setPortalFilter] = useState('')
  // '' = everyone, else a portal stage key or a combined choice (STAGE_FILTER_LABEL).
  // Starts on upload agreement + submit installation; like the customer tabs,
  // that default is ignored while searching (a search looks at everyone).
  const [stageFilter, setStageFilter] = useState(linkedStage || DEFAULT_STAGE_FILTER)
  const appliedStage = searching && stageFilter === DEFAULT_STAGE_FILTER ? '' : stageFilter
  // [{key, label}] — the fields every customer should have (from the server).
  const [expectedFields, setExpectedFields] = useState([])
  // The customer whose details are open for filling in (full record).
  const [savedSort, setSortBy] = useState(loadSort)
  // The Filters menu (dealer, pending step, payment, missing, portal dates).
  const [filtersOpen, setFiltersOpen] = useState(false)
  const filtersRef = useRef(null)
  const { values: catalogValues } = useCatalog()
  const { can, user } = useAuth()
  // Admin: Edit (the customer form) next to Manage on every row.
  const workAnywhere = canWorkAnywhere(user)
  const [editCustomer, setEditCustomer] = useState(null)
  const [openingEdit, setOpeningEdit] = useState(null)   // the row whose record is loading
  // Payments (amounts, the ₹ chip, payment filter, money sort): admins and documents staff.
  const canPayments = can(PERM.PAYMENTS_LIST)
  // The Payment card in Manage: installation staff too (add / edit, no removing).
  const canRecordPayments = can(PERM.PAYMENTS_RECORD)
  // A remembered money sort from such a session falls back for everyone else.
  const sortBy = !canPayments && savedSort === 'money_received' ? DEFAULT_SORT : savedSort
  // Both prints: admins and documents staff.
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
    bank: bankFilter,
    portal: portalFilter,
    portal_stage: appliedStage,
    sort: sortBy,
  }), [debouncedSearch, statusFilter, pendingStep, paymentFilter, dealerFilter, categoryFilter,
    searching, dateFrom, dateTo, missingFilter, flagFilter, bankFilter, portalFilter, appliedStage, sortBy, canPayments, canHold])

  // Only the newest request may update the list (an older, slower response
  // must not overwrite it).
  const requestIdRef = useRef(0)

  // The summary counts follow every filter except status (the strip splits the
  // filtered list by status), so they're asked for again only when one of those
  // filters changes (or a change was saved); paging, sorting and the status
  // filter reuse the counts already shown. The step list and the missing-field
  // options never change: asked for once.
  const summaryKeyRef = useRef(null)
  // The same for the customers per bank: every filter except the bank.
  const banksKeyRef = useRef(null)
  const metaLoadedRef = useRef(false)

  // fresh: a change was saved, so the counts must be re-read too.
  const fetchData = useCallback(async ({ fresh = false } = {}) => {
    const id = ++requestIdRef.current
    setLoading(true)
    const params = filterParams()
    const { status: _status, sort: _sort, ...summaryParams } = params
    const summaryKey = JSON.stringify(summaryParams)
    const wantSummary = fresh || summaryKeyRef.current !== summaryKey
    const { bank: _bank, sort: _bankSort, ...bankParams } = params
    const banksKey = JSON.stringify(bankParams)
    const wantBanks = fresh || banksKeyRef.current !== banksKey
    try {
      const res = await getInstallationOverview({
        ...params, page, limit, summary: wantSummary, banks: wantBanks, meta: !metaLoadedRef.current,
      })
      if (id !== requestIdRef.current) return
      const { data, total: count, summary: sum, banks: perBank, steps, expected_fields: fields } = res.data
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
      if (perBank) {
        setBanks(perBank)
        banksKeyRef.current = banksKey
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
      { label: 'Bank loan', value: BANK_ANY_LABEL[bankFilter] || bankFilter, clear: () => setBankFilter(''), menu: true },
      { label: 'Only', value: FLAG_LABEL[flagFilter] || '', clear: () => setFlagFilter(''), menu: true },
      { label: 'Portal', value: PORTAL_FILTER_LABEL[portalFilter] || '', clear: () => setPortalFilter(''), menu: true },
      { label: 'Portal stage', value: STAGE_FILTER_LABEL[appliedStage] || '', clear: () => setStageFilter(''), menu: true },
      { label: 'Portal date', value: dateFrom || dateTo
        ? `${dateFrom ? fmtDate(dateFrom) : '…'} to ${dateTo ? fmtDate(dateTo) : '…'}` : '',
        clear: () => { setDateFrom(''); setDateTo('') }, menu: true },
    ]
    return list.filter((f) => f.value)
  }, [debouncedSearch, searching, categoryFilter, dealerFilter, statusFilter, pendingStep,
    paymentFilter, canPayments, missingFilter, flagFilter, bankFilter, portalFilter, appliedStage, dateFrom, dateTo, stepLabel, fieldLabel])

  // The chosen bank stays an option when the other filters leave it nobody.
  const bankList = useMemo(() => {
    const list = banks?.list || []
    const chosen = bankFilter && !BANK_ANY_LABEL[bankFilter]
    if (!chosen || list.some((b) => b.name === bankFilter)) return list
    // Same bank, spelt with other capitals: keep the chosen spelling selected.
    const same = list.find((b) => b.name.toLowerCase() === bankFilter.toLowerCase())
    return same
      ? list.map((b) => (b === same ? { ...b, name: bankFilter } : b))
      : [...list, { name: bankFilter, count: 0 }]
  }, [banks, bankFilter])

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

  // Both prints open as pages of their own (InstallationPrintPage), which load
  // their data themselves. Print list covers every customer matching the
  // filters, not just this page; the plan ignores them except the Dealer.
  const listUrl = canPrint ? listPrintUrl(filterParams(), [
    ...activeFilters,
    { label: 'Sorted by', value: sortBy === DEFAULT_SORT ? '' : SORT_LABEL[sortBy] },
  ]) : ''

  function stopEmptyPrint(e) {
    if (loading || total > 0) return
    e.preventDefault()
    toast.error('Nothing to print — no customers match the current filters')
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
          <a
            href={listUrl}
            target="_blank"
            rel="noopener"
            onClick={stopEmptyPrint}
            title="Print every customer matching the filters (all pages)"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors"
          >
            <Printer className="w-4 h-4" />
            Print list
          </a>
        )}
        {canPrint && (
          <a
            href={planPrintUrl(dealerFilter)}
            target="_blank"
            rel="noopener"
            title="45-day plan: customers still in progress, most days since the portal date first. Filter it in the window: on portal / portal missing / on hold, dealer, bank loan, groups, one list or the Priority sheet (30+ days by dealer), each dealer on own pages"
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors"
          >
            <Printer className="w-4 h-4" />
            45-day plan
          </a>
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
                placeholder={can(PERM.DOCUMENTS_MANAGE) ? 'Search name, phone, serial…' : 'Search name, phone, city, DISCOM…'}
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
                    <label className="block" title="Customers per bank, counted under the other filters in use">
                      <span className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Bank loan</span>
                      <select value={bankFilter} onChange={changeFilter(setBankFilter)} className={filterControl(!!bankFilter)}>
                        <option value="">Don't filter</option>
                        <option value="any">Any bank{banks ? ` (${bankList.reduce((n, b) => n + b.count, 0)})` : ''}</option>
                        <option value="none">No bank loan{banks ? ` (${banks.none})` : ''}</option>
                        {bankList.map((b) => (
                          <option key={b.name} value={b.name}>{b.name} ({b.count})</option>
                        ))}
                      </select>
                    </label>
                    <label className="block" title="Only customers whose name has changed">
                      <span className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Name change</span>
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
                    <label className="block" title="Where the application stands on the government portal (from the last MIS upload on the Portal page)">
                      <span className="block text-[11px] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400 mb-1">Portal stage</span>
                      <select value={stageFilter} onChange={changeFilter(setStageFilter)} className={filterControl(!!stageFilter)}>
                        <option value="">Don't filter</option>
                        {Object.entries(STAGE_FILTER_LABEL).map(([value, label]) => (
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
                {Object.entries(SORT_LABEL).filter(([value]) => canPayments || value !== 'money_received').map(([value, label]) => (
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
                title={t.title || (t.key ? `Show only ${t.label.toLowerCase()}` : 'Show every status')}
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
                      <CommercialBadge type={c.INSTALLATION_TYPE} />
                      <TypeTag customer={c} />
                      <FlagBadges customer={c} />
                      <PortalBadge customer={c} shape="tag" />
                      <SimilarBadge customer={c} shape="tag" />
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
                    <SerialMatch customer={c} />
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
                    <PaymentCell customer={c} />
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
                      {can(PERM.INSTALLATIONS_WRITE) ? 'Manage' : 'View'}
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
          canPayments={canRecordPayments || can(PERM.PAYMENTS_VIEW)}
          readOnly={!can(PERM.INSTALLATIONS_WRITE)}
          canHold={canHold}
          onClose={() => setManageCustomer(null)}
          onChanged={() => { fetchData({ fresh: true }) }}
        />
      )}
    </div>
  )
}
