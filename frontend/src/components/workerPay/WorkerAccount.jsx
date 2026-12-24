import { useState } from 'react'
import { Check, Pencil, Trash2, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { deleteWorkerPayment, saveWorkerOpening } from '../../api/workerPayments'
import AmountInput from '../AmountInput'
import { useConfirm } from '../../utils/useConfirm'
import { fmtDate, fmtINR } from '../../utils/format'
import { Totals } from './Money'
import { errorText, input, modeName, muted, strong } from './shared'

const row = 'flex items-start justify-between gap-3 py-2.5 border-b border-gray-100 dark:border-white/5 last:border-0'
const icon = 'p-1.5 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100 dark:hover:text-gray-200 dark:hover:bg-white/10'

// What was owed on the start date (admin edits it; below zero = an advance).
function Opening({ account, canManage, onChanged }) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const [advance, setAdvance] = useState(false)
  if (!account.opening && !canManage) return null

  async function save() {
    try {
      await saveWorkerOpening(account.id, { amount: (Number(value) || 0) * (advance ? -1 : 1), base: account.opening })
      toast.success('Opening balance saved')
      setEditing(false)
      onChanged()
    } catch (e) {
      toast.error(errorText(e, 'Could not save'))
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 px-4 sm:px-5 py-2.5 border-b border-gray-200 dark:border-white/10 bg-gray-50/70 dark:bg-white/[.03] text-[13px] text-gray-600 dark:text-gray-300">
      <span>Opening balance on {fmtDate(account.start)}:</span>
      {editing ? (
        <>
          <select aria-label="Owed or advance" value={advance ? 'a' : 'o'} onChange={(e) => setAdvance(e.target.value === 'a')} className={`${input} !w-auto !h-8 !px-2`}>
            <option value="o">We owe</option><option value="a">Advance taken</option>
          </select>
          <AmountInput autoFocus aria-label="Opening balance in rupees" value={value} onChange={setValue}
            onKeyDown={(e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') { e.stopPropagation(); setEditing(false) } }}
            className={`${input} !w-28 !h-8 text-right`} />
          <button type="button" onClick={save} aria-label="Save opening balance" className={icon}><Check className="w-4 h-4" /></button>
          <button type="button" onClick={() => setEditing(false)} aria-label="Cancel" className={icon}><X className="w-4 h-4" /></button>
        </>
      ) : (
        <>
          <b className={strong}>{account.opening < 0 ? `Advance ${fmtINR(-account.opening)}` : fmtINR(account.opening)}</b>
          {canManage && (
            <button type="button" aria-label="Change opening balance" className={icon}
              onClick={() => { setValue(String(Math.abs(account.opening) || '')); setAdvance(account.opening < 0); setEditing(true) }}>
              <Pencil className="w-3.5 h-3.5" />
            </button>
          )}
        </>
      )}
    </div>
  )
}

// One worker: every job counted (and how its amount was worked out) beside the
// money given.
export default function WorkerAccount({ account, canManage, onEdit, onChanged }) {
  const [confirm, dialog] = useConfirm()

  async function remove(p) {
    const ok = await confirm({
      title: 'Delete this payment?', tone: 'danger', confirmLabel: 'Delete',
      body: <p><b>{fmtINR(p.amount)}</b> to {p.worker}, {modeName(p.mode)}, {fmtDate(p.date)}. The balance to give goes up again.</p>,
    })
    if (!ok) return
    try {
      await deleteWorkerPayment(p.id)
      toast.success('Payment deleted')
    } catch (e) {
      toast.error(errorText(e, 'Could not delete'))
    }
    onChanged()
  }

  return (
    <>
      <Totals data={account} />
      <Opening key={account.id} account={account} canManage={canManage} onChanged={onChanged} />
      <div className="grid md:grid-cols-[1.35fr_1fr] md:divide-x divide-gray-200 dark:divide-white/10">
        <section className="px-4 sm:px-5 py-4 min-w-0">
          <h3 className={`text-sm font-bold ${strong}`}>Work done <span className={`font-normal ${muted}`}>· {account.jobs.length} job{account.jobs.length === 1 ? '' : 's'}</span></h3>
          {!account.jobs.length && <p className={`py-4 ${muted}`}>No work counted from {fmtDate(account.start)} yet.</p>}
          {account.jobs.map((j) => (
            <div key={`${j.customer_id}-${j.job}`} className={row}>
              <div className="min-w-0">
                <p className={`text-sm ${strong}`}><b>{j.customer || 'Unnamed'}</b> · {j.label}</p>
                <p className={muted}>{[fmtDate(j.date), j.city, j.how].filter(Boolean).join(' · ')}</p>
              </div>
              <b className={`text-sm tabular-nums ${j.amount == null ? 'text-amber-700 dark:text-amber-400' : strong}`}>{j.amount == null ? '?' : fmtINR(j.amount)}</b>
            </div>
          ))}
        </section>
        <section className="px-4 sm:px-5 py-4 min-w-0 border-t md:border-t-0 border-gray-200 dark:border-white/10">
          <h3 className={`text-sm font-bold ${strong}`}>Money given</h3>
          {!account.payments.length && <p className={`py-4 ${muted}`}>Nothing entered yet.</p>}
          {account.payments.map((p) => (
            <div key={p.id} className={row}>
              <div className="min-w-0">
                <p className={`text-sm ${strong}`}><b className="tabular-nums">{fmtINR(p.amount)}</b> · {modeName(p.mode)}</p>
                <p className={`${muted} break-words`}>{[fmtDate(p.date), p.note, p.by_name && `by ${p.by_name}`].filter(Boolean).join(' · ')}</p>
                {!p.counted && <p className="text-[12px] text-amber-700 dark:text-amber-400">Before {fmtDate(account.start)}: not counted</p>}
              </div>
              <span className="flex flex-shrink-0">
                <button type="button" onClick={() => onEdit(p)} aria-label={`Edit ${fmtINR(p.amount)} payment`} className={icon}><Pencil className="w-4 h-4" /></button>
                {canManage && <button type="button" onClick={() => remove(p)} aria-label={`Delete ${fmtINR(p.amount)} payment`} className={`${icon} hover:!text-red-600`}><Trash2 className="w-4 h-4" /></button>}
              </span>
            </div>
          ))}
        </section>
      </div>
      {dialog}
    </>
  )
}
