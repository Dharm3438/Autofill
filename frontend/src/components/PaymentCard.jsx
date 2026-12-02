import { useState, useRef } from 'react'
import { X, Loader2, Calendar, Save, IndianRupee, Plus, Trash2, Receipt, Printer } from 'lucide-react'
import { updateInstallationPayment, numberPaymentReceipts } from '../api/installations'
import toast from 'react-hot-toast'

import { fmtLocalDay, fmtINR as fmtINRBlank } from '../utils/format'
import { useCatalog } from '../context/CatalogContext'
import ReceiptModal from './ReceiptModal'

// The Payment card (admin only — payments:manage): received payments, add /
// edit / remove, and each payment's receipt (send on WhatsApp, print). Used by
// Installations → Manage and the Dashboard's Payment Receipt window.
//
// `customer`: { id, CONSUMER_NAME, CONSUMER_PHONE }. `initial`: the
// installation answer (GET /installations/{id}): total_payment,
// received_payment, remaining_payment, received_payments, receipt_customer.
// Mount it with key={customer.id}: it keeps its own state from `initial`.
// `onChange(data)` runs after anything is saved (payments or a receipt mark),
// with the server's answer.

const fmtINR = (n) => fmtINRBlank(n || 0)

// Amounts are whole rupees: "1500.6" → 1501.
const toRupees = (v) => Math.round(parseFloat(v)) || 0

// How a payment was made — values match the server's ReceivedPayment.mode.
const PAY_MODES = [
  { value: 'cash', label: 'Cash' },
  { value: 'online', label: 'Online' },
  { value: 'cheque', label: 'Cheque' },
]

// Map server received_payments → editable form rows.
const toRows = (entries) =>
  (entries || []).map((p) => ({
    amount: p.amount != null ? String(p.amount) : '',
    date: p.date || '',
    mode: p.mode || '',
    cheque_no: p.cheque_no || '',
    cheque_bank: p.cheque_bank || '',
    // Kept so the server knows which saved entry this row is (its receipt
    // number stays with it); the sent / printed times are shown, never sent back.
    receipt_no: p.receipt_no || null,
    receipt_sent_at: p.receipt_sent_at || null,
    receipt_printed_at: p.receipt_printed_at || null,
  }))

const hasAmount = (r) => r.amount !== '' && !Number.isNaN(parseFloat(r.amount))

// Rows → the server's entries (empty rows dropped; cheque details only for cheques).
const toEntries = (rows) =>
  rows.filter(hasAmount).map((r) => {
    const cheque = r.mode === 'cheque'
    return {
      amount: toRupees(r.amount),
      date: r.date || null,
      mode: r.mode || null,
      cheque_no: cheque ? r.cheque_no.trim() || null : null,
      cheque_bank: cheque ? r.cheque_bank.trim() || null : null,
      receipt_no: r.receipt_no || null,
    }
  })

// Stable serialization for dirty-checking (ignores empty rows).
const serializeRows = (rows) => JSON.stringify(toEntries(rows))

// What's missing before a row can be saved: a mode for newly added rows (old
// entries from before modes existed may have none), and cheque details.
function rowProblem(r) {
  if (!hasAmount(r)) return ''
  if (r.isNew && !r.mode) return 'choose how it was paid'
  if (r.mode === 'cheque' && !r.cheque_no.trim()) return 'enter the cheque number'
  if (r.mode === 'cheque' && !r.cheque_bank.trim()) return 'enter the bank name'
  return ''
}

// The user's local calendar day. (toISOString() is UTC: in India it gave
// yesterday's date between midnight and 05:30.)
const today = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export default function PaymentCard({ customer, initial, onChange }) {
  const { values: catalogValues } = useCatalog()
  const [pay, setPay] = useState({
    total_payment: initial?.total_payment || 0,
    received_payment: initial?.received_payment || 0,
    remaining_payment: initial?.remaining_payment || 0,
  })
  const [payRows, setPayRows] = useState(() => toRows(initial?.received_payments))
  const [savingPay, setSavingPay] = useState(false)
  const [payEntries, setPayEntries] = useState(initial?.received_payments || [])  // saved entries (receipts read these)
  const receiptCustomer = initial?.receipt_customer || null  // what a receipt prints about the customer
  const [receiptFor, setReceiptFor] = useState(null)   // receipt_no open in the receipt window
  const [receiptPrint, setReceiptPrint] = useState(false) // open it straight into the print dialog
  const [newReceipt, setNewReceipt] = useState(null)   // receipt_no of a payment just added: offer to send it
  const [openingReceipt, setOpeningReceipt] = useState(null)  // row index being numbered
  const savedRowsRef = useRef(serializeRows(toRows(initial?.received_payments)))  // last-saved rows

  function addPayRow() {
    setPayRows((rows) => [...rows, { amount: '', date: today(), mode: '', cheque_no: '', cheque_bank: '', isNew: true }])
  }

  function updatePayRow(i, field, value) {
    setPayRows((rows) => rows.map((r, idx) => (idx === i ? { ...r, [field]: value } : r)))
  }

  function removePayRow(i) {
    setPayRows((rows) => rows.filter((_, idx) => idx !== i))
  }

  // Saved entries from the server -> the editable rows and the receipts.
  function applyPayEntries(entries) {
    const rows = toRows(entries)
    setPayRows(rows)
    setPayEntries(entries || [])
    savedRowsRef.current = serializeRows(rows)
  }

  // Open a saved payment's receipt. Payments saved before receipts existed
  // get their numbers first.
  async function openReceipt(i) {
    const row = payRows[i]
    if (row.receipt_no) { setReceiptFor(row.receipt_no); return }
    setOpeningReceipt(i)
    try {
      const res = await numberPaymentReceipts(customer.id)
      const entries = res.data.data.received_payments || []
      applyPayEntries(entries)
      onChange?.(res.data.data)
      if (entries[i]?.receipt_no) setReceiptFor(entries[i].receipt_no)
    } catch (err) {
      toast.error(err.response?.data?.detail || "Couldn't open the receipt")
    } finally {
      setOpeningReceipt(null)
    }
  }

  async function savePayment() {
    const bad = payRows.findIndex((r) => rowProblem(r))
    if (bad !== -1) {
      toast.error(`Payment ${bad + 1}: ${rowProblem(payRows[bad])}`)
      return
    }
    const entries = toEntries(payRows)
    setSavingPay(true)
    try {
      const res = await updateInstallationPayment(customer.id, { received_payments: entries })
            const d = res.data.data
      setPay({
        total_payment: d.total_payment,
        received_payment: d.received_payment,
        remaining_payment: d.remaining_payment,
      })
      const before = new Set(payEntries.map((e) => e.receipt_no).filter(Boolean))
      const added = (d.received_payments || []).filter((e) => e.receipt_no && !before.has(e.receipt_no))
      applyPayEntries(d.received_payments)
      setNewReceipt(added.length ? added[added.length - 1].receipt_no : null)
      onChange?.(d)
      toast.success('Payment updated')
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Failed to update payment')
    } finally {
      setSavingPay(false)
    }
  }

  const payDirty = serializeRows(payRows) !== savedRowsRef.current
  const liveReceived = payRows.reduce((sum, r) => sum + toRupees(r.amount), 0)
  const remaining = Math.max(pay.total_payment - liveReceived, 0)

  return (
    <>
    <div className="rounded-xl border border-gray-200 bg-gray-50/60 dark:border-white/10 dark:bg-white/5 p-4">
      <div className="flex items-center gap-2 mb-3">
        <IndianRupee className="w-4 h-4 text-[#1a3a2a] dark:text-emerald-400" />
        <p className="text-sm font-semibold text-gray-800 dark:text-gray-100">Payment</p>
      </div>
      {/* Total — read-only, sourced from the customer's System Cost */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] mb-3">
        <span className="text-xs text-gray-400 flex-shrink-0">Total (System Cost)</span>
        <span className="text-sm font-semibold text-gray-800 dark:text-gray-100">{fmtINR(pay.total_payment)}</span>
      </div>

      {/* Received — one dated entry per payment */}
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-medium text-gray-500 dark:text-gray-400">Received payments</span>
        <button
          onClick={addPayRow}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded-lg border border-[#1a3a2a]/30 text-[#1a3a2a] dark:border-emerald-500/30 dark:text-emerald-400 hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10 transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          Add
        </button>
      </div>

      {payRows.length === 0 ? (
        <p className="text-xs text-gray-400 dark:text-gray-500 italic">No payments recorded yet.</p>
      ) : (
        <div className="space-y-2">
          {payRows.map((row, i) => (
            <div key={i} className="rounded-lg border border-gray-200/70 dark:border-white/5 p-2 space-y-2">
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-2 px-2.5 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] flex-1 min-w-0">
                <span className="text-xs text-gray-400 flex-shrink-0">₹</span>
                <input
                  type="number"
                  min="0"
                  step="1"
                  inputMode="numeric"
                  placeholder="Amount"
                  value={row.amount}
                  onChange={(ev) => updatePayRow(i, 'amount', ev.target.value)}
                  className="w-full bg-transparent text-sm text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none"
                />
              </label>
              <label className="flex items-center gap-2 px-2.5 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] flex-1 min-w-0">
                <Calendar className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                <input
                  type="date"
                  value={row.date}
                  onChange={(ev) => updatePayRow(i, 'date', ev.target.value)}
                  className="w-full bg-transparent text-sm text-gray-700 dark:text-gray-200 focus:outline-none"
                />
              </label>
              <button
                onClick={() => removePayRow(i)}
                title="Remove payment"
                className="p-2 rounded-lg text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 flex-shrink-0 transition-colors"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
            {/* Mode of payment */}
            <div className="flex flex-wrap items-center gap-1.5">
              {PAY_MODES.map((m) => {
                const on = row.mode === m.value
                return (
                  <button
                    key={m.value}
                    type="button"
                    onClick={() => updatePayRow(i, 'mode', m.value)}
                    className={`px-2.5 py-1 rounded-lg border text-xs font-medium transition-colors ${on ? 'border-[#1a3a2a] bg-[#1a3a2a] text-white dark:border-emerald-500/40 dark:bg-emerald-500/20 dark:text-emerald-200' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-100 dark:border-white/10 dark:bg-[#16201b] dark:text-gray-300 dark:hover:bg-white/10'}`}
                  >
                    {m.label}
                  </button>
                )
              })}
              {!row.mode && (
                <span className={`text-xs ${row.isNew ? 'text-amber-600 dark:text-amber-400' : 'text-gray-400 dark:text-gray-500 italic'}`}>
                  {row.isNew ? 'Choose how it was paid' : 'Mode not recorded'}
                </span>
              )}
            </div>
            {row.mode === 'cheque' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <input
                  type="text"
                  placeholder="Cheque number"
                  value={row.cheque_no}
                  onChange={(ev) => updatePayRow(i, 'cheque_no', ev.target.value)}
                  className="px-2.5 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-sm text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/30"
                />
                <input
                  type="text"
                  list="pay-bank-options"
                  placeholder="Bank name"
                  value={row.cheque_bank}
                  onChange={(ev) => updatePayRow(i, 'cheque_bank', ev.target.value)}
                  className="px-2.5 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-sm text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/30"
                />
              </div>
            )}
            {/* Receipt — for saved payments only (it needs its number) */}
            {!payDirty && !row.isNew && hasAmount(row) && (
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-gray-100 dark:border-white/5">
                <span className="text-xs text-gray-400 dark:text-gray-500 truncate">
                  {row.receipt_no && <span className="text-gray-500 dark:text-gray-400">{row.receipt_no} · </span>}
                  {row.receipt_sent_at || row.receipt_printed_at
                    ? (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {row.receipt_sent_at && `✓ Receipt sent ${fmtLocalDay(row.receipt_sent_at)}`}
                        {row.receipt_sent_at && row.receipt_printed_at && ' · '}
                        {row.receipt_printed_at && `✓ Printed ${fmtLocalDay(row.receipt_printed_at)}`}
                      </span>
                    )
                    : 'Receipt not sent'}
                </span>
                <button
                  onClick={() => openReceipt(i)}
                  disabled={openingReceipt != null}
                  className="inline-flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded-lg border border-[#1a3a2a]/30 text-[#1a3a2a] dark:border-emerald-500/30 dark:text-emerald-400 hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10 disabled:opacity-50 flex-shrink-0 transition-colors"
                >
                  {openingReceipt === i ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Receipt className="w-3.5 h-3.5" />}
                  Receipt
                </button>
              </div>
            )}
            </div>
          ))}
          <datalist id="pay-bank-options">
            {catalogValues('bank').map((b) => <option key={b} value={b} />)}
          </datalist>
        </div>
      )}

      <div className="mt-3 flex items-center justify-between gap-2">
        <span className="text-xs font-medium">
          <span className="text-gray-500 dark:text-gray-400">{fmtINR(liveReceived)} received</span>
          {pay.total_payment > 0 && (
            remaining > 0 ? (
              <span className="text-amber-600 dark:text-amber-400"> · {fmtINR(remaining)} remaining</span>
            ) : (
              <span className="text-emerald-600 dark:text-emerald-400"> · Fully paid</span>
            )
          )}
        </span>
        {payDirty && (
          <button
            onClick={savePayment}
            disabled={savingPay}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 transition-colors"
          >
            {savingPay ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
            Save
          </button>
        )}
      </div>
      {payDirty && payRows.some((r) => !r.isNew) && (
        <p className="mt-2 text-xs text-gray-400 dark:text-gray-500">Save to send receipts.</p>
      )}
      {!payDirty && newReceipt && payEntries.some((e) => e.receipt_no === newReceipt) && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#1a3a2a] text-white">
          <span className="text-xs">Payment saved. Send or print the customer a receipt?</span>
          <div className="flex items-center gap-1.5">
            <button
              onClick={() => { setReceiptPrint(false); setReceiptFor(newReceipt); setNewReceipt(null) }}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-md bg-white text-[#1a3a2a] hover:bg-emerald-50"
            >
              <Receipt className="w-3.5 h-3.5" /> Send receipt
            </button>
            <button
              onClick={() => { setReceiptPrint(true); setReceiptFor(newReceipt); setNewReceipt(null) }}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold rounded-md bg-white text-[#1a3a2a] hover:bg-emerald-50"
            >
              <Printer className="w-3.5 h-3.5" /> Print receipt
            </button>
            <button onClick={() => setNewReceipt(null)} className="p-1 rounded-md hover:bg-white/10" title="Not now">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}
    </div>
    {receiptFor && (
    <ReceiptModal
      customerId={customer.id}
      receiptNo={receiptFor}
      entries={payEntries}
      customer={receiptCustomer || { CONSUMER_NAME: customer.CONSUMER_NAME, CONSUMER_PHONE: customer.CONSUMER_PHONE }}
      total={pay.total_payment}
      onChange={(d) => { applyPayEntries(d.received_payments); onChange?.(d) }}
      onClose={() => { setReceiptFor(null); setReceiptPrint(false) }}
      autoPrint={receiptPrint}
    />
  )}
    </>
  )
}
