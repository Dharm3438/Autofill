import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X, RefreshCw, ChevronRight, Users } from 'lucide-react'
import toast from 'react-hot-toast'
import { getInventoryLineCustomers } from '../api/inventory'

const rupees = (n) => `₹${(n || 0).toLocaleString('en-IN')}`

// Side panel listing the customers behind one inventory line's Need, split into
// Urgent (paid ≥ the limit) and Not paid enough. Clicking a customer opens their
// installation (onOpenCustomer gets { id, CONSUMER_NAME }). Rendered into
// <body> (the sidebar is sticky, which would trap a fixed panel) at z-40 so the
// installation modal (z-50) opens on top and the panel is still there after.
export default function InventoryLineCustomers({ line, onClose, onOpenCustomer }) {
  const [data, setData] = useState(null)
  const [tab, setTab] = useState('urgent')
  const tabPicked = useRef(false)   // choose the starting tab once, not on every refresh

  useEffect(() => {
    let alive = true
    getInventoryLineCustomers({ category: line.category, company: line.company, spec: line.spec })
      .then((res) => {
        if (!alive) return
        const d = res.data.data
        setData(d)
        if (!tabPicked.current) {
          tabPicked.current = true
          setTab(d.customers.some((c) => c.urgent) ? 'urgent' : 'rest')
        }
      })
      .catch(() => { if (alive) { toast.error('Could not load customers'); onClose() } })
    return () => { alive = false }
  }, [line, onClose])

  const customers = data?.customers || []
  const urgent = customers.filter((c) => c.urgent)
  const rest = customers.filter((c) => !c.urgent)
  const shown = tab === 'urgent' ? urgent : rest
  const unit = line.category === 'panel' ? 'pcs' : (n) => (n === 1 ? 'inverter' : 'inverters')
  const qtyText = (n) => `${n} ${typeof unit === 'function' ? unit(n) : unit}`
  const limit = rupees(data?.urgent_min_received || 25000)

  const tabCls = (active, danger) =>
    `px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors ${
      active
        ? danger
          ? 'bg-red-50 dark:bg-red-500/10 border-red-200 dark:border-red-500/30 text-red-700 dark:text-red-300'
          : 'bg-gray-100 dark:bg-white/10 border-gray-200 dark:border-white/15 text-gray-800 dark:text-gray-100'
        : 'border-gray-200 dark:border-white/10 text-gray-500 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-white/5'
    }`

  return createPortal(
    <div className="fixed inset-0 z-40 flex justify-end">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <aside
        role="dialog"
        aria-label={`Customers needing ${line.label}`}
        className="relative w-full max-w-md h-full bg-white dark:bg-[#16201b] shadow-xl flex flex-col"
      >
        {/* Header */}
        <div className="flex items-start gap-3 px-5 py-4 border-b border-gray-100 dark:border-white/10">
          <div className="w-9 h-9 rounded-xl bg-[#1a3a2a] flex items-center justify-center flex-shrink-0">
            <Users className="w-4.5 h-4.5 text-white" />
          </div>
          <div className="min-w-0 flex-1">
            <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100 truncate">
              {line.label} {line.category === 'panel' ? 'panels' : 'inverters'}
            </h2>
            <p className="text-[11px] text-gray-500 dark:text-gray-400">
              {line.required} need · {line.urgent} urgent · {line.in_stock} in stock
            </p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-white/5"
            aria-label="Close"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex gap-2 px-5 py-3 border-b border-gray-100 dark:border-white/10">
          <button onClick={() => setTab('urgent')} className={tabCls(tab === 'urgent', true)}>
            Urgent ({urgent.length})
          </button>
          <button onClick={() => setTab('rest')} className={tabCls(tab === 'rest', false)}>
            Not paid enough ({rest.length})
          </button>
        </div>
        <p className="px-5 pt-2 text-[11px] text-gray-400 dark:text-gray-500">
          {tab === 'urgent'
            ? `Paid ${limit} or more — order for these now.`
            : `Paid less than ${limit}. Ask the dealer to follow up on payment.`}
        </p>

        {/* List */}
        <div className="flex-1 overflow-y-auto px-3 py-2">
          {!data ? (
            <div className="flex flex-col items-center justify-center py-16 gap-2">
              <RefreshCw className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
              <p className="text-xs text-gray-400 dark:text-gray-500">Loading customers…</p>
            </div>
          ) : shown.length === 0 ? (
            <p className="py-12 text-center text-xs text-gray-400 dark:text-gray-500">
              {tab === 'urgent' ? 'No customer has paid enough yet.' : 'Every customer here has paid enough.'}
            </p>
          ) : (
            <ul className="divide-y divide-gray-100 dark:divide-white/10">
              {shown.map((c) => (
                <li key={c.id}>
                  <button
                    onClick={() => onOpenCustomer({ id: c.id, CONSUMER_NAME: c.name })}
                    className="w-full flex items-center gap-3 px-2 py-2.5 text-left rounded-lg hover:bg-gray-50 dark:hover:bg-white/5"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-gray-800 dark:text-gray-100 truncate">{c.name}</p>
                      <p className="text-[11px] text-gray-400 dark:text-gray-500 truncate">
                        {c.dealer || 'No dealer'} · step {c.steps_done} of {c.steps_total}
                      </p>
                    </div>
                    <span className="text-xs text-gray-500 dark:text-gray-400 flex-shrink-0">{qtyText(c.qty)}</span>
                    <span className={`text-[11px] font-semibold px-2 py-0.5 rounded-md flex-shrink-0 ${
                      c.urgent
                        ? 'bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-300'
                        : 'bg-gray-100 dark:bg-white/10 text-gray-600 dark:text-gray-300'
                    }`}>
                      {rupees(c.received)}
                    </span>
                    <ChevronRight className="w-4 h-4 text-gray-300 dark:text-gray-600 flex-shrink-0" />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <p className="px-5 py-3 text-[11px] text-gray-400 dark:text-gray-500 border-t border-gray-100 dark:border-white/10">
          Click a customer to open their installation.
        </p>
      </aside>
    </div>,
    document.body,
  )
}
