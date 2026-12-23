// Pieces shared by the Agreement and Documents windows.
import { useState } from 'react'
import { Check, Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { updateCustomer } from '../api/customers'
import CustomerFieldInput, { readFields } from './CustomerFieldInput'

export const errorText = (err, fallback) => {
  const detail = err.response?.data?.detail
  return (typeof detail === 'string' && detail) || detail?.message || fallback
}

export const outlineBtn =
  'inline-flex items-center justify-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-white/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors'
export const solidBtn =
  'inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 disabled:cursor-not-allowed transition-colors'

// Tap to choose a file, or drop one here.
export function DropBox({ icon: Icon, title, hint, busy, onClick, onFile }) {
  const [over, setOver] = useState(false)
  return (
    <button
      type="button" onClick={onClick} disabled={busy}
      onDragOver={(e) => { e.preventDefault(); setOver(true) }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); if (!busy) onFile(e.dataTransfer.files[0]) }}
      className={`w-full flex flex-col items-center gap-1 rounded-xl border-2 border-dashed px-4 py-4 text-center transition-colors ${over
        ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-500/10'
        : 'border-gray-300 dark:border-white/15 hover:border-[#1a3a2a]/50 hover:bg-gray-50 dark:hover:bg-white/5'}`}
    >
      {busy ? <Loader2 className="w-5 h-5 animate-spin text-[#1a3a2a] dark:text-emerald-300" />
        : <Icon className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-300" />}
      <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{title}</span>
      <span className="text-xs text-gray-500 dark:text-gray-400">{hint}</span>
    </button>
  )
}

export function Section({ title, done, children }) {
  return (
    <section>
      <h3 className="flex items-center gap-2 mb-2.5 text-sm font-semibold text-gray-900 dark:text-gray-100">
        {title}
        {done && (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
            <Check className="w-3.5 h-3.5" /> {done}
          </span>
        )}
      </h3>
      {children}
    </section>
  )
}

// What the server works out itself: where to set it instead.
const DERIVED_HELP = {
  INVERTER_GUARANTEE: 'comes from the Inverter Make. Pick one, or ask an admin to set its warranty in Dropdown Lists.',
  PANEL_GUARANTEE: 'comes from the Panel Company. Pick one, or ask an admin to set its warranty in Dropdown Lists.',
  INSTALLATION_DATE: 'is set when the Inverter and Solar Panel steps are ticked in Manage.',
}

// What a blank agreement cost starts as: the system cost for a bank loan (the
// bank sees the real price), else the usual amount. Only a suggestion.
const DEFAULT_AGREEMENT_COST = 160000
function suggestedCost(customer) {
  if (!customer.BANK_LOAN) return { value: String(DEFAULT_AGREEMENT_COST), note: 'The usual amount. Check it, then save.' }
  return customer.SYSTEM_COST > 0
    ? { value: String(customer.SYSTEM_COST), note: 'Bank loan: same as the system cost. Check it, then save.' } : null
}

/**
 * The blank details, each with its own box; any may wait. Only the agreement
 * cost starts filled in (`suggestedCost`): nothing is saved until the user
 * presses Save, and they can change or clear it first. `fields` = customer form fields (utils/customerFields.js);
 * `notes` = {key, label} that can't be typed here; `usedIn` = key -> document names.
 */
export function MissingDetailsForm({ customer, fields, notes = [], usedIn = {}, canEdit, onSaved, reload }) {
  const [typed, setTyped] = useState({})
  const [errors, setErrors] = useState({})
  const [saving, setSaving] = useState(false)
  if (!fields.length && !notes.length) return null
  const count = fields.length + notes.length
  const cost = fields.some((f) => f.key === 'AGREEMENT_SYSTEM_COST') ? suggestedCost(customer) : null
  const values = { ...(cost && { AGREEMENT_SYSTEM_COST: cost.value }), ...typed }   // a cleared box ('') stays blank

  async function save(e) {
    e.preventDefault()
    // Save what is known now; the rest can wait.
    const { data, errors: errs } = readFields(fields, values, () => false)
    setErrors(errs)
    if (Object.keys(errs).length) return
    if (!Object.keys(data).length) { toast.error('Fill in at least one detail'); return }
    setSaving(true)
    try {
      // `base`: these were blank when shown, so a value someone else typed
      // meanwhile is never overwritten.
      const base = Object.fromEntries(Object.keys(data).map((k) => [k, null]))
      const res = await updateCustomer(customer.id, { ...data, base })
      onSaved?.(res.data.data)
      setTyped({})
      await reload()
      toast.success('Details saved')
    } catch (err) {
      if (err.response?.data?.conflict) {
        toast.error('Someone else just filled in these details. Check them and try again.')
        await reload()
      } else toast.error(errorText(err, 'Failed to save'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <form onSubmit={save} noValidate className="mb-4 rounded-xl border border-amber-300 bg-amber-50/60 dark:border-amber-500/30 dark:bg-amber-500/10 p-4">
      <p className="mb-3 text-sm font-medium text-amber-900 dark:text-amber-200">
        {count === 1 ? '1 detail is missing' : `${count} details are missing`}
      </p>
      <div className="grid sm:grid-cols-2 gap-3">
        {fields.map((field) => (
          <div key={field.key}>
            <label htmlFor={`doc-${field.key}`} className="block mb-1 text-xs font-semibold text-gray-700 dark:text-gray-200">{field.label}</label>
            <CustomerFieldInput
              id={`doc-${field.key}`} field={field} values={values} error={errors[field.key]}
              value={values[field.key] ?? ''}
              onChange={(v) => { setTyped((p) => ({ ...p, [field.key]: v })); setErrors((p) => ({ ...p, [field.key]: '' })) }}
            />
            {errors[field.key] && <p className="mt-1 text-xs text-red-600 dark:text-red-300">{errors[field.key]}</p>}
            {cost && field.key === 'AGREEMENT_SYSTEM_COST' && values[field.key] === cost.value && (
              <p className="mt-1 text-xs text-amber-800 dark:text-amber-200">{cost.note}</p>
            )}
            {usedIn[field.key]?.length > 0 && <p className="mt-1 text-xs text-gray-600 dark:text-gray-400">For {usedIn[field.key].join(', ')}</p>}
          </div>
        ))}
      </div>
      {notes.map((n) => (
        <p key={n.key} className="mt-3 text-xs text-gray-700 dark:text-gray-300">
          <b>{n.label}</b> {DERIVED_HELP[n.key] || 'is worked out from the other details.'}
        </p>
      ))}
      {fields.length > 0 && (
        <div className="mt-3 flex justify-end">
          {canEdit
            ? <button type="submit" disabled={saving} className={solidBtn}>{saving && <Loader2 className="w-4 h-4 animate-spin" />} Save details</button>
            : <p className="text-xs text-gray-600 dark:text-gray-300">Ask someone who can edit customers to fill these in.</p>}
        </div>
      )}
    </form>
  )
}
