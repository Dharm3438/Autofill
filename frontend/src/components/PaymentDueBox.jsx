import { useCallback, useEffect, useState } from 'react'
import { BellRing, Phone, MessageCircle, ExternalLink, RefreshCw, SunMedium, Landmark } from 'lucide-react'
import toast from 'react-hot-toast'
import { getPaymentDue } from '../api/installations'

const rupees = (n) => `₹${(n || 0).toLocaleString('en-IN')}`
const ddmmyyyy = (iso) => (iso ? iso.slice(0, 10).split('-').reverse().join('-') : '')
const COLLAPSED = 5   // rows shown per group before "Show all"

const GROUPS = [
  {
    kind: 'own_share',
    title: 'Installed, own share not paid',
    Icon: SunMedium,
    tone: 'text-amber-700 dark:text-amber-300',
    since: 'installed',
    message: (c) =>
      `Namaste ${c.name}, your solar system has been installed. ${rupees(c.due)} of your payment is pending. Kindly arrange it at the earliest. Thank you.`,
  },
  {
    kind: 'balance',
    title: 'Subsidy received, balance pending',
    Icon: Landmark,
    tone: 'text-emerald-700 dark:text-emerald-300',
    since: 'subsidy received',
    message: (c) =>
      `Namaste ${c.name}, the subsidy for your solar system has been received. The remaining payment of ${rupees(c.due)} is pending. Kindly arrange it at the earliest. Thank you.`,
  },
]

// "Request payment" box under the inventory card (admin only): installed
// customers who owe money now — their own share (cost − subsidy) before the
// subsidy comes, the whole balance after it. Each row: call, WhatsApp with a
// ready reminder, or open the installation to enter the payment.
export default function PaymentDueBox({ refreshSignal, onOpenCustomer }) {
  const [data, setData] = useState(null)
  const [expanded, setExpanded] = useState({})   // kind -> bool

  const fetchData = useCallback(async () => {
    try {
      const res = await getPaymentDue()
      setData(res.data.data)
    } catch {
      toast.error('Failed to load payments due')
      setData((d) => d || { customers: [], total_due: 0 })
    }
  }, [])

  useEffect(() => { fetchData() }, [refreshSignal, fetchData])

  const customers = data?.customers || []

  return (
    <div className="bg-white dark:bg-[#16201b] rounded-2xl border border-gray-200 dark:border-white/10 shadow-sm overflow-hidden">
      {/* Header */}
      <div className="flex items-center gap-3 px-4 py-4 border-b border-gray-100 dark:border-white/10">
        <div className="w-9 h-9 rounded-xl bg-amber-100 dark:bg-amber-500/15 flex items-center justify-center flex-shrink-0">
          <BellRing className="w-4.5 h-4.5 text-amber-700 dark:text-amber-300" />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-bold text-gray-900 dark:text-gray-100 leading-tight">Request payment</h2>
          <p className="text-[11px] text-gray-500 dark:text-gray-400">
            {data
              ? customers.length
                ? `${customers.length} customer${customers.length === 1 ? '' : 's'} · ${rupees(data.total_due)} due`
                : 'Nobody to ask right now'
              : 'Loading…'}
          </p>
        </div>
      </div>

      {!data ? (
        <div className="flex justify-center py-10">
          <RefreshCw className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
        </div>
      ) : customers.length === 0 ? (
        <p className="px-4 py-6 text-center text-xs text-gray-400 dark:text-gray-500">
          Every installed customer has paid what's due so far.
        </p>
      ) : (
        GROUPS.map((g) => {
          const rows = customers.filter((c) => c.kind === g.kind)
          if (!rows.length) return null
          const open = expanded[g.kind]
          const shown = open ? rows : rows.slice(0, COLLAPSED)
          return (
            <div key={g.kind}>
              <div className={`flex items-center gap-1.5 px-4 py-2 text-[11px] font-bold bg-gray-50 dark:bg-white/[0.03] border-b border-gray-100 dark:border-white/10 ${g.tone}`}>
                <g.Icon className="w-3.5 h-3.5" />
                {g.title} ({rows.length})
              </div>
              <ul className="divide-y divide-gray-100 dark:divide-white/10">
                {shown.map((c) => <DueRow key={c.id} c={c} group={g} onOpenCustomer={onOpenCustomer} />)}
              </ul>
              {rows.length > COLLAPSED && (
                <button
                  onClick={() => setExpanded((e) => ({ ...e, [g.kind]: !open }))}
                  className="w-full px-4 py-2 text-[11px] font-semibold text-[#1a3a2a] dark:text-emerald-400 hover:bg-gray-50 dark:hover:bg-white/5 border-t border-gray-100 dark:border-white/10"
                >
                  {open ? 'Show less' : `Show all ${rows.length}`}
                </button>
              )}
            </div>
          )
        })
      )}
    </div>
  )
}

function DueRow({ c, group, onOpenCustomer }) {
  const digits = (c.phone || '').replace(/\D/g, '')
  const wa = digits.length === 10 ? `91${digits}` : digits
  const actionCls = 'inline-flex items-center gap-1 text-[11px] font-semibold text-[#1a3a2a] dark:text-emerald-400 hover:underline'
  const paidPct = c.target ? Math.min(c.received / c.target, 1) * 100 : 0
  return (
    <li className="px-4 py-3">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-gray-800 dark:text-gray-100 truncate">{c.name}</p>
          <p className="text-[11px] text-gray-500 dark:text-gray-400 truncate">
            Dealer: {c.dealer || '—'}
            {c.kw ? ` · ${c.kw} kW` : ''}
            {c.since ? ` · ${group.since} ${ddmmyyyy(c.since)}` : ''}
          </p>
        </div>
        <span className="text-sm font-bold text-red-600 dark:text-red-400 flex-shrink-0">{rupees(c.due)}</span>
      </div>

      <div className="mt-1.5 h-1 rounded-full bg-gray-100 dark:bg-white/10 overflow-hidden">
        <div className="h-full bg-emerald-500" style={{ width: `${paidPct}%` }} />
      </div>
      <p className="mt-1 text-[10px] text-gray-400 dark:text-gray-500">
        {c.kind === 'own_share'
          ? `Paid ${rupees(c.received)} of own share ${rupees(c.target)} · subsidy ${rupees(c.subsidy)} later`
          : `Paid ${rupees(c.received)} of ${rupees(c.total)}`}
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        {digits ? (
          <>
            <a href={`tel:+${wa}`} className={actionCls}>
              <Phone className="w-3 h-3" /> {c.phone}
            </a>
            <a
              href={`https://wa.me/${wa}?text=${encodeURIComponent(group.message(c))}`}
              target="_blank"
              rel="noopener noreferrer"
              className={actionCls}
            >
              <MessageCircle className="w-3 h-3" /> WhatsApp
            </a>
          </>
        ) : (
          <span className="text-[11px] text-gray-400 dark:text-gray-500">No phone number</span>
        )}
        <button onClick={() => onOpenCustomer?.({ id: c.id, CONSUMER_NAME: c.name })} className={actionCls}>
          <ExternalLink className="w-3 h-3" /> Open
        </button>
      </div>
    </li>
  )
}
