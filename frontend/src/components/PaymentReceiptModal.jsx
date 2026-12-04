import { useState, useEffect, useRef, useCallback } from 'react'
import { X, Search, Receipt, Loader2, ArrowLeft, ExternalLink } from 'lucide-react'
import toast from 'react-hot-toast'
import { getReceiptCustomers } from '../api/payments'
import { getInstallation } from '../api/installations'
import { fmtINR as fmtINRBlank, fmtDate, fmtLocalDay } from '../utils/format'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import PaymentCard from './PaymentCard'
import InstallationModal from './InstallationModal'
import { useConfirm } from '../utils/useConfirm'

const fmtINR = (n) => fmtINRBlank(n || 0)

// Quick filters — values match the server's `filter` (routers/payments.py).
const FILTERS = [
  { value: 'all', label: 'All' },
  { value: 'due', label: 'Balance due' },
  { value: 'unsent', label: 'Receipt not sent' },
  { value: 'paid', label: 'Fully paid' },
]

const GROUP_BADGE = {
  old: { label: 'Old', cls: 'bg-gray-100 text-gray-600 dark:bg-white/10 dark:text-gray-300' },
  on_hold: { label: 'On hold', cls: 'bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300' },
}

function receiptLabel(lp) {
  if (!lp) return { text: 'No payment yet', cls: 'text-gray-400 dark:text-gray-500' }
  if (lp.sent_at) return { text: `✓ Sent ${fmtLocalDay(lp.sent_at)}`, cls: 'text-emerald-600 dark:text-emerald-400' }
  if (lp.printed_at) return { text: `✓ Printed ${fmtLocalDay(lp.printed_at)}`, cls: 'text-emerald-600 dark:text-emerald-400' }
  return { text: 'Receipt not sent', cls: 'text-amber-600 dark:text-amber-400 font-semibold' }
}

// The Dashboard's Payment Receipt window (admin only — payments:manage): find a
// customer, add a payment and send or print its receipt without opening
// Installations. Lists new customers not on hold, latest payment first; a
// search looks at everyone. The right side is the same Payment card as
// Installations → Manage (components/PaymentCard.jsx).
export default function PaymentReceiptModal({ onClose }) {
  const { can } = useAuth()
  const [search, setSearch] = useState('')
  const [debounced, setDebounced] = useState('')
  const [filter, setFilter] = useState('all')
  const [list, setList] = useState({ customers: [], total: 0, counts: {} })
  const [loading, setLoading] = useState(true)
  const [selected, setSelected] = useState(null)      // list row
  const [detail, setDetail] = useState(null)          // GET /installations/{id} for the Payment card
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [showInstallation, setShowInstallation] = useState(false)
  const requestRef = useRef(0)
  const [payDirty, setPayDirty] = useState(false)  // the Payment card has unsaved edits
  const [confirm, confirmDialog] = useConfirm()

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim()), 300)
    return () => clearTimeout(t)
  }, [search])

  // Only the newest request may update the list.
  const loadList = useCallback(async () => {
    const id = ++requestRef.current
    setLoading(true)
    try {
      const res = await getReceiptCustomers({ search: debounced, filter })
      if (id === requestRef.current) setList(res.data.data)
    } catch {
      if (id === requestRef.current) toast.error("Couldn't load customers")
    } finally {
      if (id === requestRef.current) setLoading(false)
    }
  }, [debounced, filter])

  useEffect(() => { loadList() }, [loadList])

  const loadDetail = useCallback(async (row) => {
    setLoadingDetail(true)
    try {
      const res = await getInstallation(row.id)
      setDetail(res.data.data)
    } catch {
      toast.error("Couldn't load this customer's payments")
      setSelected(null)
    } finally {
      setLoadingDetail(false)
    }
  }, [])

  // Leaving the open customer (closing, picking another, Back) asks first
  // when its Payment card has unsaved edits. Resolves true to go ahead.
  async function mayLeave() {
    if (!payDirty) return true
    const ok = await confirm({
      title: 'Discard unsaved payment changes?',
      tone: 'danger',
      confirmLabel: 'Discard changes',
      cancelLabel: 'Keep editing',
      body: <p>The payment changes for <b>{selected?.name}</b> are not saved yet. Choose Keep editing and press Save to keep them.</p>,
    })
    if (ok) setPayDirty(false)
    return ok
  }

  async function close() {
    if (await mayLeave()) onClose()
  }

  async function pick(row) {
    if (row.id === selected?.id) return
    if (!(await mayLeave())) return
    setSelected(row)
    setDetail(null)
    loadDetail(row)
  }

  // Close on Escape (unless a window on top of this one is open).
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !showInstallation) closeRef.current() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [showInstallation])
  const closeRef = useRef(close)
  closeRef.current = close

  const sel = (selected && list.customers.find((c) => c.id === selected.id)) || selected
  const customer = sel && { id: sel.id, CONSUMER_NAME: sel.name, CONSUMER_PHONE: sel.phone }
  // The tiles follow the Payment card's latest save; the list row until it loads.
  const total = detail ? (detail.total_payment || null) : sel?.total
  const received = detail ? (detail.received_payment || 0) : sel?.received
  const balance = total ? Math.max(total - received, 0) : null

  // After a save: refresh the tiles from the server's answer, and the list.
  function onPaymentChange(d) {
    const keep = {}
    for (const k of ['total_payment', 'received_payment', 'remaining_payment', 'received_payments', 'DEALER_NAME']) {
      if (d?.[k] !== undefined) keep[k] = d[k]
    }
    setDetail((prev) => (prev ? { ...prev, ...keep } : prev))
    loadList()
  }

  return (
    <>
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-0 sm:p-4" onClick={close}>
      <div
        role="dialog"
        aria-label="Payment receipts"
        className="bg-white dark:bg-[#16201b] sm:rounded-2xl shadow-xl w-full max-w-5xl h-full sm:h-[88vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center gap-3 px-5 py-4 bg-[#1a3a2a] text-white flex-shrink-0">
          <div className="w-9 h-9 rounded-xl bg-white/15 flex items-center justify-center flex-shrink-0">
            <Receipt className="w-4 h-4" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="font-semibold">Payment Receipts</h2>
            <p className="text-xs text-white/70 truncate">New customers only · search looks at everyone</p>
          </div>
          <button onClick={close} aria-label="Close" className="p-2 rounded-xl bg-white/10 hover:bg-white/20 transition-colors">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="flex-1 flex min-h-0">
          {/* Left: find the customer (hidden on a phone while one is open) */}
          <div className={`${sel ? 'hidden md:flex' : 'flex'} w-full md:w-[400px] flex-shrink-0 flex-col min-h-0 border-r border-gray-100 dark:border-white/10`}>
            <div className="p-4 space-y-3 border-b border-gray-100 dark:border-white/10">
              <label className="flex items-center gap-2 px-3 py-2.5 rounded-xl border border-gray-200 dark:border-white/10 bg-white dark:bg-[#0e1512] focus-within:ring-2 focus-within:ring-[#1a3a2a]/30">
                <Search className="w-4 h-4 text-gray-400 flex-shrink-0" />
                <input
                  autoFocus
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Search name, phone, consumer no…"
                  aria-label="Search customers"
                  className="w-full bg-transparent text-sm text-gray-800 dark:text-gray-100 placeholder-gray-400 focus:outline-none"
                />
                {search && (
                  <button onClick={() => setSearch('')} aria-label="Clear search" className="p-0.5 text-gray-400 hover:text-gray-600">
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </label>
              <div className="flex flex-wrap gap-1.5">
                {FILTERS.map((f) => {
                  const on = filter === f.value
                  const n = list.counts?.[f.value]
                  return (
                    <button
                      key={f.value}
                      onClick={() => setFilter(f.value)}
                      className={`px-3 py-1 rounded-full border text-xs font-medium transition-colors ${on ? 'border-[#1a3a2a] bg-[#1a3a2a] text-white dark:border-emerald-500/40 dark:bg-emerald-500/20 dark:text-emerald-200' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-50 dark:border-white/10 dark:bg-transparent dark:text-gray-300 dark:hover:bg-white/5'}`}
                    >
                      {f.label}{n != null && <span className={on ? 'text-white/70' : 'text-gray-400'}> {n}</span>}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto">
              {loading && list.customers.length === 0 ? (
                <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-gray-400" /></div>
              ) : list.customers.length === 0 ? (
                <p className="px-4 py-10 text-center text-sm text-gray-400">
                  {debounced ? 'No customer matches this search.' : 'No customers here.'}
                </p>
              ) : (
                <ul>
                  {list.customers.map((c) => {
                    const lp = c.last_payment
                    const rl = receiptLabel(lp)
                    const active = sel?.id === c.id
                    const badge = GROUP_BADGE[c.group]
                    return (
                      <li key={c.id}>
                        <button
                          onClick={() => pick(c)}
                          className={`w-full text-left px-4 py-3 border-b border-gray-100 dark:border-white/5 transition-colors ${active ? 'bg-[#1a3a2a]/10 dark:bg-emerald-500/10 shadow-[inset_3px_0_0_#1a3a2a]' : 'hover:bg-gray-50 dark:hover:bg-white/5'}`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <span className="text-sm font-semibold text-gray-900 dark:text-gray-100 truncate">
                              {c.name || '—'}
                              {badge && <span className={`ml-1.5 align-middle text-[10px] font-semibold px-1.5 py-0.5 rounded ${badge.cls}`}>{badge.label}</span>}
                            </span>
                            <span className={`text-xs font-semibold flex-shrink-0 ${c.balance == null ? 'text-gray-400' : c.balance > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-600 dark:text-emerald-400'}`}>
                              {c.balance == null ? 'No cost set' : c.balance > 0 ? `${fmtINR(c.balance)} due` : 'Fully paid'}
                            </span>
                          </div>
                          <p className="text-xs text-gray-500 dark:text-gray-400 truncate mt-0.5">
                            {[c.phone, c.dealer, c.kw != null && `${c.kw} kW`].filter(Boolean).join(' · ')}
                          </p>
                          <p className="text-xs text-gray-500 dark:text-gray-400 truncate mt-0.5">
                            {lp && <>Last: {fmtINR(lp.amount)}{lp.date && ` · ${fmtDate(lp.date)}`} · </>}
                            <span className={rl.cls}>{rl.text}</span>
                          </p>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
              {list.total > list.customers.length && (
                <p className="px-4 py-3 text-xs text-center text-gray-400">
                  Showing {list.customers.length} of {list.total} — search to find others.
                </p>
              )}
            </div>
          </div>

          {/* Right: the selected customer's payments */}
          <div className={`${sel ? 'flex' : 'hidden md:flex'} flex-1 min-w-0 flex-col overflow-y-auto`}>
            {!sel ? (
              <div className="m-auto text-center px-6">
                <Receipt className="w-8 h-8 mx-auto text-gray-300 dark:text-gray-600" />
                <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">Pick a customer to add a payment or send a receipt.</p>
              </div>
            ) : (
              <div className="p-4 sm:p-6 space-y-4">
                <div className="flex items-start gap-3">
                  <button onClick={async () => { if (await mayLeave()) setSelected(null) }} aria-label="Back to the list" className="md:hidden p-1.5 -ml-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10">
                    <ArrowLeft className="w-4 h-4" />
                  </button>
                  <div className="flex-1 min-w-0">
                    <h3 className="text-lg font-semibold text-gray-900 dark:text-gray-100 truncate">{sel.name}</h3>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                      {[sel.phone, sel.consumer_no && `Consumer no ${sel.consumer_no}`, sel.dealer].filter(Boolean).join(' · ')}
                    </p>
                  </div>
                  {can(PERM.INSTALLATIONS_READ) && (
                    <button
                      onClick={() => setShowInstallation(true)}
                      className="inline-flex items-center gap-1 text-sm font-medium text-[#1a3a2a] dark:text-emerald-400 hover:underline flex-shrink-0"
                    >
                      Open installation <ExternalLink className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2">
                  {[
                    ['Total (System Cost)', total == null ? '—' : fmtINR(total), 'text-gray-900 dark:text-gray-100'],
                    ['Received', fmtINR(received), 'text-emerald-700 dark:text-emerald-400'],
                    ['Balance', balance == null ? '—' : balance > 0 ? fmtINR(balance) : 'Fully paid',
                      balance > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-emerald-700 dark:text-emerald-400'],
                  ].map(([label, value, cls]) => (
                    <div key={label} className="rounded-xl border border-gray-200 dark:border-white/10 px-3 py-2.5">
                      <p className="text-[11px] text-gray-500 dark:text-gray-400">{label}</p>
                      <p className={`text-base sm:text-lg font-bold tabular-nums ${cls}`}>{value}</p>
                    </div>
                  ))}
                </div>

                {loadingDetail || !detail ? (
                  <div className="flex justify-center py-10"><Loader2 className="w-5 h-5 animate-spin text-gray-400" /></div>
                ) : (
                  <PaymentCard
                    key={sel.id}
                    customer={customer}
                    initial={detail}
                    onChange={onPaymentChange}
                    onDirtyChange={setPayDirty}
                  />
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
    {showInstallation && sel && (
      <InstallationModal
        customer={customer}
        canPayments
        canHold={can(PERM.CUSTOMERS_HOLD)}
        onClose={() => setShowInstallation(false)}
        onChanged={() => { loadList(); loadDetail(sel) }}
      />
    )}
    {confirmDialog}
    </>
  )
}
