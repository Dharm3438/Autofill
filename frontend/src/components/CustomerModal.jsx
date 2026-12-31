import { useState, useEffect, useRef } from 'react'
import AmountInput from './AmountInput'
import { X, UserPlus, Pencil, Check, CheckCircle2, AlertCircle, Loader2 } from 'lucide-react'
import { createCustomer, updateCustomer, checkUnique, getZones } from '../api/customers'
import { useCatalog } from '../context/CatalogContext'
import { useAuth } from '../context/AuthContext'
import { PERM, isDealerScoped } from '../utils/access'
import toast from 'react-hot-toast'
import ComboBox from './ComboBox'
import { Change } from './ConfirmDialog'
import { useConfirm } from '../utils/useConfirm'
import {
  SECTIONS, NEW_DEFAULTS, NUMERIC, NUMBER_INPUT, toForm, toPayload, selectOptions as catalogOptions,
  comboOptions, cityDistrict,
  FIELD_RULES, customerType, cleanInput, storedValue, fieldError, inputAttrs,
} from '../utils/customerFields'

// Required fields an edit may leave blank while the customer still lacks them
// (EDIT_MAY_STAY_BLANK in backend/app/models/customer.py).
const EDIT_MAY_STAY_BLANK = ['CONSUMER_AADHAR']

const fieldBase = 'w-full px-3 text-[13px] rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#0f1713] text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50 transition-colors'
const inputCls = `${fieldBase} h-9`
const selectCls = `${inputCls} cursor-pointer`
const btn = 'inline-flex items-center justify-center gap-1.5 h-9 px-4 rounded-lg text-[13px] font-semibold transition-colors disabled:opacity-60 disabled:cursor-not-allowed whitespace-nowrap'
const btnPrimary = `${btn} bg-[#1a3a2a] text-white hover:bg-[#24503a] dark:bg-emerald-500 dark:text-[#0f2419] dark:hover:bg-emerald-400`
const btnGhost = `${btn} border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/10`

export default function CustomerModal({ customer, onClose, onSaved }) {
  const { can, user } = useAuth()
  // A dealer's new customers are always under their own dealer (the server
  // sets it too), so the form starts with it filled in.
  const [form, setForm] = useState(() => (
    !customer && isDealerScoped(user) && user?.dealer_name ? { ...NEW_DEFAULTS, DEALER_NAME: user.dealer_name } : NEW_DEFAULTS
  ))
  const [loading, setLoading] = useState(false)
  // Problems shown under each field: { CONSUMER_NO: 'Must be exactly 12 digits…' }
  const [errors, setErrors] = useState({})
  // Last "already used?" answer per field: { CONSUMER_PHONE: { value, type, problem } }.
  // Leaving a field again with the same value reuses it instead of asking again.
  const uniqueAnswers = useRef({})
  // The latest form values, for code that finishes after an await.
  const formRef = useRef(form)
  useEffect(() => { formRef.current = form })
  const isEdit = Boolean(customer)
  const { values: catalogValues, warrantyFor, items: catalogItems } = useCatalog()
  const showDocuments = isEdit && can(PERM.DOCUMENTS_MANAGE)
  const sections = SECTIONS.filter(s => !s.documentsOnly || showDocuments)

  // Editing: the values as the form opened them (as the API stores them). A
  // save sends only the fields that differ, with these as `base`, so the
  // server can tell if someone else changed one of them meanwhile.
  const baseRef = useRef(null)
  const [confirm, confirmDialog] = useConfirm()
  // The scrolling field list, each part's box in it, and the part on screen.
  const scrollRef = useRef(null)
  const sectionRefs = useRef([])
  const [activeSection, setActiveSection] = useState(0)
  // Suggestions for the Zone box (U, R1, R2 + zones already saved). Typing
  // anything else is fine; once saved it is suggested from then on.
  const [zones, setZones] = useState(['U', 'R1', 'R2'])
  useEffect(() => {
    let alive = true
    getZones().then(res => { if (alive && Array.isArray(res.data?.data)) setZones(res.data.data) }).catch(() => {})
    return () => { alive = false }
  }, [])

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

  const duplicateMessage = (key, type) =>
    `This ${FIELD_RULES[key].name} already belongs to another ${FIELD_RULES[key].perType ? `${type} ` : ''}customer`

  // On leaving a field: its format (no request), then — for the unique fields
  // only — whether another customer already has it. No request when the value
  // is blank or badly formatted, already checked, or (editing) still this
  // customer's own saved value.
  async function handleBlur(key) {
    const rule = FIELD_RULES[key]
    if (!rule) return
    const format = fieldError(key, form[key])
    const v = storedValue(key, form[key])
    const type = customerType(form.INSTALLATION_TYPE)
    const own = isEdit && v === storedValue(key, customer[key])
      && (!rule.perType || type === customerType(customer.INSTALLATION_TYPE))
    if (format || !rule.unique || !v || own) {
      setErrors(e => ({ ...e, [key]: format }))
      return
    }
    const cached = uniqueAnswers.current[key]
    if (cached?.value === v && cached.type === type) {
      setErrors(e => ({ ...e, [key]: cached.problem }))
      return
    }
    let problem = ''
    try {
      const res = await checkUnique(rule.unique, v, isEdit ? customer.id : null, type)
      problem = res.data.exists ? duplicateMessage(key, type) : ''
      uniqueAnswers.current[key] = { value: v, type, problem }
    } catch {
      // Can't tell right now; the save checks again anyway.
    }
    // Only if the form still holds what was checked (typing may have moved on).
    const now = formRef.current
    if (storedValue(key, now[key]) === v && customerType(now.INSTALLATION_TYPE) === type) setErrors(e => ({ ...e, [key]: problem }))
  }

  // Residential ↔ Commercial: the person's numbers are checked again, for that type.
  useEffect(() => {
    Object.keys(FIELD_RULES).filter(k => FIELD_RULES[k].perType && storedValue(k, form[k])).forEach(handleBlur)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only when the type changes
  }, [form.INSTALLATION_TYPE])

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
        const type = customerType(form.INSTALLATION_TYPE)
        const found = Object.fromEntries(clashing.filter(k => FIELD_RULES[k]).map(k => [k, duplicateMessage(k, type)]))
        clashing.forEach(k => { uniqueAnswers.current[k] = { value: storedValue(k, form[k]), type, problem: found[k] } })
        showProblems(found, err.response.data.detail)
      } else {
        toast.error(err.response?.data?.detail || 'Something went wrong')
      }
    } finally {
      setLoading(false)
    }
  }

  const sectionInfo = sections.map(section => {
    const required = section.fields.filter(f => isRequired(f) && f.kind !== 'check' && !f.derived)
    const filled = required.filter(f => String(form[f.key] ?? '').trim() !== '').length
    const problems = section.fields.filter(f => errors[f.key]).length
    return { title: section.title, required: required.length, filled, problems }
  })
  const requiredLeft = sectionInfo.reduce((n, s) => n + s.required - s.filled, 0)
  const problemCount = sectionInfo.reduce((n, s) => n + s.problems, 0)

  // A section picked in the nav stays marked while the window scrolls to it
  // (short last sections would otherwise mark the last one).
  const pinned = useRef(null)
  const pinTimer = useRef(null)
  function goTo(i) {
    const box = scrollRef.current
    const el = sectionRefs.current[i]
    if (!box || !el) return
    pinned.current = i
    setActiveSection(i)
    box.scrollTo({ top: el.offsetTop - 16, behavior: 'smooth' })
    clearTimeout(pinTimer.current)
    pinTimer.current = setTimeout(() => { pinned.current = null }, 900)
  }

  // The nav follows the part on screen.
  function onScroll() {
    const box = scrollRef.current
    if (!box) return
    if (pinned.current !== null) {
      // Still on the way to the picked section: let it settle first.
      clearTimeout(pinTimer.current)
      pinTimer.current = setTimeout(() => { pinned.current = null }, 150)
      return
    }
    const atEnd = box.scrollTop + box.clientHeight >= box.scrollHeight - 4
    let current = 0
    sectionRefs.current.forEach((el, i) => { if (el && el.offsetTop - 80 <= box.scrollTop) current = i })
    setActiveSection(atEnd ? sections.length - 1 : current)
  }

  const errorCls = 'border-red-400 dark:border-red-500 focus:border-red-400 dark:focus:border-red-500 focus:ring-red-500/20'

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-0 sm:p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? 'Edit customer' : 'Add customer'}
        className="bg-gray-50 dark:bg-[#121a16] sm:rounded-2xl shadow-2xl w-full max-w-5xl h-full sm:h-[min(92vh,880px)] flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center gap-3 px-4 sm:px-6 h-16 flex-shrink-0 bg-white dark:bg-[#16201b] border-b border-gray-200 dark:border-white/10">
          <div className="w-9 h-9 rounded-xl bg-[#1a3a2a]/10 dark:bg-emerald-500/15 flex items-center justify-center flex-shrink-0">
            {isEdit
              ? <Pencil className="w-[18px] h-[18px] text-[#1a3a2a] dark:text-emerald-400" />
              : <UserPlus className="w-[18px] h-[18px] text-[#1a3a2a] dark:text-emerald-400" />}
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="text-base font-semibold leading-tight text-gray-900 dark:text-gray-100 truncate">
              {isEdit ? `Edit ${customer.CONSUMER_NAME || 'customer'}` : 'Add customer'}
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
              {isEdit
                ? ([customer.CONSUMER_NO && `Consumer no ${customer.CONSUMER_NO}`, customer.CONSUMER_PHONE].filter(Boolean).join(' · ') || 'Change what you need, then Save')
                : <>Fields marked <span className="text-red-500">*</span> are required</>}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="p-2 -mr-2 rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-600 dark:text-gray-500 dark:hover:bg-white/10 dark:hover:text-gray-300 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex-1 min-h-0 flex flex-col">
          <div className="flex-1 min-h-0 flex">
            {/* Parts of the form (computers / tablets) */}
            <nav aria-label="Form parts" className="hidden md:flex flex-col w-56 flex-shrink-0 border-r border-gray-200 dark:border-white/10 bg-white/60 dark:bg-white/[0.02] p-3 gap-1 overflow-y-auto">
              {sectionInfo.map((s, i) => {
                const done = s.required > 0 && s.filled === s.required && !s.problems
                const on = activeSection === i
                return (
                  <button
                    key={s.title}
                    type="button"
                    onClick={() => goTo(i)}
                    aria-current={on ? 'true' : undefined}
                    className={`w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors ${on
                      ? 'bg-white dark:bg-white/10 shadow-sm ring-1 ring-gray-200 dark:ring-white/10'
                      : 'hover:bg-white/70 dark:hover:bg-white/5'}`}
                  >
                    <span className={`w-6 h-6 rounded-full flex-shrink-0 flex items-center justify-center text-[11px] font-bold ${s.problems
                      ? 'bg-red-100 text-red-600 dark:bg-red-500/15 dark:text-red-300'
                      : done
                        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300'
                        : on
                          ? 'bg-[#1a3a2a] text-white dark:bg-emerald-500 dark:text-[#0f2419]'
                          : 'bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400'}`}
                    >
                      {s.problems ? '!' : done ? <Check className="w-3.5 h-3.5" /> : i + 1}
                    </span>
                    <span className="min-w-0">
                      <span className={`block text-[13px] font-medium truncate ${on ? 'text-[#1a3a2a] dark:text-emerald-300' : 'text-gray-700 dark:text-gray-200'}`}>{s.title}</span>
                      <span className={`block text-[11px] ${s.problems ? 'text-red-500 dark:text-red-400' : 'text-gray-400 dark:text-gray-500'}`}>
                        {s.problems
                          ? `${s.problems} to fix`
                          : s.required
                            ? `${s.filled} of ${s.required} required`
                            : 'Optional'}
                      </span>
                    </span>
                  </button>
                )
              })}
            </nav>

            {/* The fields */}
            <div ref={scrollRef} onScroll={onScroll} data-scroll-container className="relative flex-1 min-w-0 overflow-y-auto p-3 sm:p-5 space-y-4">
              {sections.map((section, i) => {
                const info = sectionInfo[i]
                return (
                  <section
                    key={section.title}
                    ref={el => { sectionRefs.current[i] = el }}
                    className="rounded-xl border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b]"
                  >
                    <div className="flex items-center justify-between gap-2 px-4 sm:px-5 pt-4 pb-1">
                      <h3 className="flex items-center gap-2 text-[14px] font-semibold text-gray-900 dark:text-white">
                        <span className="w-5 h-5 rounded-full bg-[#1a3a2a] dark:bg-emerald-500 text-white dark:text-[#0f2419] text-[11px] font-bold flex items-center justify-center">{i + 1}</span>
                        {section.title}
                      </h3>
                      {info.required > 0 && (
                        <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full tabular-nums ${info.filled === info.required
                          ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300'
                          : 'bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400'}`}
                        >
                          {info.filled}/{info.required} required
                        </span>
                      )}
                    </div>

                    <div className="px-4 sm:px-5 pt-2 pb-4 sm:pb-5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-4 gap-y-3.5">
                      {section.fields.map(field => (
                        <div
                          key={field.key}
                          className={`min-w-0 ${field.type === 'textarea' ? 'col-span-full' : field.span === 2 ? 'sm:col-span-2' : ''}`}
                        >
                          <label htmlFor={`field-${field.key}`} className="flex items-center gap-1 text-[12px] font-medium text-gray-600 dark:text-gray-300 mb-1">
                            {field.label}
                            {isRequired(field) && <span className="text-red-500 dark:text-red-400">*</span>}
                            {field.derived && (
                              <span className="ml-1 text-[10px] font-semibold uppercase tracking-wide px-1.5 py-px rounded bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400">Auto</span>
                            )}
                          </label>

                          {field.type === 'combo' ? (
                            <ComboBox
                              id={`field-${field.key}`}
                              value={form[field.key]}
                              onChange={val => set(field.key, val)}
                              onPick={field.catalog === 'city' ? pickCity : undefined}
                              options={comboOptions(field, form, catalogItems)}
                              required={isRequired(field)}
                              emptyLabel={field.emptyLabel}
                              className={inputCls}
                            />
                          ) : field.kind === 'check' ? (
                            <label className="flex items-center gap-2.5 h-9 px-3 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#0f1713] cursor-pointer select-none hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40">
                              <input
                                id={`field-${field.key}`}
                                type="checkbox"
                                checked={form[field.key] === true}
                                onChange={e => set(field.key, e.target.checked)}
                                className="w-4 h-4 rounded accent-[#1a3a2a] dark:accent-emerald-500"
                              />
                              <span className="text-[13px] text-gray-700 dark:text-gray-200 truncate">{field.hint}</span>
                            </label>
                          ) : field.type === 'textarea' ? (
                            <textarea
                              id={`field-${field.key}`}
                              rows={3}
                              maxLength={2000}
                              value={form[field.key]}
                              onChange={e => set(field.key, e.target.value)}
                              placeholder={field.hint || ''}
                              className={`${fieldBase} py-2 resize-y`}
                            />
                          ) : field.type === 'select' ? (
                            <select
                              id={`field-${field.key}`}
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
                          ) : field.derived ? (
                            <div
                              id={`field-${field.key}`}
                              className="h-9 px-3 flex items-center rounded-lg bg-gray-50 dark:bg-white/[0.03] border border-dashed border-gray-200 dark:border-white/10 text-[13px] tabular-nums text-gray-500 dark:text-gray-400"
                            >
                              {derivedPreview(field.key) || <span className="text-gray-300 dark:text-gray-600">Filled in on save</span>}
                            </div>
                          ) : (
                            <>
                              {field.kind === 'money' ? (
                                <AmountInput
                                  id={`field-${field.key}`}
                                  {...(field.input || {})}
                                  required={isRequired(field)}
                                  value={form[field.key]}
                                  onChange={v => set(field.key, v)}
                                  onBlur={() => handleBlur(field.key)}
                                  placeholder={field.hint || ''}
                                  aria-invalid={Boolean(errors[field.key])}
                                  className={errors[field.key] ? `${inputCls} ${errorCls}` : inputCls}
                                />
                              ) : (
                                <input
                                  id={`field-${field.key}`}
                                  type={field.kind === 'date' ? 'date' : NUMERIC[field.kind] ? 'number' : field.type === 'suggest' ? 'text' : field.type || 'text'}
                                  list={field.type === 'suggest' ? `options-${field.key}` : undefined}
                                  autoComplete={field.type === 'suggest' ? 'off' : undefined}
                                  {...(NUMBER_INPUT[field.kind] || {})}
                                  {...inputAttrs(field.key)}
                                  {...(field.input || {})}
                                  required={isRequired(field)}
                                  value={form[field.key]}
                                  onChange={e => set(field.key, cleanInput(field.key, e.target.value))}
                                  onBlur={() => handleBlur(field.key)}
                                  placeholder={field.hint || ''}
                                  aria-invalid={Boolean(errors[field.key])}
                                  className={errors[field.key] ? `${inputCls} ${errorCls}` : inputCls}
                                />
                              )}
                              {field.type === 'suggest' && (
                                <datalist id={`options-${field.key}`}>
                                  {zones.map(z => <option key={z} value={z} />)}
                                </datalist>
                              )}
                              {errors[field.key] && (
                                <p className="mt-1 text-[11px] text-red-500 dark:text-red-400">{errors[field.key]}</p>
                              )}
                            </>
                          )}
                        </div>
                      ))}
                    </div>
                  </section>
                )
              })}
            </div>
          </div>

          {/* Footer */}
          <div className="flex items-center gap-2 sm:gap-3 px-4 sm:px-6 py-3 flex-shrink-0 bg-white dark:bg-[#16201b] border-t border-gray-200 dark:border-white/10">
            <p className="flex-1 min-w-0 flex items-center gap-1.5 text-[12px] truncate">
              {problemCount ? (
                <span className="inline-flex items-center gap-1.5 font-medium text-red-600 dark:text-red-400">
                  <AlertCircle className="w-4 h-4 flex-shrink-0" />
                  {problemCount} field{problemCount === 1 ? '' : 's'} to fix
                </span>
              ) : requiredLeft ? (
                <span className="font-medium text-amber-700 dark:text-amber-400">
                  {requiredLeft} required field{requiredLeft === 1 ? '' : 's'} left
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 font-medium text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
                  Ready to save
                </span>
              )}
            </p>
            <button type="button" onClick={onClose} className={btnGhost}>Cancel</button>
            <button type="submit" disabled={loading} className={btnPrimary}>
              {loading && <Loader2 className="w-4 h-4 animate-spin" />}
              {loading ? 'Saving…' : isEdit ? 'Save changes' : 'Add customer'}
            </button>
          </div>
        </form>
        {confirmDialog}
      </div>
    </div>
  )
}
