import { useState, useEffect, useRef } from 'react'
import AmountInput from './AmountInput'
import { X, UserPlus, Pencil } from 'lucide-react'
import { createCustomer, updateCustomer, checkUnique } from '../api/customers'
import { useCatalog } from '../context/CatalogContext'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import toast from 'react-hot-toast'
import ComboBox from './ComboBox'
import { Change } from './ConfirmDialog'
import { useConfirm } from '../utils/useConfirm'
import {
  SECTIONS, NEW_DEFAULTS, NUMERIC, NUMBER_INPUT, toForm, toPayload, selectOptions as catalogOptions,
  comboOptions, cityDistrict,
  FIELD_RULES, cleanInput, storedValue, fieldError, inputAttrs,
} from '../utils/customerFields'

// Required fields an edit may leave blank while the customer still lacks them
// (EDIT_MAY_STAY_BLANK in backend/app/models/customer.py).
const EDIT_MAY_STAY_BLANK = ['CONSUMER_AADHAR']

export default function CustomerModal({ customer, onClose, onSaved }) {
  const [form, setForm] = useState(NEW_DEFAULTS)
  const [loading, setLoading] = useState(false)
  // Problems shown under each field: { CONSUMER_NO: 'Must be exactly 12 digits…' }
  const [errors, setErrors] = useState({})
  // Last "already used?" answer per field: { CONSUMER_PHONE: { value, problem } }.
  // Leaving a field again with the same value reuses it instead of asking again.
  const uniqueAnswers = useRef({})
  // The latest form values, for code that finishes after an await.
  const formRef = useRef(form)
  useEffect(() => { formRef.current = form })
  const isEdit = Boolean(customer)
  const { can } = useAuth()
  const { values: catalogValues, warrantyFor, items: catalogItems } = useCatalog()
  const showDocuments = isEdit && can(PERM.DOCUMENTS_MANAGE)
  const sections = SECTIONS.filter(s => !s.documentsOnly || showDocuments)

  // Editing: the values as the form opened them (as the API stores them). A
  // save sends only the fields that differ, with these as `base`, so the
  // server can tell if someone else changed one of them meanwhile.
  const baseRef = useRef(null)
  const [confirm, confirmDialog] = useConfirm()

  useEffect(() => {
    if (customer) {
      const f = toForm(customer)
      setForm(f)
      baseRef.current = toPayload(f, showDocuments)
    }
  }, [customer, showDocuments])

  function set(key, val) {
    if (errors[key]) setErrors(e => ({ ...e, [key]: '' }))
    setForm(f => {
      const next = { ...f, [key]: val }
      // A new district drops a city that's listed under a different district.
      if (key === 'INSTALLATION_DISTRICT' && val.trim()) {
        const d = cityDistrict(f.INSTALLATION_CITY, catalogItems)
        if (d && d.toLowerCase() !== val.trim().toLowerCase()) next.INSTALLATION_CITY = ''
      }
      return next
    })
  }

  // Picking a city fills in its district when none is chosen yet.
  function pickCity(city) {
    const d = cityDistrict(city, catalogItems)
    if (d) setForm(f => (f.INSTALLATION_DISTRICT.trim() ? f : { ...f, INSTALLATION_DISTRICT: d }))
  }

  // Editing: an Aadhaar the customer doesn't have yet may stay blank so the
  // rest can be saved (once saved it can't be cleared). Every other required
  // field must be filled, on edit too. Same rule as the server.
  function isRequired(field) {
    if (!field.required) return false
    if (isEdit && EDIT_MAY_STAY_BLANK.includes(field.key)) return String(customer[field.key] ?? '').trim() !== ''
    return true
  }

  function selectOptions(field) {
    return catalogOptions(field, form[field.key], catalogValues)
  }

  // Preview of what the server will calculate on save.
  function derivedPreview(key) {
    if (key === 'INVERTER_GUARANTEE') return warrantyFor('inverter_make', form.INVERTER_MAKE)
    if (key === 'PANEL_GUARANTEE') return warrantyFor('panel_company', form.PANEL_COMPANY)
    if (key === 'TOTAL_PANEL_CAPACITY') {
      const w = parseInt(form.PANEL_WATT, 10)
      const q = parseInt(form.NO_OF_PANEL, 10)
      return w > 0 && q > 0 ? String(w * q) : ''
    }
    return ''
  }

  const duplicateMessage = key => `This ${FIELD_RULES[key].name} already belongs to another customer`

  // On leaving a field: its format (no request), then — for the unique fields
  // only — whether another customer already has it. No request when the value
  // is blank or badly formatted, already checked, or (editing) still this
  // customer's own saved value.
  async function handleBlur(key) {
    const rule = FIELD_RULES[key]
    if (!rule) return
    const format = fieldError(key, form[key])
    const v = storedValue(key, form[key])
    if (format || !rule.unique || !v || (isEdit && v === storedValue(key, customer[key]))) {
      setErrors(e => ({ ...e, [key]: format }))
      return
    }
    const cached = uniqueAnswers.current[key]
    if (cached?.value === v) {
      setErrors(e => ({ ...e, [key]: cached.problem }))
      return
    }
    let problem = ''
    try {
      const res = await checkUnique(rule.unique, v, isEdit ? customer.id : null)
      problem = res.data.exists ? duplicateMessage(key) : ''
      uniqueAnswers.current[key] = { value: v, problem }
    } catch {
      // Can't tell right now; the save checks again anyway.
    }
    // Only if the box still holds what was checked (typing may have moved on).
    if (storedValue(key, formRef.current[key]) === v) setErrors(e => ({ ...e, [key]: problem }))
  }

  // Mark these fields in red (and only these: a save is the latest word),
  // say so, and put the cursor in the first one.
  function showProblems(found, message = 'Please fix the highlighted fields') {
    setErrors(found)
    toast.error(message)
    document.getElementById(`field-${Object.keys(found)[0]}`)?.focus()
  }

  async function handleSubmit(e) {
    e.preventDefault()
    // Formats are checked here (no request). "Already used" is checked by the
    // save itself: the server looks at all unique fields in one query and,
    // if any clash, answers 409 with their names (handled below).
    const keys = sections.flatMap(sec => sec.fields.map(f => f.key)).filter(k => FIELD_RULES[k])
    const found = Object.fromEntries(keys.map(k => [k, fieldError(k, form[k])]).filter(([, p]) => p))
    if (Object.keys(found).length) {
      showProblems(found)
      return
    }
    await save(false)
  }

  // Only the fields changed since the form opened, plus what they were then.
  function editPayload(payload, force) {
    const base = baseRef.current || {}
    const changed = Object.keys(payload).filter(k => JSON.stringify(payload[k]) !== JSON.stringify(base[k] ?? null))
    return {
      ...Object.fromEntries(changed.map(k => [k, payload[k]])),
      base: Object.fromEntries(changed.map(k => [k, base[k] ?? null])),
      force,
    }
  }

  // Someone else changed a field this save also changes: show theirs → mine.
  // "Use mine" saves over theirs; "Keep theirs" (or closing) puts their values
  // in the form, keeping every other change made here.
  async function resolveConflict(d) {
    const fmt = v => (v === null || v === undefined || v === '' ? '—' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v))
    const useMine = await confirm({
      title: 'Someone else changed this customer',
      body: (
        <div className="space-y-2">
          <p className="text-sm text-gray-600 dark:text-gray-300">{d.detail}</p>
          <p className="text-xs text-gray-500 dark:text-gray-400">Their value → yours:</p>
          {d.changes.map(c => <Change key={c.field} label={c.label} from={fmt(c.theirs)} to={fmt(c.yours)} />)}
        </div>
      ),
      confirmLabel: 'Use mine',
      cancelLabel: 'Keep theirs',
    })
    if (useMine) return save(true)
    const latest = toForm(d.customer)
    const oldBase = baseRef.current || {}
    baseRef.current = toPayload(latest, showDocuments)
    // The form now starts from the latest saved record, so every field not
    // edited here takes its latest value too — else a field someone else
    // changed (but that didn't clash) would be sent back with its old value
    // and quietly undo their edit. Fields edited here stay as typed, except
    // the clashing ones, which take theirs.
    const clashing = new Set(d.changes.map(c => c.field))
    setForm(f => {
      const mine = toPayload(f, showDocuments)
      const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
      const next = { ...f }
      for (const key of Object.keys(latest)) {
        const untouched = !(key in mine) || same(mine[key], oldBase[key])
        if (untouched || clashing.has(key)) next[key] = latest[key]
      }
      return next
    })
    toast('Their values are in the form. Save again to keep your other changes.', { duration: 7000 })
  }

  async function save(force) {
    setLoading(true)
    // Only send document fields when they're on screen, so other roles never
    // submit them (a blank value would otherwise mean "clear it").
    const payload = toPayload(form, showDocuments)
    try {
      let res
      if (isEdit) {
        res = await updateCustomer(customer.id, editPayload(payload, force))
        toast.success('Customer updated')
      } else {
        res = await createCustomer(payload)
        toast.success('Customer added')
      }
      // The saved customer, so the list can update that row without refetching.
      onSaved(res.data?.data)
    } catch (err) {
      const clashing = err.response?.status === 409 ? err.response.data?.fields : null
      if (err.response?.status === 409 && err.response.data?.conflict === 'customer') {
        setLoading(false)
        await resolveConflict(err.response.data)
        return
      }
      if (clashing?.length) {
        const found = Object.fromEntries(clashing.filter(k => FIELD_RULES[k]).map(k => [k, duplicateMessage(k)]))
        clashing.forEach(k => { uniqueAnswers.current[k] = { value: storedValue(k, form[k]), problem: found[k] } })
        showProblems(found, err.response.data.detail)
      } else {
        toast.error(err.response?.data?.detail || 'Something went wrong')
      }
    } finally {
      setLoading(false)
    }
  }

  const inputCls = 'w-full px-3 py-2.5 rounded-lg border border-gray-200 dark:border-white/10 bg-gray-50 dark:bg-white/5 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50 focus:bg-white dark:focus:bg-white/10 transition-all'
  const readOnlyCls = 'w-full px-3 py-2.5 rounded-lg border border-gray-100 dark:border-white/5 bg-gray-100 dark:bg-white/[0.03] text-sm text-gray-400 dark:text-gray-500 cursor-not-allowed'
  const selectCls = `${inputCls} appearance-none cursor-pointer`

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 backdrop-blur-sm overflow-y-auto py-6 px-4">
      <div className="bg-white dark:bg-[#16201b] rounded-2xl shadow-2xl w-full max-w-3xl ring-1 ring-black/10 dark:ring-white/10 my-auto">

        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-5 bg-[#1a3a2a] rounded-t-2xl">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-white/15 flex items-center justify-center flex-shrink-0">
              {isEdit
                ? <Pencil className="w-5 h-5 text-white" />
                : <UserPlus className="w-5 h-5 text-white" />}
            </div>
            <div>
              <h2 className="font-semibold text-white text-base leading-tight">
                {isEdit ? 'Edit Customer' : 'Add New Customer'}
              </h2>
              <p className="text-white/60 text-xs mt-0.5">
                {isEdit ? 'Update the customer details below' : 'Fill in the customer details below'}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-xl bg-white/10 hover:bg-white/20 transition-colors"
          >
            <X className="w-4 h-4 text-white" />
          </button>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSubmit}>
          <div data-scroll-container className="px-6 py-5 space-y-5 max-h-[70vh] overflow-y-auto">
            {sections.map(section => {
              const Icon = section.icon
              return (
                <div key={section.title} className="rounded-xl border border-gray-200 dark:border-white/10">
                  {/* Section Header */}
                  <div className={`flex items-center gap-2.5 px-4 py-3 rounded-t-xl ${section.bg} dark:bg-white/5 border-b border-gray-200 dark:border-white/10`}>
                    <div className="w-7 h-7 rounded-lg bg-white dark:bg-white/10 flex items-center justify-center shadow-sm">
                      <Icon className={`w-4 h-4 ${section.color}`} />
                    </div>
                    <h3 className="text-sm font-semibold text-gray-800 dark:text-gray-100">{section.title}</h3>
                  </div>

                  {/* Section Fields */}
                  <div className="p-4 rounded-b-xl bg-white dark:bg-[#16201b] grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3">
                    {section.fields.map(field => (
                      <div key={field.key} className={field.span === 2 ? 'sm:col-span-2' : ''}>
                        <label className="block text-xs font-semibold text-gray-600 dark:text-gray-400 mb-1.5 uppercase tracking-wide">
                          {field.label}
                          {isRequired(field) && <span className="text-red-500 dark:text-red-400 ml-0.5 normal-case">*</span>}
                          {field.derived && <span className="ml-1 font-normal normal-case text-[10px] text-gray-400 dark:text-gray-500">(auto)</span>}
                        </label>

                        {field.type === 'combo' ? (
                          <ComboBox
                            value={form[field.key]}
                            onChange={val => set(field.key, val)}
                            onPick={field.catalog === 'city' ? pickCity : undefined}
                            options={comboOptions(field, form, catalogItems)}
                            required={isRequired(field)}
                            emptyLabel={field.emptyLabel}
                            className={inputCls}
                          />
                        ) : field.kind === 'check' ? (
                          <label className="flex items-center gap-2.5 px-3 py-2.5 rounded-lg border border-gray-200 dark:border-white/10 bg-gray-50 dark:bg-white/5 cursor-pointer select-none">
                            <input
                              type="checkbox"
                              checked={form[field.key] === true}
                              onChange={e => set(field.key, e.target.checked)}
                              className="w-4 h-4 rounded accent-[#1a3a2a] dark:accent-emerald-500"
                            />
                            <span className="text-sm text-gray-700 dark:text-gray-200">{field.hint}</span>
                          </label>
                        ) : field.type === 'textarea' ? (
                          <textarea
                            id={`field-${field.key}`}
                            rows={3}
                            maxLength={2000}
                            value={form[field.key]}
                            onChange={e => set(field.key, e.target.value)}
                            placeholder={field.hint || ''}
                            className={`${inputCls} resize-y`}
                          />
                        ) : field.type === 'select' ? (
                          <select
                            required={isRequired(field)}
                            value={form[field.key]}
                            onChange={e => set(field.key, e.target.value)}
                            className={selectCls}
                          >
                            <option value="">Select…</option>
                            {/* Hidden (deactivated) options aren't offered, but the
                                value this customer already has always is. */}
                            {selectOptions(field).map(o => (
                              <option key={o.value} value={o.value}>{o.label}</option>
                            ))}
                          </select>
                        ) : (
                          <>
                            {field.kind === 'money' && !field.derived ? (
                              <AmountInput
                                id={`field-${field.key}`}
                                {...(field.input || {})}
                                required={isRequired(field)}
                                value={form[field.key]}
                                onChange={v => set(field.key, v)}
                                onBlur={() => handleBlur(field.key)}
                                placeholder={field.hint || ''}
                                aria-invalid={Boolean(errors[field.key])}
                                className={
                                  errors[field.key]
                                    ? `${inputCls} border-red-400 dark:border-red-500 focus:border-red-400 dark:focus:border-red-500`
                                    : inputCls
                                }
                              />
                            ) : (
                            <input
                              id={`field-${field.key}`}
                              type={field.kind === 'date' ? 'date' : NUMERIC[field.kind] ? 'number' : field.type || 'text'}
                              {...(NUMBER_INPUT[field.kind] || {})}
                              {...inputAttrs(field.key)}
                              {...(field.input || {})}
                              required={isRequired(field)}
                              readOnly={field.derived}
                              value={field.derived ? derivedPreview(field.key) : form[field.key]}
                              onChange={field.derived ? undefined : e => set(field.key, cleanInput(field.key, e.target.value))}
                              onBlur={() => handleBlur(field.key)}
                              placeholder={field.hint || ''}
                              aria-invalid={Boolean(errors[field.key])}
                              className={
                                field.derived
                                  ? readOnlyCls
                                  : errors[field.key]
                                    ? `${inputCls} border-red-400 dark:border-red-500 focus:border-red-400 dark:focus:border-red-500`
                                    : inputCls
                              }
                            />
                            )}
                            {errors[field.key] && (
                              <p className="mt-1 text-xs text-red-500 dark:text-red-400">{errors[field.key]}</p>
                            )}
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )
            })}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-end gap-3 px-6 py-4 border-t border-gray-100 dark:border-white/10 bg-gray-50 dark:bg-white/5 rounded-b-2xl">
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2.5 text-sm font-medium text-gray-600 dark:text-gray-300 bg-white dark:bg-white/5 border border-gray-200 dark:border-white/10 rounded-xl hover:bg-gray-50 dark:hover:bg-white/10 hover:border-gray-300 dark:hover:border-white/20 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className="px-6 py-2.5 bg-[#1a3a2a] text-white text-sm font-semibold rounded-xl hover:bg-[#2d5a3d] disabled:opacity-60 transition-colors shadow-sm"
            >
              {loading ? 'Saving…' : isEdit ? 'Save Changes' : 'Add Customer'}
            </button>
          </div>
        </form>
        {confirmDialog}
      </div>
    </div>
  )
}
