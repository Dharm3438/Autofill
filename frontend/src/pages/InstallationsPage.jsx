import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Wrench, Search, RefreshCw, Settings2, Printer, PencilLine, X, Filter } from 'lucide-react'
import { getInstallationOverview } from '../api/installations'
import { getCustomer } from '../api/customers'
import { useCatalog } from '../context/CatalogContext'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR as fmtINRBlank, fmtKw, fmtDate } from '../utils/format'
import InstallationStats from '../components/InstallationStats'
import InstallationModal from '../components/InstallationModal'
import InventorySidebar from '../components/InventorySidebar'
import CustomerModal from '../components/CustomerModal'
import { printInstallations, openPrintWindow } from '../utils/printInstallations'
import toast from 'react-hot-toast'

// Rows per page — same as the Customers page.
const PAGE_SIZE = 10

const STATUS_BADGE = {
  completed: 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/20',
  in_progress: 'bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/20',
  not_started: 'bg-gray-100 text-gray-500 border border-gray-200 dark:bg-white/5 dark:text-gray-400 dark:border-white/10',
}
const STATUS_LABEL = {
  completed: 'Completed',
  in_progress: 'In Progress',
  not_started: 'Not Started',
}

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
  progress: 'Sort: Progress',
  money_ahead: 'Sort: Money ahead of work',
  portal_date_desc: 'Sort: Portal date (latest)',
  portal_date_asc: 'Sort: Portal date (earliest)',
  missing_desc: 'Sort: Most missing fields',
}
const SORT_HINT = {
  progress: 'Most steps done first; equal progress shows the latest portal (else application) date first',
  money_ahead: 'Paid % minus work-done % — customers who have paid but whose work is behind come first; ties show the latest portal (else application) date first',
  portal_date_desc: 'Most recent government portal application first',
  portal_date_asc: 'Oldest government portal application first',
  missing_desc: 'Customers with the most blank customer details first, so they can be filled in',
}

// The chosen sort is remembered per browser (storage can be unavailable, e.g.
// in a private window — fall back to the default).
const SORT_STORAGE_KEY = 'installations.sort'
function loadSort() {
  try {
    const v = localStorage.getItem(SORT_STORAGE_KEY)
    return v && SORT_LABEL[v] ? v : 'progress'
  } catch {
    return 'progress'
  }
}
function saveSort(v) {
  try { localStorage.setItem(SORT_STORAGE_KEY, v) } catch { /* ignore */ }
}

// The ₹ circle at the end of the status row: derived from the payment ledger
// (received vs system cost), never ticked by hand. Gray when no cost is set.
const PAYMENT_CIRCLE = {
  paid: 'bg-emerald-100 text-emerald-700 border border-emerald-300 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30',
  due: 'bg-red-100 text-red-600 border border-red-200 dark:bg-red-500/10 dark:text-red-400 dark:border-red-500/20',
  no_cost: 'bg-gray-100 text-gray-400 border border-gray-200 dark:bg-white/5 dark:text-gray-500 dark:border-white/10',
}

function PaymentCircle({ customer: c }) {
  const status = c.payment_status || 'no_cost'
  const tip = status === 'paid'
    ? `Full payment received (${fmtINR(c.received_payment)})`
    : status === 'due'
      ? `Balance due — ${fmtINR(c.remaining_payment)} of ${fmtINR(c.total_payment)} remaining`
      : 'Payment — system cost not set'
  return (
    <span
      title={tip}
      className={`inline-flex items-center justify-center min-w-[1.4rem] h-5 px-1 rounded-full text-[10px] font-bold leading-none cursor-default select-none ${PAYMENT_CIRCLE[status]}`}
    >
      ₹
    </span>
  )
}

// Order the status circles are shown in below each customer's name.
// Independent of the checklist order — this is purely the at-a-glance row.
const CIRCLE_ORDER = [
  'structure', 'painting', 'cement_grouting', 'wiring', 'earthing_la',
  'acdb', 'dcdb', 'inverter', 'panels', 'generation_meter',
  'net_meter', 'document_upload', 'dcr_ready', 'rts_upload', 'subsidy_received',
]

// Return a customer's steps ordered for the circle row. Any step not listed in
// CIRCLE_ORDER (e.g. a future addition) is appended at the end so nothing is lost.
function orderedCircleSteps(steps) {
  const byKey = new Map((steps || []).map((s) => [s.key, s]))
  const ordered = CIRCLE_ORDER.map((k) => byKey.get(k)).filter(Boolean)
  const extras = (steps || []).filter((s) => !CIRCLE_ORDER.includes(s.key))
  return [...ordered, ...extras]
}

// Panel watt and count are stored as bare numbers ("540", "10"); add units so
// the line reads naturally ("540 W", "10 panels"). Text values pass through as-is.
function panelWatt(w) {
  if (w == null || w === '') return ''
  const str = String(w).trim()
  return /^\d+(\.\d+)?$/.test(str) ? `${str} W` : str
}

function panelCount(n) {
  if (n == null || n === '') return ''
  const str = String(n).trim()
  if (!/^\d+$/.test(str)) return str
  return `${str} ${str === '1' ? 'panel' : 'panels'}`
}

// One line: "Inverter: Growatt · 5 kW | Panels: Waaree · 540 W · 10 panels".
// A side with no data is left out; the whole line is hidden if both are empty.
// "Missing (3): Pin Code, Application No, City" — the customer details still
// blank (the server's list of fields every customer should have).
function MissingLine({ customer: c, labelOf, onFill }) {
  const missing = c.missing_fields || []
  if (!missing.length) return null
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-amber-700 dark:text-amber-300">
      <span>
        Missing ({missing.length}): <span className="font-medium">{missing.map(labelOf).join(', ')}</span>
      </span>
      {onFill && (
        <button
          type="button"
          onClick={() => onFill(c)}
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 hover:bg-amber-100 dark:bg-amber-500/10 dark:text-amber-200 dark:border-amber-500/30 dark:hover:bg-amber-500/20"
        >
          <PencilLine className="w-3 h-3" />
          Fill in
        </button>
      )}
    </p>
  )
}

function EquipmentLine({ customer: c }) {
  const inverter = [c.INVERTER_MAKE, fmtKw(c.INVERTER_CAPACITY)].filter(Boolean).join(' · ')
  const panels = [c.PANEL_COMPANY, panelWatt(c.PANEL_WATT), panelCount(c.NO_OF_PANEL)].filter(Boolean).join(' · ')
  if (!inverter && !panels) return null
  return (
    <p className="flex flex-wrap items-center gap-x-2">
      {inverter && (
        <span>Inverter: <span className="text-gray-600 dark:text-gray-300">{inverter}</span></span>
      )}
      {inverter && panels && <span aria-hidden="true" className="text-gray-300 dark:text-gray-600">|</span>}
      {panels && (
        <span>Panels: <span className="text-gray-600 dark:text-gray-300">{panels}</span></span>
      )}
    </p>
  )
}

// "Payment: ₹20,000 of ₹1,00,000 · ₹80,000 remaining" (or "Fully paid").
// Without a system cost there's no total to compare against, so only the
// received amount is shown with a hint that the total is missing.
// With `showGap` (the "money ahead of work" sort) it also shows the numbers
// that sort is based on, e.g. "50% paid · 0% done · +50".
function PaymentLine({ customer: c, showGap }) {
  const received = c.received_payment || 0
  const total = c.total_payment || 0
  const paidPct = Math.round(c.paid_percent || 0)
  const workPct = c.total ? Math.round((c.done_count / c.total) * 100) : 0
  const gap = paidPct - workPct
  return (
    <p className="flex flex-wrap items-center gap-x-1">
      <span>
      Payment:{' '}
      <span className="font-medium text-gray-700 dark:text-gray-200">{fmtINR(received)}</span>
      {total > 0 ? (
        <>
          {' '}of <span className="font-medium text-gray-700 dark:text-gray-200">{fmtINR(total)}</span>
          {' · '}
          {c.remaining_payment > 0 ? (
            <span className="font-medium text-amber-600 dark:text-amber-400">{fmtINR(c.remaining_payment)} remaining</span>
          ) : (
            <span className="font-medium text-emerald-600 dark:text-emerald-400">Fully paid</span>
          )}
        </>
      ) : (
        <> received · <span className="italic">total not set</span></>
      )}
      </span>
      {showGap && (
        <span
          title="Paid % minus work-done %"
          className={`ml-1 px-1.5 py-px rounded-md text-[11px] font-medium ${
            gap > 0
              ? 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300'
              : 'bg-gray-100 text-gray-500 dark:bg-white/5 dark:text-gray-400'
          }`}
        >
          {paidPct}% paid · {workPct}% done · {gap > 0 ? '+' : ''}{gap}
        </span>
      )}
    </p>
  )
}

export default function InstallationsPage() {
  const [rows, setRows] = useState([])
  // Rows matching every filter (all pages) — drives the pager.
  const [total, setTotal] = useState(0)
  const [page, setPage] = useState(1)
  const [printing, setPrinting] = useState(false)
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
  const [doneStep, setDoneStep] = useState('')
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
  // [{key, label}] — the fields every customer should have (from the server).
  const [expectedFields, setExpectedFields] = useState([])
  // The customer whose details are open for filling in (full record).
  const [editCustomer, setEditCustomer] = useState(null)
  const [openingEdit, setOpeningEdit] = useState(false)
  const [savedSort, setSortBy] = useState(loadSort)
  const { values: catalogValues } = useCatalog()
  // Inventory (stock levels + editing) is admin-only; installers see just the list.
  const { can } = useAuth()
  // Payments (amounts, the ₹ circle, payment filter, money sort) are admin-only.
  const canPayments = can(PERM.PAYMENTS_MANAGE)
  // A remembered money sort from an admin session falls back for everyone else.
  const sortBy = !canPayments && savedSort === 'money_ahead' ? 'progress' : savedSort
  const showInventory = can(PERM.INVENTORY_MANAGE)
  // Printing the report is admin-only too.
  const canPrint = can(PERM.INSTALLATIONS_PRINT)
  // On hold: only admins move customers there (in Manage) and see that list.
  const canHold = can(PERM.CUSTOMERS_HOLD)
  // "Fill in" opens the customer form — only for users who may edit customers.
  const canEditCustomers = can(PERM.CUSTOMERS_UPDATE)
  // True from the start so the first paint shows the spinner, not the empty state.
  const [loading, setLoading] = useState(true)
  const [manageCustomer, setManageCustomer] = useState(null)
  // Bumped whenever an installation change is saved, so the inventory sidebar
  // refetches (a completed step moves a unit from "required" to "in stock used").
  const [inventoryRefresh, setInventoryRefresh] = useState(0)

  useEffect(() => {
    if (search === debouncedSearch) return
    // A new search shows its first page.
    const t = setTimeout(() => {
      setDebouncedSearch(search)
      setPage(1)
    }, 350)
    return () => clearTimeout(t)
  }, [search, debouncedSearch])

  // The filters as API params — shared by the page fetch and Print.
  const filterParams = useCallback(() => ({
    search: debouncedSearch,
    status: statusFilter,
    pending_step: pendingStep,
    done_step: doneStep,
    payment: canPayments ? paymentFilter : '',
    dealer: dealerFilter,
    category: searching || (!canHold && categoryFilter === 'on_hold') ? '' : categoryFilter,
    date_from: dateFrom,
    date_to: dateTo,
    missing: missingFilter,
    sort: sortBy,
  }), [debouncedSearch, statusFilter, pendingStep, doneStep, paymentFilter, dealerFilter, categoryFilter,
    searching, dateFrom, dateTo, missingFilter, sortBy, canPayments, canHold])

  // Only the newest request may update the list (an older, slower response
  // must not overwrite it).
  const requestIdRef = useRef(0)

  // The summary counts follow every filter except status (the cards split the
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
        ...params, page, limit: PAGE_SIZE, summary: wantSummary, meta: !metaLoadedRef.current,
      })
      if (id !== requestIdRef.current) return
      const { data, total: count, summary: sum, steps, expected_fields: fields } = res.data
      // The current page can empty out (e.g. after Manage moves a customer to
      // another status under an active filter) — step back to the last page.
      const lastPage = Math.max(1, Math.ceil(count / PAGE_SIZE))
      if (page > lastPage) {
        setPage(lastPage)
        return
      }
      setRows(data)
      setTotal(count)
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
  }, [filterParams, page])

  useEffect(() => {
    fetchData()
  }, [fetchData])

  const totalPages = Math.ceil(total / PAGE_SIZE)

  // Rows carry each step's key / status / date / who; the label and short code
  // come from the step list (sent once).
  const stepByKey = useMemo(() => new Map(stepDefs.map((s) => [s.key, s])), [stepDefs])

  const fieldLabel = useCallback(
    (key) => expectedFields.find((f) => f.key === key)?.label || key,
    [expectedFields],
  )

  // Load the full customer record and open the customer form to fill the gaps.
  async function openFill(row) {
    if (openingEdit) return
    setOpeningEdit(true)
    try {
      const res = await getCustomer(row.id)
      setEditCustomer(res.data.data)
    } catch {
      toast.error('Could not open this customer')
    } finally {
      setOpeningEdit(false)
    }
  }

  const stepLabel = useCallback(
    (key) => (key ? stepDefs.find((s) => s.key === key)?.label || key : ''),
    [stepDefs],
  )

  // Every filter in use, for the "Filters applied" row and the printout.
  // `clear` removes that one filter.
  const activeFilters = useMemo(() => {
    const list = [
      { label: 'Search', value: debouncedSearch.trim(), clear: () => { setSearch(''); setDebouncedSearch('') } },
      { label: 'Customers', value: searching ? '' : { new: 'New', old: 'Old', on_hold: 'On hold' }[categoryFilter] || '',
        clear: () => setCategoryFilter('') },
      { label: 'Dealer', value: dealerFilter, clear: () => setDealerFilter('') },
      { label: 'Status', value: STATUS_LABEL[statusFilter] || '', clear: () => setStatusFilter('') },
      { label: 'Pending', value: stepLabel(pendingStep), clear: () => setPendingStep('') },
      { label: 'Done', value: stepLabel(doneStep), clear: () => setDoneStep('') },
      { label: 'Payment', value: canPayments ? PAYMENT_LABEL[paymentFilter] || '' : '', clear: () => setPaymentFilter('') },
      { label: 'Missing', value: missingFilter === 'any' ? 'Any detail' : missingFilter ? fieldLabel(missingFilter) : '',
        clear: () => setMissingFilter('') },
      { label: 'Portal date', value: dateFrom || dateTo
        ? `${dateFrom ? fmtDate(dateFrom) : '…'} to ${dateTo ? fmtDate(dateTo) : '…'}` : '',
        clear: () => { setDateFrom(''); setDateTo('') } },
    ]
    return list.filter((f) => f.value)
  }, [debouncedSearch, searching, categoryFilter, dealerFilter, statusFilter, pendingStep, doneStep,
    paymentFilter, canPayments, missingFilter, dateFrom, dateTo, stepLabel, fieldLabel])

  function clearFilter(f) {
    f.clear()
    setPage(1)
  }

  function clearAllFilters() {
    activeFilters.forEach((f) => f.clear())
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
      const ok = printInstallations(res.data.data, {
        win,
        filters: [
          ...activeFilters.map(({ label, value }) => ({ label, value })),
          { label: 'Sorted by', value: sortBy === 'progress' ? '' : SORT_LABEL[sortBy].replace('Sort: ', '') },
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

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-[#0e1512]">
      <div className="max-w-[88rem] mx-auto px-4 sm:px-6 lg:px-8 py-8">

        {/* Header */}
        <div className="flex items-center gap-4 mb-6">
          <div className="w-11 h-11 rounded-xl bg-[#1a3a2a] flex items-center justify-center shadow-sm">
            <Wrench className="w-5 h-5 text-white" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100">Installation Progress</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
              Track what's done and what's remaining for each customer
            </p>
          </div>
        </div>

        {/* Summary stats */}
        <div className="mb-6">
          <InstallationStats
            summary={summary}
            activeStatus={statusFilter}
            onSelect={(v) => { setStatusFilter(v); setPage(1) }}
            filtered={activeFilters.some((f) => f.label !== 'Status')}
          />
        </div>

        {/* Two-column: list (left) + inventory sidebar for admins (right on desktop, below on mobile) */}
        <div className="flex flex-col lg:flex-row gap-6">
        <div className="flex-1 min-w-0">

        {/* Filter bar */}
        <div className="flex flex-col sm:flex-row sm:flex-wrap gap-3 mb-5">
          <div className="relative flex-1 sm:min-w-[14rem]">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 dark:text-gray-500 pointer-events-none" />
            <input
              type="text"
              placeholder="Search all customers: name, phone, consumer no, subsidy no…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full pl-10 pr-4 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-800 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 dark:focus:ring-emerald-500/30 transition-all shadow-sm"
            />
          </div>
          <select
            value={searching ? '' : categoryFilter}
            onChange={changeFilter(setCategoryFilter)}
            disabled={searching}
            title={searching ? 'Searching looks at all customers' : undefined}
            aria-label="Old or new customers"
            className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
          >
            <option value="">All customers</option>
            <option value="new">New customers</option>
            <option value="old">Old customers</option>
            {canHold && <option value="on_hold">On hold</option>}
          </select>
          <select
            value={dealerFilter}
            onChange={changeFilter(setDealerFilter)}
            className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
          >
            <option value="">All dealers</option>
            {/* Hidden dealers too: older customers still carry them. */}
            {catalogValues('dealer', { includeInactive: true }).map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
          <select
            value={statusFilter}
            onChange={changeFilter(setStatusFilter)}
            className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
          >
            <option value="">All statuses</option>
            <option value="not_started">Not Started</option>
            <option value="in_progress">In Progress</option>
            <option value="completed">Completed</option>
          </select>
          <select
            value={pendingStep}
            onChange={changeFilter(setPendingStep)}
            className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
          >
            <option value="">Any pending step</option>
            {stepDefs.map((s) => (
              <option key={s.key} value={s.key}>Pending: {s.label}</option>
            ))}
          </select>
          <select
            value={doneStep}
            onChange={changeFilter(setDoneStep)}
            className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
          >
            <option value="">Any done step</option>
            {stepDefs.map((s) => (
              <option key={s.key} value={s.key}>Done: {s.label}</option>
            ))}
          </select>
          {canPayments && (
          <select
            value={paymentFilter}
            onChange={changeFilter(setPaymentFilter)}
            className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
          >
            <option value="">All payments</option>
            {Object.entries(PAYMENT_LABEL).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
          )}
          <select
            value={missingFilter}
            onChange={changeFilter(setMissingFilter)}
            title="Customers whose details are not filled in yet"
            aria-label="Missing customer details"
            className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
          >
            <option value="">All details</option>
            <option value="any">Missing: any detail</option>
            {expectedFields.map((f) => (
              <option key={f.key} value={f.key}>Missing: {f.label}</option>
            ))}
          </select>
          <div className="flex items-center gap-2" title="Date the application was made on the government portal">
            <span className="text-xs font-medium text-gray-500 dark:text-gray-400 whitespace-nowrap">Portal date</span>
            <input
              type="date"
              value={dateFrom}
              max={dateTo || undefined}
              onChange={changeFilter(setDateFrom)}
              aria-label="Portal date from"
              className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
            />
            <span className="text-xs text-gray-400">to</span>
            <input
              type="date"
              value={dateTo}
              min={dateFrom || undefined}
              onChange={changeFilter(setDateTo)}
              aria-label="Portal date to"
              className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
            />
            {(dateFrom || dateTo) && (
              <button
                type="button"
                onClick={() => { setDateFrom(''); setDateTo(''); setPage(1) }}
                className="text-xs text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100 underline"
              >
                Clear
              </button>
            )}
          </div>
          <select
            value={sortBy}
            onChange={(e) => { setSortBy(e.target.value); saveSort(e.target.value); setPage(1) }}
            title={SORT_HINT[sortBy]}
            className="px-3 py-2.5 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-700 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 shadow-sm"
          >
            {Object.entries(SORT_LABEL).filter(([value]) => canPayments || value !== 'money_ahead').map(([value, label]) => (
              <option key={value} value={value} title={SORT_HINT[value]}>{label}</option>
            ))}
          </select>
          {canPrint && (
            <button
              onClick={handlePrint}
              disabled={loading || printing || total === 0}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 bg-[#1a3a2a] text-white text-sm font-semibold rounded-xl hover:bg-[#2d5a3d] transition-colors shadow-sm disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0"
              title="Print the list shown below (filters applied)"
            >
              {printing ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
              <span className="hidden sm:inline">Print</span>
            </button>
          )}
        </div>

        {/* Filters applied + how many customers match them */}
        <div className="flex flex-wrap items-center gap-2 mb-4 text-sm" aria-live="polite">
          <span className="inline-flex items-center gap-1.5 font-medium text-gray-600 dark:text-gray-300">
            <Filter className="w-4 h-4" />
            {activeFilters.length
              ? `${activeFilters.length} filter${activeFilters.length === 1 ? '' : 's'} applied:`
              : 'No filters applied'}
          </span>
          {activeFilters.map((f) => (
            <span
              key={f.label}
              className="inline-flex items-center gap-1 pl-2.5 pr-1 py-0.5 rounded-full text-xs bg-[#1a3a2a]/5 text-[#1a3a2a] border border-[#1a3a2a]/15 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/20"
            >
              {f.label}: <span className="font-semibold">{f.value}</span>
              <button
                type="button"
                onClick={() => clearFilter(f)}
                aria-label={`Remove filter ${f.label}`}
                title="Remove this filter"
                className="p-0.5 rounded-full hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/20"
              >
                <X className="w-3 h-3" />
              </button>
            </span>
          ))}
          <span className="text-gray-400 dark:text-gray-500" aria-hidden="true">—</span>
          <span className="font-semibold text-gray-900 dark:text-gray-100 tabular-nums">
            {loading && rows.length === 0 ? '…' : total}
          </span>
          <span className="text-gray-500 dark:text-gray-400">
            customer{total === 1 ? '' : 's'} {activeFilters.length ? 'match' : 'in total'}
          </span>
          {activeFilters.length > 1 && (
            <button
              type="button"
              onClick={clearAllFilters}
              className="ml-1 text-xs text-gray-500 hover:text-gray-800 dark:text-gray-400 dark:hover:text-gray-100 underline"
            >
              Clear all
            </button>
          )}
        </div>

        {/* List */}
        <div className="bg-white dark:bg-[#16201b] rounded-2xl border border-gray-200 dark:border-white/10 overflow-hidden shadow-sm">
          {/* Full spinner only when there's nothing on screen yet; a background
              refetch (e.g. after a Manage save) keeps the rows visible, dimmed,
              so the scroll position survives it. */}
          {loading && rows.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-24 gap-3">
              <RefreshCw className="w-6 h-6 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
              <p className="text-sm text-gray-400 dark:text-gray-500">Loading…</p>
            </div>
          ) : rows.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-24">
              <div className="w-14 h-14 rounded-2xl bg-gray-100 dark:bg-white/5 flex items-center justify-center mb-4">
                <Wrench className="w-6 h-6 text-gray-400 dark:text-gray-500" />
              </div>
              <p className="text-gray-600 dark:text-gray-300 font-medium mb-1">No customers found</p>
              <p className="text-sm text-gray-400 dark:text-gray-500">Try adjusting the filters</p>
            </div>
          ) : (
            <ul className={`divide-y divide-gray-100 dark:divide-white/10 transition-opacity ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
              {rows.map((c) => {
                return (
                  <li key={c.id} className="px-4 sm:px-6 py-4">
                    <div className="flex items-center gap-4">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <p className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">
                            {c.CONSUMER_NAME || 'Unnamed'}
                          </p>
                          <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${STATUS_BADGE[c.overall_status]}`}>
                            {STATUS_LABEL[c.overall_status]}
                          </span>
                          {c.on_hold && (
                            <span
                              title={c.hold?.reason ? `On hold: ${c.hold.reason}` : 'On hold'}
                              className="text-xs font-medium px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 border border-sky-200 dark:bg-sky-500/10 dark:text-sky-300 dark:border-sky-500/20"
                            >
                              On hold
                            </span>
                          )}
                        </div>
                        {c.hold?.reason && (
                          <p className="mt-0.5 text-xs text-sky-700 dark:text-sky-300">Hold reason: {c.hold.reason}</p>
                        )}
                        <div className="mt-0.5 space-y-0.5 text-xs text-gray-500 dark:text-gray-400">
                          {c.DEALER_NAME && (
                            <p>Dealer: <span className="text-gray-600 dark:text-gray-300">{c.DEALER_NAME}</span></p>
                          )}
                          {c.SUBSIDY_APP_DATE && (
                            <p>Portal date: <span className="text-gray-600 dark:text-gray-300">{fmtDate(c.SUBSIDY_APP_DATE)}</span></p>
                          )}
                          <p>{[c.CONSUMER_NO, c.INSTALLATION_CITY, c.CONSUMER_PHONE].filter(Boolean).join(' · ') || '—'}</p>
                          <EquipmentLine customer={c} />
                          <MissingLine customer={c} labelOf={fieldLabel} onFill={canEditCustomers ? openFill : null} />
                          {canPayments && <PaymentLine customer={c} showGap={sortBy === 'money_ahead'} />}
                        </div>

                        {/* At-a-glance status circles — red = pending, green = done */}
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {orderedCircleSteps(c.steps.map((s) => ({ ...stepByKey.get(s.key), ...s }))).map((s) => {
                            const done = s.status === 'done'
                            const tip = done
                              ? `${s.label} — Done${[s.completed_date, s.performed_by].filter(Boolean).length ? ' (' + [s.completed_date, s.performed_by].filter(Boolean).join(' · ') + ')' : ''}`
                              : `${s.label} — Pending`
                            return (
                              <span
                                key={s.key}
                                title={tip}
                                className={`inline-flex items-center justify-center min-w-[1.4rem] h-5 px-1 rounded-full text-[10px] font-bold leading-none cursor-default select-none transition-colors ${
                                  done
                                    ? 'bg-emerald-100 text-emerald-700 border border-emerald-300 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/30'
                                    : 'bg-red-100 text-red-600 border border-red-200 dark:bg-red-500/10 dark:text-red-400 dark:border-red-500/20'
                                }`}
                              >
                                {s.short || s.label?.slice(0, 2)}
                              </span>
                            )
                          })}
                          {canPayments && <PaymentCircle customer={c} />}
                        </div>
                      </div>

                      {/* Steps done, with Manage underneath */}
                      <div className="flex flex-col items-center gap-2 flex-shrink-0">
                        <span className="text-lg font-semibold text-gray-700 dark:text-gray-200 tabular-nums">
                          {c.done_count}/{c.total}
                        </span>
                        <button
                          onClick={() => setManageCustomer(c)}
                          className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] transition-colors"
                        >
                          <Settings2 className="w-4 h-4" />
                          Manage
                        </button>
                      </div>
                    </div>

                  </li>
                )
              })}
            </ul>
          )}
        </div>

        {/* Pagination — same as the Customers page */}
        {totalPages > 1 && (
          <div className="flex items-center justify-between mt-4">
            <p className="text-sm text-gray-500 dark:text-gray-400">
              Page <span className="font-medium text-gray-700 dark:text-gray-200">{page}</span> of{' '}
              <span className="font-medium text-gray-700 dark:text-gray-200">{totalPages}</span>
            </p>
            <div className="flex gap-2">
              <button
                disabled={page === 1 || loading}
                onClick={() => setPage(p => p - 1)}
                className="px-4 py-2 text-sm font-medium border border-gray-200 dark:border-white/10 rounded-xl bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200 disabled:opacity-40 hover:border-[#1a3a2a] hover:text-[#1a3a2a] dark:hover:border-emerald-500/50 dark:hover:text-emerald-400 transition-colors"
              >
                Previous
              </button>
              <button
                disabled={page === totalPages || loading}
                onClick={() => setPage(p => p + 1)}
                className="px-4 py-2 text-sm font-medium border border-gray-200 dark:border-white/10 rounded-xl bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200 disabled:opacity-40 hover:border-[#1a3a2a] hover:text-[#1a3a2a] dark:hover:border-emerald-500/50 dark:hover:text-emerald-400 transition-colors"
              >
                Next
              </button>
            </div>
          </div>
        )}

        </div>{/* /list column */}

        {/* Inventory sidebar (admin only) — sticky on desktop (scrolls inside
            itself when taller than the screen), stacked below on mobile */}
        {showInventory && (
          <aside className="lg:w-80 xl:w-96 flex-shrink-0">
            <div className="lg:sticky lg:top-8 lg:max-h-[calc(100vh-4rem)] lg:overflow-y-auto space-y-4">
              <InventorySidebar refreshSignal={inventoryRefresh} onOpenCustomer={setManageCustomer} />
            </div>
          </aside>
        )}
        </div>{/* /two-column */}
      </div>

      {editCustomer && (
        <CustomerModal
          customer={editCustomer}
          onClose={() => setEditCustomer(null)}
          onSaved={() => { setEditCustomer(null); fetchData({ fresh: true }); setInventoryRefresh((n) => n + 1) }}
        />
      )}

      {manageCustomer && (
        <InstallationModal
          customer={manageCustomer}
          canPayments={canPayments}
          canHold={canHold}
          onClose={() => setManageCustomer(null)}
          onChanged={() => { fetchData({ fresh: true }); setInventoryRefresh((n) => n + 1) }}
        />
      )}

    </div>
  )
}
