import { useState, useEffect, useCallback, useRef } from 'react'
import { useSearchParams } from 'react-router-dom'
import { UserPlus, Search, RefreshCw, Users, ListPlus, X, ChevronLeft, ChevronRight, CalendarDays } from 'lucide-react'
import { getCustomers } from '../api/customers'
import CustomerModal from '../components/CustomerModal'
import InstallationModal from '../components/InstallationModal'
import CustomerTable from '../components/CustomerTable'
import CatalogModal from '../components/CatalogModal'
import toast from 'react-hot-toast'
import { useAuth } from '../context/AuthContext'
import { PERM, canWorkAnywhere, isDealerScoped } from '../utils/access'
import { PORTAL_FILTER_LABEL } from '../utils/portal'

// Sort options — values match the server's `sort` param (customers router).
// Portal date = SUBSIDY_APP_DATE (the default; customers without one go last).
// Registered date = portal date, else application date, else the day added.
const SORTS = {
  portal_date_desc: 'Portal date (latest)',
  portal_date_asc: 'Portal date (oldest)',
  registered_desc: 'Registered date (latest)',
  registered_asc: 'Registered date (earliest)',
  newest: 'Newest added',
  oldest: 'Oldest added',
  name: 'Name A–Z',
  cost_desc: 'System cost (highest)',
  cost_asc: 'System cost (lowest)',
  capacity_desc: 'Solar capacity (largest)',
}
const DEFAULT_SORT = 'portal_date_desc'

// The lists, as tabs. '' = all. New and Old leave on-hold customers out, like
// Installations; On hold is admin-only. A search looks at everyone.
const TABS = [
  { key: 'new', label: 'New' },
  { key: 'old', label: 'Old' },
  { key: 'on_hold', label: 'On hold', hold: true },
  { key: '', label: 'All' },
]

const PAGE_SIZES = [10, 20, 50]

// Remembered per browser; storage can be unavailable (private window).
// v2: everyone starts on the registered date once (the old default was Newest
// added, and the application / portal date sorts were replaced by it).
// v3: everyone starts on the portal date (latest first) once.
const SORT_STORAGE_KEY = 'customers.sort.v3'
const LIMIT_STORAGE_KEY = 'customers.limit'
function load(key, ok, fallback) {
  try {
    const v = localStorage.getItem(key)
    return v !== null && ok(v) ? v : fallback
  } catch {
    return fallback
  }
}
function save(key, v) {
  try { localStorage.setItem(key, String(v)) } catch { /* ignore */ }
}

const control = 'h-9 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-lg text-[13px] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'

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

export default function CustomersPage() {
  const { can, user } = useAuth()
  // Admin: Manage (steps, payments, assigning workers, hold) right from this list.
  const workAnywhere = canWorkAnywhere(user)
  const [manageCustomer, setManageCustomer] = useState(null)
  const canCreate = can(PERM.CUSTOMERS_CREATE)
  const canHold = can(PERM.CUSTOMERS_HOLD)   // the On hold list is admin-only
  const canManageCatalog = can(PERM.CATALOG_MANAGE)
  const [showCatalog, setShowCatalog] = useState(false)
  // Data-entry users only ever receive their own customers from the API —
  // unless they also work on installations (see customer_scope).
  const dealerOnly = isDealerScoped(user)
  const ownOnly = !dealerOnly && !can(PERM.CUSTOMERS_READ_ALL) && !can(PERM.INSTALLATIONS_READ)
  const tabs = TABS.filter((t) => !t.hold || canHold)
  const [customers, setCustomers] = useState([])
  const [total, setTotal] = useState(0)
  // How many customers each tab holds (asked once, and again after an add or delete).
  const [tabCounts, setTabCounts] = useState({})
  const [search, setSearch] = useState('')
  // Debounced copy of `search` — the input updates `search` on every keystroke,
  // but we only hit the backend (an unindexed regex scan) once typing settles.
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const searching = debouncedSearch.trim() !== ''
  const [page, setPage] = useState(1)
  const [sort, setSort] = useState(() => load(SORT_STORAGE_KEY, (v) => SORTS[v], DEFAULT_SORT))
  const [limit, setLimit] = useState(() => Number(load(LIMIT_STORAGE_KEY, (v) => PAGE_SIZES.includes(Number(v)), 20)))
  const [category, setCategory] = useState('new')
  // Portal application date range (YYYY-MM-DD), '' = open.
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo, setDateTo] = useState('')
  // '' = everyone, 'found' / 'missing' = on / not on the portal list (PortalBadge).
  const [portal, setPortal] = useState('')
  // True from the start so the first paint shows the spinner, not the empty state.
  const [loading, setLoading] = useState(true)
  const [showModal, setShowModal] = useState(false)
  const [editCustomer, setEditCustomer] = useState(null)

  // Applying a search and resetting to page 1 happen together, so a search
  // typed on page 3 fetches once (page 1), not twice (page 3, then page 1).
  useEffect(() => {
    if (search === debouncedSearch) return
    const t = setTimeout(() => {
      setDebouncedSearch(search)
      setPage(1)
    }, 350)
    return () => clearTimeout(t)
  }, [search, debouncedSearch])

  // Only the newest request may update the list (an older, slower response
  // must not overwrite it).
  const requestIdRef = useRef(0)

  // The full list fetch. Only for things that change which rows are on the
  // page or the total: page/search changes, adding and deleting a customer.
  // A change to one customer updates that row in place instead (see below).
  const fetchCustomers = useCallback(async () => {
    const id = ++requestIdRef.current
    setLoading(true)
    try {
      const res = await getCustomers({
        search: debouncedSearch, page, limit, sort,
        category: searching ? '' : category, date_from: dateFrom, date_to: dateTo, portal,
      })
      if (id !== requestIdRef.current) return
      const count = res.data.total
      // A delete can empty the last page — step back instead of showing nothing.
      const lastPage = Math.max(1, Math.ceil(count / limit))
      if (page > lastPage) {
        setPage(lastPage)
        return
      }
      setCustomers(res.data.data)
      setTotal(count)
    } catch {
      if (id === requestIdRef.current) toast.error('Failed to load customers')
    } finally {
      if (id === requestIdRef.current) setLoading(false)
    }
  }, [debouncedSearch, page, limit, sort, category, searching, dateFrom, dateTo, portal])

  useEffect(() => {
    fetchCustomers()
  }, [fetchCustomers])

  // Tab counts: one tiny request per tab (a single row each; only the total is used).
  const tabKeys = tabs.map((t) => t.key).join(',')
  const fetchTabCounts = useCallback(() => {
    tabKeys.split(',').forEach((key) => {
      getCustomers({ page: 1, limit: 1, category: key })
        .then((res) => setTabCounts((c) => ({ ...c, [key]: res.data.total })))
        .catch(() => {})
    })
  }, [tabKeys])
  useEffect(() => { fetchTabCounts() }, [fetchTabCounts])

  // Adding or deleting a customer changes the counts as well as the list.
  const refreshAll = useCallback(() => {
    fetchCustomers()
    fetchTabCounts()
  }, [fetchCustomers, fetchTabCounts])

  // Replace one row with the customer as the server returned it.
  const replaceRow = useCallback((updated) => {
    setCustomers(prev => prev.map(c => (c.id === updated.id ? updated : c)))
  }, [])

  // Merge a few known fields into one row (e.g. doc_status after generation).
  const patchRow = useCallback((id, fields) => {
    setCustomers(prev => prev.map(c => (c.id === id ? { ...c, ...fields } : c)))
  }, [])

  function openAdd() {
    setEditCustomer(null)
    setShowModal(true)
  }

  // /customers?add=1 (the Dashboard's Add customer button) opens the add form once.
  const [searchParams, setSearchParams] = useSearchParams()
  useEffect(() => {
    if (searchParams.get('add') !== '1') return
    setSearchParams({}, { replace: true })
    if (canCreate) openAdd()
  }, [searchParams, setSearchParams, canCreate])

  function openEdit(customer) {
    setEditCustomer(customer)
    setShowModal(true)
  }

  function onSaved(saved) {
    setShowModal(false)
    // An edit returns the updated customer — swap it in, no refetch. A new
    // customer changes the total and page order, so that needs the list.
    if (editCustomer && saved) replaceRow(saved)
    else refreshAll()
  }

  const totalPages = Math.max(1, Math.ceil(total / limit))
  const first = total === 0 ? 0 : (page - 1) * limit + 1
  const lastShown = Math.min(total, page * limit)
  const hasDates = Boolean(dateFrom || dateTo)
  const tabLabel = tabs.find((t) => t.key === category)?.label || 'All'

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <div className="flex items-baseline gap-3 flex-1 min-w-[200px]">
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Customers</h1>
          <p className="text-[13px] text-gray-500 dark:text-gray-400 tabular-nums">
            {searching
              ? `${total} found in all customers`
              : `${total} ${tabLabel.toLowerCase()} ${total === 1 ? 'customer' : 'customers'}${ownOnly ? ' added by you' : ''}${dealerOnly ? (user?.dealer_name ? ` of ${user.dealer_name}` : ' added by you') : ''}${hasDates ? ' in these dates' : ''}${portal ? ` · ${PORTAL_FILTER_LABEL[portal].toLowerCase()}` : ''}`}
          </p>
        </div>
        {canManageCatalog && (
          <button
            onClick={() => setShowCatalog(true)}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors"
          >
            <ListPlus className="w-4 h-4" />
            Dropdown lists
          </button>
        )}
        {canCreate && (
          <button
            onClick={openAdd}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] transition-colors"
          >
            <UserPlus className="w-4 h-4" />
            Add customer
          </button>
        )}
      </div>

      <div className="bg-white dark:bg-[#16201b] rounded-xl border border-gray-200 dark:border-white/10 overflow-hidden">
        {/* Tabs + filters on one bar (they wrap on small screens) */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 sm:px-4 pt-1 pb-2 sm:py-0 border-b border-gray-200 dark:border-white/10">
          <div role="tablist" aria-label="Which customers" className="flex items-center -mb-px overflow-x-auto [scrollbar-width:none]">
            {tabs.map((t) => {
              const active = !searching && category === t.key
              return (
                <button
                  key={t.key || 'all'}
                  role="tab"
                  aria-selected={active}
                  disabled={searching}
                  title={searching ? 'Searching looks at all customers' : undefined}
                  onClick={() => { setCategory(t.key); setPage(1) }}
                  className={`flex items-center gap-2 h-11 px-3 border-b-2 text-[13px] font-semibold whitespace-nowrap transition-colors disabled:opacity-50 ${active
                    ? 'border-[#1a3a2a] dark:border-emerald-400 text-[#1a3a2a] dark:text-emerald-300'
                    : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100'}`}
                >
                  {t.label}
                  {tabCounts[t.key] !== undefined && (
                    <span className={`text-[11px] px-1.5 py-px rounded-full tabular-nums ${active
                      ? 'bg-[#1a3a2a] text-white dark:bg-emerald-400 dark:text-[#0f2419]'
                      : 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300'}`}>
                      {tabCounts[t.key]}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2 w-full xl:w-auto xl:flex-1 xl:justify-end pb-1 xl:py-2">
            <label className="relative flex-1 min-w-[200px] xl:max-w-sm">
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

            <div
              className={`${control} flex items-center gap-1.5 px-2.5 ${hasDates ? 'border-[#1a3a2a]/50 dark:border-emerald-500/50' : ''}`}
              title="Date the application was made on the government portal"
            >
              <CalendarDays className="w-4 h-4 text-gray-400 flex-shrink-0" />
              <span className="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">Portal</span>
              <input
                type="date"
                value={dateFrom}
                max={dateTo || undefined}
                onChange={(e) => { setDateFrom(e.target.value); setPage(1) }}
                aria-label="Portal date from"
                className="bg-transparent text-[13px] w-[7rem] focus:outline-none"
              />
              <span className="text-xs text-gray-400">–</span>
              <input
                type="date"
                value={dateTo}
                min={dateFrom || undefined}
                onChange={(e) => { setDateTo(e.target.value); setPage(1) }}
                aria-label="Portal date to"
                className="bg-transparent text-[13px] w-[7rem] focus:outline-none"
              />
              {hasDates && (
                <button
                  type="button"
                  onClick={() => { setDateFrom(''); setDateTo(''); setPage(1) }}
                  aria-label="Clear portal dates"
                  className="p-0.5 rounded text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>

            <label className="flex items-center" title="Is the customer's consumer number on the government portal's application list?">
              <span className="sr-only">In portal or missing</span>
              <select
                value={portal}
                onChange={(e) => { setPortal(e.target.value); setPage(1) }}
                className={`${control} pl-2.5 pr-7 ${portal ? 'border-[#1a3a2a]/50 dark:border-emerald-500/50' : ''}`}
              >
                <option value="">Portal: all</option>
                {Object.entries(PORTAL_FILTER_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>

            <label className="flex items-center">
              <span className="sr-only">Sort customers by</span>
              <select
                value={sort}
                onChange={(e) => { setSort(e.target.value); save(SORT_STORAGE_KEY, e.target.value); setPage(1) }}
                className={`${control} pl-2.5 pr-7`}
              >
                {Object.entries(SORTS).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </label>
          </div>
        </div>

        {/* Full spinner only when there's nothing on screen yet; a background
            refetch keeps the current rows visible (dimmed) so scroll position
            and open popups survive it. */}
        {loading && customers.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-24 gap-3">
            <RefreshCw className="w-6 h-6 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
            <p className="text-sm text-gray-400 dark:text-gray-500">Loading customers…</p>
          </div>
        ) : customers.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-20">
            <div className="w-12 h-12 rounded-xl bg-gray-100 dark:bg-white/5 flex items-center justify-center mb-3">
              <Users className="w-5 h-5 text-gray-400 dark:text-gray-500" />
            </div>
            <p className="text-gray-700 dark:text-gray-200 font-medium mb-1">No customers found</p>
            <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
              {search ? 'Try a different search' : hasDates ? 'Try other portal dates' : canCreate ? 'Add your first customer to get started' : 'Nothing here yet'}
            </p>
            {!search && canCreate && (
              <button
                onClick={openAdd}
                className="inline-flex items-center gap-1.5 h-9 px-3.5 bg-[#1a3a2a] text-white text-[13px] font-semibold rounded-lg hover:bg-[#2d5a3d] transition-colors"
              >
                <UserPlus className="w-4 h-4" />
                Add customer
              </button>
            )}
          </div>
        ) : (
          <div className={`transition-opacity ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
            <CustomerTable
              customers={customers}
              onEdit={openEdit}
              onManage={workAnywhere || dealerOnly ? setManageCustomer : undefined}
              manageViewOnly={dealerOnly}
              onRefresh={refreshAll}
              onRowReplace={replaceRow}
              onRowPatch={patchRow}
            />
          </div>
        )}

        {/* Footer: what's shown, rows per page, pages */}
        {total > 0 && (
          <div className="flex flex-wrap items-center gap-3 px-4 py-2.5 border-t border-gray-200 dark:border-white/10 text-[13px] text-gray-500 dark:text-gray-400">
            <span className="tabular-nums">Showing <b className="font-semibold text-gray-800 dark:text-gray-200">{first}–{lastShown}</b> of {total}</span>
            <label className="flex items-center gap-1.5">
              Rows
              <select
                value={limit}
                onChange={(e) => { const v = Number(e.target.value); setLimit(v); save(LIMIT_STORAGE_KEY, v); setPage(1) }}
                className={`${control} h-8 pl-2 pr-6`}
              >
                {PAGE_SIZES.map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            {totalPages > 1 && (
              <nav aria-label="Pages" className="ml-auto flex items-center gap-1">
                <button
                  disabled={page === 1}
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
                  disabled={page === totalPages}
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

      {showModal && (
        <CustomerModal
          customer={editCustomer}
          onClose={() => setShowModal(false)}
          onSaved={onSaved}
        />
      )}

      {manageCustomer && (
        <InstallationModal
          customer={manageCustomer}
          canPayments={can(PERM.PAYMENTS_RECORD) || can(PERM.PAYMENTS_VIEW)}
          readOnly={!can(PERM.INSTALLATIONS_WRITE)}
          canHold={canHold}
          onClose={() => setManageCustomer(null)}
          onChanged={() => refreshAll()}
        />
      )}

      {showCatalog && <CatalogModal onClose={() => setShowCatalog(false)} />}
    </div>
  )
}
