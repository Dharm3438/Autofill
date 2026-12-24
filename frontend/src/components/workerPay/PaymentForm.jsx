import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { addWorkerPayment, editWorkerPayment } from '../../api/workerPayments'
import AmountInput from '../AmountInput'
import { Change } from '../ConfirmDialog'
import { useConfirm } from '../../utils/useConfirm'
import { EARLIEST_WORK_DAY, localToday, workDayProblem } from '../../utils/workDay'
import { fmtDate, fmtINR } from '../../utils/format'
import { MODES, errorText, input, label, modeName, muted, primary, secondary } from './shared'

const suggested = (w) => (w?.balance > 0 ? String(w.balance) : '')
const newKey = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`

// Enter money given to a worker, or correct an entry (`payment`). The amount
// starts as what is still to give and follows the worker until it is typed in.
export default function PaymentForm({ workers, workerId = '', payment = null, onSaved, onCancel, onDirtyChange }) {
  const [worker, setWorker] = useState(payment?.worker_id || workerId)
  const [amount, setAmount] = useState(payment ? String(payment.amount) : suggested(workers.find((w) => w.id === workerId)))
  const [typed, setTyped] = useState(!!payment)
  const [date, setDate] = useState(payment?.date || localToday())
  const [mode, setMode] = useState(payment?.mode || '')
  const [note, setNote] = useState(payment?.note || '')
  const [saving, setSaving] = useState(false)
  const [confirm, dialog] = useConfirm()
  const keyRef = useRef(null)   // one per form: a repeated Save can't add it twice

  const offered = workers.filter((w) => w.active || w.id === payment?.worker_id)
  const chosen = workers.find((w) => w.id === worker)
  const value = Number(amount) || 0

  const dirty = payment
    ? worker !== payment.worker_id || value !== payment.amount || date !== payment.date || mode !== payment.mode || note !== (payment.note || '')
    : typed || !!mode || !!note
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  function pickWorker(id) {
    setWorker(id)
    if (!typed) setAmount(suggested(workers.find((w) => w.id === id)))
  }

  // What is left once this is saved (an edit first gives its old amount back).
  const before = chosen ? chosen.balance + (payment?.counted && payment.worker_id === worker ? payment.amount : 0) : null
  const left = before == null ? null : before - value

  async function submit(e) {
    e.preventDefault()
    if (saving) return
    const problem = !worker ? 'Pick the worker' : !value ? 'Enter the amount' : !date ? 'Pick the date'
      : !mode ? 'Pick Cash, Online or Cheque' : workDayProblem(date, payment?.date)
    if (problem) { toast.error(problem[0].toUpperCase() + problem.slice(1)); return }
    if (payment) {
      const rows = [
        ['Worker', payment.worker, chosen?.name], ['Amount', fmtINR(payment.amount), fmtINR(value)],
        ['Date', fmtDate(payment.date), fmtDate(date)], ['Mode', modeName(payment.mode), modeName(mode)],
        ['Note', payment.note || '', note.trim()],
      ].filter(([, a, b]) => a !== b)
      if (!rows.length) { onCancel(); return }
      const ok = await confirm({
        title: 'Change this payment?', confirmLabel: 'Save changes',
        body: <div className="space-y-1">{rows.map(([n, a, b]) => <Change key={n} label={n} from={a} to={b} />)}</div>,
      })
      if (!ok) return
    }
    keyRef.current ||= newKey()
    const body = { worker_id: worker, amount: value, date, mode, note: note.trim() || null }
    const send = (extra) => (payment
      ? editWorkerPayment(payment.id, { ...body, base: payment.updated_at, ...extra })
      : addWorkerPayment({ ...body, client_key: keyRef.current, ...extra }))
    setSaving(true)
    try {
      let res
      try {
        res = await send()
      } catch (err) {
        if (err.response?.data?.conflict !== 'duplicate') throw err
        const ok = await confirm({
          title: 'Already entered?', confirmLabel: 'Save it anyway', tone: 'danger',
          body: <p>{err.response.data.detail} Save this one too only if the money was given twice.</p>,
        })
        if (!ok) return
        res = await send({ confirm_duplicate: true })
      }
      toast.success(payment ? 'Payment changed' : `${fmtINR(value)} to ${chosen?.name} saved`)
      onSaved(res.data.data)
    } catch (err) {
      toast.error(errorText(err, 'Could not save the payment'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={submit} className="p-4 sm:p-5 max-w-lg space-y-4">
      <label className="block">
        <span className={label}>Worker</span>
        <select value={worker} onChange={(e) => pickWorker(e.target.value)} className={input}>
          <option value="">Pick a worker…</option>
          {offered.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label className="block min-w-0">
          <span className={label}>Amount given (₹)</span>
          <AmountInput value={amount} onChange={(v) => { setAmount(v); setTyped(true) }} className={`${input} font-semibold tabular-nums`} />
        </label>
        <label className="block min-w-0">
          <span className={label}>Date given</span>
          <input type="date" value={date} min={EARLIEST_WORK_DAY} max={localToday()} onChange={(e) => setDate(e.target.value)} className={input} />
        </label>
      </div>
      <div role="group" aria-label="How it was given">
        <span className={label}>How</span>
        <div className="grid grid-cols-3 gap-2">
          {MODES.map(([k, name]) => (
            <button key={k} type="button" aria-pressed={mode === k} onClick={() => setMode(k)}
              className={`h-10 rounded-lg border text-[13px] font-semibold ${mode === k
                ? 'bg-[#1a3a2a] border-[#1a3a2a] text-white dark:bg-emerald-500 dark:border-emerald-500 dark:text-[#0f2419]'
                : 'border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/10'}`}>{name}</button>
          ))}
        </div>
      </div>
      <label className="block">
        <span className={label}>Note <span className="font-normal text-gray-400">(optional)</span></span>
        <input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Site names, UPI or cheque number…" className={input} />
      </label>
      {left != null && (
        <p className={muted}>
          {fmtINR(before)} {before < 0 ? '(advance) before' : 'to give before'} this. After:{' '}
          <b className="text-gray-900 dark:text-gray-100">
            {left > 0 ? `${fmtINR(left)} still to give` : left < 0 ? `${fmtINR(-left)} advance, taken off the next work` : 'settled'}
          </b>
        </p>
      )}
      <div className="flex gap-2">
        <button type="submit" disabled={saving} className={primary}>
          {saving && <Loader2 className="w-4 h-4 animate-spin" />}{payment ? 'Save changes' : 'Save payment'}
        </button>
        <button type="button" onClick={onCancel} disabled={saving} className={secondary}>Cancel</button>
      </div>
      {dialog}
    </form>
  )
}
