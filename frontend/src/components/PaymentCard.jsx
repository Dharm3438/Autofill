import { useState, useRef, useEffect } from 'react'
import AmountInput from './AmountInput'
import { EARLIEST_WORK_DAY, localToday, workDayProblem } from '../utils/workDay'
import { X, Loader2, Calendar, Save, IndianRupee, Plus, Trash2, Receipt, Printer, Undo2, Pencil, Check, Phone, FileText, Landmark } from 'lucide-react'
import { updateInstallationPayment, numberPaymentReceipts } from '../api/installations'
import { updateCustomer } from '../api/customers'
import toast from 'react-hot-toast'

import { fmtLocalDay, fmtDate, fmtINR as fmtINRBlank } from '../utils/format'
import { useCatalog } from '../context/CatalogContext'
import ReceiptModal from './ReceiptModal'
import InvoiceModal from './InvoiceModal'
import ComboBox from './ComboBox'
import { Change } from './ConfirmDialog'
import { useConfirm } from '../utils/useConfirm'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'

// The Payment card (payments:record — admin and installation staff): received
// payments, add / edit / remove, and each payment's receipt (send on WhatsApp,
// print). Removing a saved payment is admin-only (payments:manage; the server
// refuses it for anyone else), so the bin shows only on new rows for others.
// The Total (the customer's SYSTEM_COST) can be changed here by admins only
// (payments:manage); it saves through PUT /customers/{id}.
// Above it, the customer's Dealer (DEALER_NAME) with a call link from the
// dealer list's mobile, so staff know whom to contact; admins (payments:manage)
// can pick or change it from the dealer dropdown (same PUT /customers/{id}).
// Under it, the customer's Bank loan (BANK_LOAN, null = no loan) so whoever
// enters a payment sees that part of the money comes from a bank; users who
// may edit customers (customers:update) can set, change or clear it from the
// bank dropdown (same PUT /customers/{id}).
// Admins (invoices:manage) also get the customer's tax Invoice row at the top
// (InvoiceModal: make / edit / print / send).
// Used by Installations → Manage and the Dashboard's Payment Receipt window.
//
// `customer`: { id, CONSUMER_NAME, CONSUMER_PHONE }. `initial`: the
// installation answer (GET /installations/{id}): total_payment,
// received_payment, remaining_payment, received_payments, receipt_customer,
// DEALER_NAME, BANK_LOAN, invoice (admins: {invoice_no, date, total, sent_at, printed_at} or null).
// Mount it with key={customer.id}: it keeps its own state from `initial`.
// `onChange(data)` runs after anything is saved (payments or a receipt mark),
// with the server's answer. `onDirtyChange(bool)`: whether there are unsaved
// payment edits (the window around it asks before closing).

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
  (entries || []).map((p, i) => ({
    orig: i,  // which saved entry this row started as (for the confirmation's diff)
    amount: p.amount != null ? String(p.amount) : '',
    date: p.date || '',
    savedDate: p.date || '',  // a saved date may stay as it is (see workDayProblem)
    // A date is required except on old entries saved without one.
    needsDate: !!p.date,
    mode: p.mode || '',
    cheque_no: p.cheque_no || '',
    cheque_bank: p.cheque_bank || '',
    // Kept so the server knows which saved entry this row is (its receipt
    // number stays with it); the sent / printed times are shown, never sent back.
    receipt_no: p.receipt_no || null,
    receipt_sent_at: p.receipt_sent_at || null,
    receipt_printed_at: p.receipt_printed_at || null,
    // A payment brought in from Tally: its voucher ref goes back to the server
    // (which keeps the Tally details); the details are only shown.
    tally_ref: p.source === 'tally' ? p.tally_ref || null : null,
    tally: p.source === 'tally' ? p.tally || {} : null,
  }))

const hasAmount = (r) => r.amount !== '' && !Number.isNaN(parseFloat(r.amount))

// Rows → the server's entries (empty rows dropped; cheque details only for cheques).
const toEntries = (rows) =>
  rows.filter((r) => !r.removed && hasAmount(r)).map((r) => {
    const cheque = r.mode === 'cheque'
    return {
      amount: toRupees(r.amount),
      date: r.date || null,
      mode: r.mode || null,
      cheque_no: cheque ? r.cheque_no.trim() || null : null,
      cheque_bank: cheque ? r.cheque_bank.trim() || null : null,
      receipt_no: r.receipt_no || null,
      tally_ref: r.tally_ref || null,
    }
  })

// The saved entries as the server compares them (base_payments).
const toBase = (entries) => (entries || []).map((e) => ({
  amount: e.amount ?? null, date: e.date || null, mode: e.mode || null,
  cheque_no: e.cheque_no || null, cheque_bank: e.cheque_bank || null, receipt_no: e.receipt_no || null,
  tally_ref: e.tally_ref || null,
}))

// Stable serialization for dirty-checking (ignores empty rows).
const serializeRows = (rows) => JSON.stringify(toEntries(rows))

// What's missing before a row can be saved: the payment date (new rows start
// blank; old entries saved without one may stay so), a mode for newly added
// rows (old entries from before modes existed may have none), and cheque details.
function rowProblem(r) {
  if (r.removed || !hasAmount(r)) return ''
  // Only payments from Tally may be negative (refunds, cheque bounces).
  if (toRupees(r.amount) < 0 && !r.tally_ref) return "the amount can't be negative"
  if ((r.isNew || r.needsDate) && !r.date) return 'enter the payment date'
  const dateProblem = workDayProblem(r.date, r.savedDate)
  if (dateProblem) return dateProblem
  if (r.isNew && !r.mode) return 'choose how it was paid'
  if (r.mode === 'cheque' && !r.cheque_no.trim()) return 'enter the cheque number'
  if (r.mode === 'cheque' && !r.cheque_bank.trim()) return 'enter the bank name'
  return ''
}

const MODE_LABEL = Object.fromEntries(PAY_MODES.map((m) => [m.value, m.label]))
const modeText = (r) => MODE_LABEL[r.mode] || 'Mode not recorded'
const chequeText = (r) => (r.mode === 'cheque' ? [r.cheque_no.trim(), r.cheque_bank.trim()].filter(Boolean).join(', ') : '')

// One payment in a line: "₹50,000 · 05-11-2026 · Cheque 123456, SBI".
function describe(r) {
  const cheque = chequeText(r)
  return [fmtINR(toRupees(r.amount)), fmtDate(r.date) || 'No date', modeText(r) + (cheque ? ` ${cheque}` : '')].join(' · ')
}

// What a save would change, comparing the rows with the saved entries:
// { added: [row], edited: [{ row, before, changes: [{label, from, to}] }], removed: [savedRow] }.
function paymentChanges(savedRows, rows) {
  const live = (r) => r && !r.removed && hasAmount(r)
  const added = rows.filter((r) => r.isNew && live(r))
  const removed = savedRows.filter((s) => !live(rows.find((r) => !r.isNew && r.orig === s.orig)))
  const edited = []
  rows.filter((r) => !r.isNew && live(r)).forEach((r) => {
    const s = savedRows[r.orig]
    if (!s) return
    const changes = []
    if (toRupees(r.amount) !== toRupees(s.amount)) changes.push({ label: 'Amount', from: fmtINR(toRupees(s.amount)), to: fmtINR(toRupees(r.amount)) })
    if ((r.date || '') !== (s.date || '')) changes.push({ label: 'Date', from: fmtDate(s.date), to: fmtDate(r.date) })
    if ((r.mode || '') !== (s.mode || '')) changes.push({ label: 'Mode', from: MODE_LABEL[s.mode], to: MODE_LABEL[r.mode] })
    if (chequeText(r) !== chequeText(s) && (r.mode === 'cheque' || s.mode === 'cheque')) {
      changes.push({ label: 'Cheque', from: chequeText(s), to: chequeText(r) })
    }
    if (changes.length) edited.push({ row: r, before: s, changes })
  })
  return { added, edited, removed }
}

const receiptOut = (r) => r.receipt_sent_at || r.receipt_printed_at

// "From Tally · Journal 264 · against Naval" for a payment brought in from Tally.
function tallyText(r) {
  const t = r.tally || {}
  return ['From Tally', [t.voucher, t.no].filter(Boolean).join(' '), t.against && `against ${t.against}`]
    .filter(Boolean).join(' · ')
}

// readOnly (dealers, payments:view): the payments are shown, nothing can be
// added, changed, removed or sent.
export default function PaymentCard({ customer, initial, readOnly = false, onChange, onDirtyChange }) {
  const { values: catalogValues, items: catalogItems } = useCatalog()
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
  const [confirm, confirmDialog] = useConfirm()
  const { can } = useAuth()
  const canInvoice = can(PERM.INVOICES_MANAGE)  // admins only
  const [invoice, setInvoice] = useState(initial?.invoice || null)
  const [invoiceOpen, setInvoiceOpen] = useState(false)
  const canRemoveSaved = can(PERM.PAYMENTS_MANAGE)
  const canEditTotal = can(PERM.PAYMENTS_MANAGE)  // admins only
  const [editingTotal, setEditingTotal] = useState(false)
  const [totalInput, setTotalInput] = useState('')
  const [savingTotal, setSavingTotal] = useState(false)
  const canEditDealer = can(PERM.PAYMENTS_MANAGE)  // admins only
  const [dealer, setDealer] = useState(initial?.DEALER_NAME || '')
  const [editingDealer, setEditingDealer] = useState(false)
  const [dealerInput, setDealerInput] = useState('')
  const [savingDealer, setSavingDealer] = useState(false)
  const dealerOptions = catalogValues('dealer', { keep: dealer || undefined })
  const dealerPhone = (catalogItems.dealer || []).find((i) => i.value === dealer)?.phone || ''
  // The server's customer edit needs customers:update (admin, documents, data entry).
  // Never in the view-only card: documents staff change it on the customer form.
  const canEditBank = !readOnly && can(PERM.CUSTOMERS_UPDATE)
  const [bank, setBank] = useState(initial?.BANK_LOAN || '')
  const [editingBank, setEditingBank] = useState(false)
  const [bankInput, setBankInput] = useState('')
  const [savingBank, setSavingBank] = useState(false)
  const bankOptions = catalogValues('bank', { keep: bank || undefined })

  function startEditDealer() {
    setDealerInput(dealer)
    setEditingDealer(true)
  }

  // Set / change the customer's dealer (a pick from the dealer list only),
  // after a confirmation showing old → new.
  async function saveDealer() {
    const value = dealerOptions.find((o) => o === dealerInput)
    if (!value) { toast.error('Pick a dealer from the list'); return }
    if (value === dealer) { setEditingDealer(false); return }
    const ok = await confirm({
      title: `${dealer ? 'Change' : 'Set'} the dealer for ${customer.CONSUMER_NAME}?`,
      confirmLabel: 'Save dealer',
      body: <Change label="Dealer" from={dealer || 'Not set'} to={value} />,
    })
    if (!ok) return
    setSavingDealer(true)
    try {
      // base: the dealer shown here; if someone else changed it meanwhile the
      // server answers 409 with theirs instead of overwriting it.
      await updateCustomer(customer.id, { DEALER_NAME: value, base: { DEALER_NAME: dealer || null } })
      setDealer(value)
      setEditingDealer(false)
      onChange?.({ DEALER_NAME: value })
      toast.success('Dealer updated')
    } catch (err) {
      const d = err.response?.data
      if (d?.conflict === 'customer') {
        setDealer(d.customer?.DEALER_NAME || '')
        setEditingDealer(false)
        onChange?.({ DEALER_NAME: d.customer?.DEALER_NAME || null })
      }
      toast.error(d?.detail || "Couldn't update the dealer", { duration: d?.conflict ? 8000 : 4000 })
    } finally {
      setSavingDealer(false)
    }
  }

  function startEditBank() {
    setBankInput(bank)
    setEditingBank(true)
  }

  // Set / change / clear the customer's bank loan (a pick from the bank list;
  // blank = no bank loan), after a confirmation showing old → new.
  async function saveBank() {
    const value = bankInput ? bankOptions.find((o) => o === bankInput) : ''
    if (value === undefined) { toast.error('Pick a bank from the list'); return }
    if (value === bank) { setEditingBank(false); return }
    const ok = await confirm({
      title: value
        ? `${bank ? 'Change' : 'Set'} the bank loan for ${customer.CONSUMER_NAME}?`
        : `Remove the bank loan for ${customer.CONSUMER_NAME}?`,
      confirmLabel: value ? 'Save bank loan' : 'Remove bank loan',
      tone: value ? undefined : 'danger',
      body: <Change label="Bank loan" from={bank || 'No bank loan'} to={value || 'No bank loan'} />,
    })
    if (!ok) return
    setSavingBank(true)
    try {
      // base: the bank shown here; a change by someone else meanwhile is a 409.
      await updateCustomer(customer.id, { BANK_LOAN: value || null, base: { BANK_LOAN: bank || null } })
      setBank(value)
      setEditingBank(false)
      onChange?.({ BANK_LOAN: value || null })
      toast.success(value ? 'Bank loan updated' : 'Bank loan removed')
    } catch (err) {
      const d = err.response?.data
      if (d?.conflict === 'customer') {
        setBank(d.customer?.BANK_LOAN || '')
        setEditingBank(false)
        onChange?.({ BANK_LOAN: d.customer?.BANK_LOAN || null })
      }
      toast.error(d?.detail || "Couldn't update the bank loan", { duration: d?.conflict ? 8000 : 4000 })
    } finally {
      setSavingBank(false)
    }
  }

  function startEditTotal() {
    setTotalInput(pay.total_payment ? String(pay.total_payment) : '')
    setEditingTotal(true)
  }

  // Change the customer's System Cost (the Total), after a confirmation that
  // shows old → new and what it does to the balance.
  async function saveTotal() {
    const value = toRupees(totalInput)
    if (!(value > 0)) { toast.error('Enter the system cost in rupees'); return }
    const old = pay.total_payment || 0
    if (value === old) { setEditingTotal(false); return }
    const savedReceived = payEntries.reduce((sum, e) => sum + (e.amount || 0), 0)
    const ok = await confirm({
      title: `Change the system cost for ${customer.CONSUMER_NAME}?`,
      confirmLabel: 'Save system cost',
      body: (
        <div>
          <Change label="Total (System Cost)" from={old ? fmtINR(old) : 'Not set'} to={fmtINR(value)} />
          <Change label="Balance" from={fmtINR(Math.max(old - savedReceived, 0))} to={fmtINR(Math.max(value - savedReceived, 0))} />
        </div>
      ),
    })
    if (!ok) return
    setSavingTotal(true)
    try {
      await updateCustomer(customer.id, { SYSTEM_COST: value, base: { SYSTEM_COST: old || null } })
      const next = {
        total_payment: value,
        received_payment: savedReceived,
        remaining_payment: Math.max(value - savedReceived, 0),
      }
      setPay(next)
      setEditingTotal(false)
      onChange?.(next)
      toast.success('System cost updated')
    } catch (err) {
      const d = err.response?.data
      if (d?.conflict === 'customer') {
        const theirs = d.customer?.SYSTEM_COST || 0
        const next = {
          total_payment: theirs,
          received_payment: savedReceived,
          remaining_payment: Math.max(theirs - savedReceived, 0),
        }
        setPay(next)
        setEditingTotal(false)
        onChange?.(next)
      }
      toast.error(d?.detail || "Couldn't update the system cost", { duration: d?.conflict ? 8000 : 4000 })
    } finally {
      setSavingTotal(false)
    }
  }

  function addPayRow() {
    setPayRows((rows) => [...rows, { amount: '', date: '', mode: '', cheque_no: '', cheque_bank: '', isNew: true }])
  }

  function updatePayRow(i, field, value) {
    setPayRows((rows) => rows.map((r, idx) => (idx === i ? { ...r, [field]: value } : r)))
  }

  // A new (unsaved) row just goes; a saved one is struck through until Save
  // (and its confirmation), with Undo.
  function removePayRow(i) {
    setPayRows((rows) => (rows[i]?.isNew
      ? rows.filter((_, idx) => idx !== i)
      : rows.map((r, idx) => (idx === i ? { ...r, removed: true } : r))))
  }

  function restorePayRow(i) {
    setPayRows((rows) => rows.map((r, idx) => (idx === i ? { ...r, removed: false } : r)))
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
    const diff = paymentChanges(toRows(payEntries), payRows)
    if (!(await confirm(saveConfirmation(diff)))) return
    const entries = toEntries(payRows)
    setSavingPay(true)
    try {
      const res = await updateInstallationPayment(customer.id, {
        received_payments: entries,
        confirm_removals: diff.removed.length > 0,
        // What this card was showing: if someone else saved payments since,
        // the server refuses (409) instead of overwriting theirs.
        base_payments: toBase(payEntries),
      })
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
      const d = err.response?.data
      if (err.response?.status === 409 && d?.conflict === 'payments') {
        // Someone else saved meanwhile: show their saved list, keep the
        // payments typed here (new rows) so they can be checked and saved again.
        const typed = payRows.filter((r) => r.isNew && hasAmount(r))
        setPay({
          total_payment: d.total_payment,
          received_payment: d.received_payment,
          remaining_payment: d.remaining_payment,
        })
        applyPayEntries(d.received_payments)
        if (typed.length) setPayRows((rows) => [...rows, ...typed])
        onChange?.(d)
        toast.error(d.detail, { duration: 9000 })
      } else {
        toast.error(d?.detail || 'Failed to update payment')
      }
    } finally {
      setSavingPay(false)
    }
  }

  const payDirty = serializeRows(payRows) !== savedRowsRef.current
  const liveReceived = payRows.reduce((sum, r) => sum + (r.removed ? 0 : toRupees(r.amount)), 0)
  const remaining = Math.max(pay.total_payment - liveReceived, 0)

  useEffect(() => { onDirtyChange?.(payDirty) }, [payDirty, onDirtyChange])

  // The confirmation popup: every payment added, edited (old → new) or
  // removed, and what it does to Received / Balance.
  function saveConfirmation({ added, edited, removed }) {
    const savedReceived = payEntries.reduce((sum, e) => sum + (e.amount || 0), 0)
    const total = pay.total_payment
    const n = added.length + edited.length + removed.length
    const section = (title, cls, children) => (
      <div className="mb-3">
        <p className={`text-xs font-semibold uppercase tracking-wide mb-1 ${cls}`}>{title}</p>
        <div className="space-y-1.5">{children}</div>
      </div>
    )
    const sentNote = (r) => receiptOut(r) && (
      <p className="text-xs text-amber-700 dark:text-amber-400">
        Receipt {r.receipt_no} was already {r.receipt_sent_at ? `sent ${fmtLocalDay(r.receipt_sent_at)}` : `printed ${fmtLocalDay(r.receipt_printed_at)}`} — the customer's copy will no longer match.
      </p>
    )
    return {
      title: removed.length
        ? `Remove ${removed.length === 1 ? 'a payment' : `${removed.length} payments`} for ${customer.CONSUMER_NAME}?`
        : `Save ${n === 1 ? 'this payment change' : `${n} payment changes`} for ${customer.CONSUMER_NAME}?`,
      tone: removed.length ? 'danger' : 'default',
      confirmLabel: removed.length ? 'Remove and save' : 'Save payment',
      body: (
        <div>
          {added.length > 0 && section('Adding', 'text-emerald-700 dark:text-emerald-400',
            added.map((r, i) => <p key={i} className="font-medium text-gray-900 dark:text-gray-100">+ {describe(r)}</p>))}
          {edited.length > 0 && section('Changing', 'text-[#1a3a2a] dark:text-emerald-300',
            edited.map(({ row, before, changes }, i) => (
              <div key={i} className="rounded-lg border border-gray-200 dark:border-white/10 px-3 py-2">
                <p className="text-xs text-gray-500 dark:text-gray-400 mb-1">{row.receipt_no || `Payment of ${describe(before)}`}</p>
                {changes.map((c) => <Change key={c.label} {...c} />)}
                {sentNote(before)}
              </div>
            )))}
          {removed.length > 0 && section('Removing — cannot be undone', 'text-red-600 dark:text-red-400',
            removed.map((r, i) => (
              <div key={i} className="rounded-lg border border-red-200 bg-red-50/60 dark:border-red-500/30 dark:bg-red-500/10 px-3 py-2">
                <p className="font-medium text-red-800 dark:text-red-200 line-through">{describe(r)}</p>
                {r.receipt_no && <p className="text-xs text-red-700 dark:text-red-300">Receipt {r.receipt_no} will be cancelled (its number is never reused).</p>}
                {sentNote(r)}
              </div>
            )))}
          <div className="mt-2 rounded-lg bg-gray-50 dark:bg-white/5 px-3 py-2 space-y-0.5">
            <div className="flex justify-between gap-2">
              <span className="text-gray-500 dark:text-gray-400">Received</span>
              <span>
                <span className="text-gray-400 line-through mr-1.5">{fmtINR(savedReceived)}</span>
                <span className="font-semibold text-gray-900 dark:text-gray-100">{fmtINR(liveReceived)}</span>
              </span>
            </div>
            {total > 0 && (
              <div className="flex justify-between gap-2">
                <span className="text-gray-500 dark:text-gray-400">Balance (of {fmtINR(total)})</span>
                <span>
                  <span className="text-gray-400 line-through mr-1.5">{fmtINR(Math.max(total - savedReceived, 0))}</span>
                  <span className="font-semibold text-gray-900 dark:text-gray-100">{fmtINR(Math.max(total - liveReceived, 0))}</span>
                </span>
              </div>
            )}
          </div>
        </div>
      ),
    }
  }

  return (
    <>
    <div className="rounded-xl border border-gray-200 bg-gray-50/60 dark:border-white/10 dark:bg-white/5 p-4">
      <div className="flex items-center gap-2 mb-3">
        <IndianRupee className="w-4 h-4 text-[#1a3a2a] dark:text-emerald-400" />
        <p className="text-sm font-semibold text-gray-800 dark:text-gray-100">Payment</p>
      </div>
      {/* Tax invoice — admins only */}
      {canInvoice && (
        <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] mb-2">
          <span className="text-xs text-gray-400 flex-shrink-0">Invoice</span>
          <span className="flex items-center gap-1.5 min-w-0">
            {invoice ? (
              <span className="text-sm min-w-0 truncate">
                <span className="font-semibold text-gray-800 dark:text-gray-100">{invoice.invoice_no}</span>
                <span className="text-gray-500 dark:text-gray-400"> · {fmtDate(invoice.date)} · {fmtINR(invoice.total)}</span>
                {(invoice.sent_at || invoice.printed_at) && (
                  <span className="text-xs text-emerald-700 dark:text-emerald-400">
                    {invoice.sent_at ? ' · ✓ Sent' : ''}{invoice.printed_at ? ' · ✓ Printed' : ''}
                  </span>
                )}
              </span>
            ) : (
              <span className="text-sm font-semibold text-amber-600 dark:text-amber-400">Not made</span>
            )}
            <button
              onClick={() => setInvoiceOpen(true)}
              className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs font-semibold rounded-md text-[#1a3a2a] dark:text-emerald-400 hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10 flex-shrink-0"
            >
              <FileText className="w-3.5 h-3.5" />
              {invoice ? 'Open' : 'Make invoice'}
            </button>
          </span>
        </div>
      )}
      {/* Dealer — whom to contact about this customer; only admins can set / change it here */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] mb-2">
        <span className="text-xs text-gray-400 flex-shrink-0">Dealer</span>
        {editingDealer ? (
          <span className="flex items-center gap-1.5 min-w-0">
            <div className="w-48 sm:w-56">
              <ComboBox
                value={dealerInput}
                onChange={setDealerInput}
                options={dealerOptions}
                placeholder="Search or pick dealer…"
                autoFocus
                className="w-full px-2 py-1 text-sm rounded-md border border-gray-300 dark:border-white/15 bg-white dark:bg-[#0f1713] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/30"
              />
            </div>
            <button
              onClick={saveDealer}
              disabled={savingDealer}
              title="Save dealer"
              className="p-1 rounded-md text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 disabled:opacity-50"
            >
              {savingDealer ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
            </button>
            <button
              onClick={() => setEditingDealer(false)}
              disabled={savingDealer}
              title="Cancel"
              className="p-1 rounded-md text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10 disabled:opacity-50"
            >
              <X className="w-4 h-4" />
            </button>
          </span>
        ) : (
          <span className="flex items-center gap-1.5 min-w-0">
            <span className={`text-sm font-semibold truncate ${dealer ? 'text-gray-800 dark:text-gray-100' : 'text-amber-600 dark:text-amber-400'}`}>
              {dealer || 'Not set'}
            </span>
            {dealer && dealerPhone && (
              <a
                href={`tel:+91${dealerPhone}`}
                title={`Call ${dealer} (${dealerPhone})`}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs font-semibold rounded-md text-[#1a3a2a] dark:text-emerald-400 hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10 flex-shrink-0"
              >
                <Phone className="w-3.5 h-3.5" />
                {dealerPhone}
              </a>
            )}
            {canEditDealer && (
              <button
                onClick={startEditDealer}
                title={dealer ? 'Change dealer' : 'Set dealer'}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs font-semibold rounded-md text-[#1a3a2a] dark:text-emerald-400 hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10 flex-shrink-0"
              >
                <Pencil className="w-3.5 h-3.5" />
                {dealer ? 'Edit' : 'Set'}
              </button>
            )}
          </span>
        )}
      </div>

      {/* Bank loan — part of the money comes from this bank; customer editors can set / change / clear it */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] mb-2">
        <span className="text-xs text-gray-400 flex-shrink-0">Bank loan</span>
        {editingBank ? (
          <span className="flex items-center gap-1.5 min-w-0">
            <div className="w-48 sm:w-56">
              <ComboBox
                value={bankInput}
                onChange={setBankInput}
                options={bankOptions}
                placeholder="Search or pick bank…"
                emptyLabel="No bank loan"
                autoFocus
                className="w-full px-2 py-1 text-sm rounded-md border border-gray-300 dark:border-white/15 bg-white dark:bg-[#0f1713] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/30"
              />
            </div>
            <button
              onClick={saveBank}
              disabled={savingBank}
              title="Save bank loan"
              className="p-1 rounded-md text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 disabled:opacity-50"
            >
              {savingBank ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
            </button>
            <button
              onClick={() => setEditingBank(false)}
              disabled={savingBank}
              title="Cancel"
              className="p-1 rounded-md text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10 disabled:opacity-50"
            >
              <X className="w-4 h-4" />
            </button>
          </span>
        ) : (
          <span className="flex items-center gap-1.5 min-w-0">
            {bank ? (
              <span className="inline-flex items-center gap-1 text-sm font-semibold truncate text-indigo-700 dark:text-indigo-300" title={`Bank loan from ${bank}`}>
                <Landmark className="w-3.5 h-3.5 flex-shrink-0" />
                <span className="truncate">{bank}</span>
              </span>
            ) : (
              <span className="text-sm text-gray-500 dark:text-gray-400">No bank loan</span>
            )}
            {canEditBank && (
              <button
                onClick={startEditBank}
                title={bank ? 'Change bank loan' : 'Set bank loan'}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs font-semibold rounded-md text-[#1a3a2a] dark:text-emerald-400 hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10 flex-shrink-0"
              >
                <Pencil className="w-3.5 h-3.5" />
                {bank ? 'Edit' : 'Set'}
              </button>
            )}
          </span>
        )}
      </div>

      {/* Total — the customer's System Cost; only admins can change it here */}
      <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] mb-3">
        <span className="text-xs text-gray-400 flex-shrink-0">Total (System Cost)</span>
        {editingTotal ? (
          <span className="flex items-center gap-1.5">
            <span className="text-sm text-gray-400">₹</span>
            <AmountInput
              autoFocus
              value={totalInput}
              onChange={setTotalInput}
              onKeyDown={(e) => {
                if (e.key === 'Enter') saveTotal()
                if (e.key === 'Escape') setEditingTotal(false)
              }}
              disabled={savingTotal}
              aria-label="System cost in rupees"
              className="w-28 px-2 py-1 text-sm text-right font-semibold rounded-md border border-gray-300 dark:border-white/15 bg-white dark:bg-[#0f1713] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/30"
            />
            <button
              onClick={saveTotal}
              disabled={savingTotal}
              title="Save system cost"
              className="p-1 rounded-md text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 disabled:opacity-50"
            >
              {savingTotal ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
            </button>
            <button
              onClick={() => setEditingTotal(false)}
              disabled={savingTotal}
              title="Cancel"
              className="p-1 rounded-md text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10 disabled:opacity-50"
            >
              <X className="w-4 h-4" />
            </button>
          </span>
        ) : (
          <span className="flex items-center gap-1.5">
            <span className="text-sm font-semibold text-gray-800 dark:text-gray-100">{pay.total_payment ? fmtINR(pay.total_payment) : 'Not set'}</span>
            {canEditTotal && (
              <button
                onClick={startEditTotal}
                title="Change system cost"
                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs font-semibold rounded-md text-[#1a3a2a] dark:text-emerald-400 hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10"
              >
                <Pencil className="w-3.5 h-3.5" />
                Edit
              </button>
            )}
          </span>
        )}
      </div>

      {/* Received — one dated entry per payment */}
      <div className="flex items-center justify-between mb-2">
        <span className="text-xs font-medium text-gray-500 dark:text-gray-400">Received payments</span>
        {!readOnly && <button
          onClick={addPayRow}
          className="inline-flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded-lg border border-[#1a3a2a]/30 text-[#1a3a2a] dark:border-emerald-500/30 dark:text-emerald-400 hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10 transition-colors"
        >
          <Plus className="w-3.5 h-3.5" />
          Add
        </button>}
      </div>

      {payRows.length === 0 ? (
        <p className="text-xs text-gray-400 dark:text-gray-500 italic">No payments recorded yet.</p>
      ) : (
        <fieldset disabled={readOnly} className="space-y-2 min-w-0">
          {payRows.map((row, i) => row.removed ? (
            <div key={i} className="flex items-center justify-between gap-2 rounded-lg border border-red-200 bg-red-50/60 dark:border-red-500/30 dark:bg-red-500/10 px-3 py-2">
              <span className="min-w-0 text-xs">
                <span className="block font-semibold text-red-600 dark:text-red-400">Will be removed when you save</span>
                <span className="block text-red-800/70 dark:text-red-200/70 line-through truncate">
                  {row.receipt_no && `${row.receipt_no} · `}{row.tally_ref && 'From Tally · '}{describe(row)}
                </span>
              </span>
              <button
                onClick={() => restorePayRow(i)}
                className="inline-flex items-center gap-1 px-2 py-1 text-xs font-semibold rounded-lg border border-red-300 text-red-700 hover:bg-red-100 dark:border-red-500/40 dark:text-red-300 dark:hover:bg-red-500/20 flex-shrink-0"
              >
                <Undo2 className="w-3.5 h-3.5" /> Undo
              </button>
            </div>
          ) : (
            <div key={i} className="rounded-lg border border-gray-200/70 dark:border-white/5 p-2 space-y-2">
            <div className="flex items-center gap-2">
              <label className="flex items-center gap-2 px-2.5 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] flex-1 min-w-0">
                <span className="text-xs text-gray-400 flex-shrink-0">₹</span>
                <AmountInput
                  allowNegative={Boolean(row.tally_ref)}
                  placeholder="Amount"
                  value={row.amount}
                  onChange={(v) => updatePayRow(i, 'amount', v)}
                  className="w-full bg-transparent text-sm text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none"
                />
              </label>
              <label
                title="Payment date (required)"
                className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border bg-white dark:bg-[#16201b] flex-1 min-w-0 ${(row.isNew || row.needsDate) && !row.date ? 'border-amber-400 dark:border-amber-500/60' : 'border-gray-200 dark:border-white/10'}`}
              >
                <Calendar className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                <input
                  type="date"
                  required
                  aria-label="Payment date"
                  min={EARLIEST_WORK_DAY}
                  max={localToday()}
                  value={row.date}
                  onChange={(ev) => updatePayRow(i, 'date', ev.target.value)}
                  className="w-full bg-transparent text-sm text-gray-700 dark:text-gray-200 focus:outline-none"
                />
              </label>
              {!readOnly && (row.isNew || canRemoveSaved) && <button
                onClick={() => removePayRow(i)}
                title={row.isNew ? 'Remove this row' : 'Remove payment (asks before saving)'}
                className="p-2 rounded-lg text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 flex-shrink-0 transition-colors"
              >
                <Trash2 className="w-4 h-4" />
              </button>}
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
              {(row.isNew || row.needsDate) && !row.date && (
                <span className="text-xs text-amber-600 dark:text-amber-400">Enter the payment date</span>
              )}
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
            {/* From Tally: Tally already has the voucher, so no receipt here */}
            {row.tally_ref && (
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-gray-100 dark:border-white/5">
                <span className="text-xs truncate" title={[tallyText(row), row.tally?.ledger && `Tally ledger: ${row.tally.ledger}`, row.tally?.narration].filter(Boolean).join(' · ')}>
                  <span className="inline-flex items-center px-1.5 py-0.5 mr-1.5 rounded bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300 font-semibold">From Tally</span>
                  <span className="text-gray-500 dark:text-gray-400">{tallyText(row).replace(/^From Tally( · )?/, '')}</span>
                  {toRupees(row.amount) < 0 && <span className="ml-1.5 text-red-600 dark:text-red-400 font-medium">(money out)</span>}
                </span>
              </div>
            )}
            {/* Receipt — for saved payments only (it needs its number) */}
            {!readOnly && !payDirty && !row.isNew && !row.tally_ref && hasAmount(row) && (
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
        </fieldset>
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
    {invoiceOpen && (
      <InvoiceModal
        customer={customer}
        onChange={(summary) => setInvoice(summary)}
        onClose={() => setInvoiceOpen(false)}
      />
    )}
    {confirmDialog}
    </>
  )
}
