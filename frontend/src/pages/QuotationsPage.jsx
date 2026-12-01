import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { FileText, Download, MessageCircle, Check, Save, Plus, Trash2, Search, RefreshCw } from 'lucide-react'
import toast from 'react-hot-toast'
import { listQuotations, createQuotation, updateQuotation, deleteQuotation } from '../api/quotations'
import { useCatalog } from '../context/CatalogContext'
import { apiError } from '../utils/authForm'
import { fmtINR, fmtDate } from '../utils/format'
import {
  drawQuotationPreview, quotationPdfFile, subsidyForKw, COMPANY,
} from '../utils/quotationPdf'

// Admin Quotations page: fill in a prospect's details and the system offered,
// see the real PDF as you type, then download it or share it on WhatsApp.
// Every quotation that is downloaded / shared is saved (POST/PUT
// /api/quotations) so it can be opened again from the list.

const card = 'bg-white dark:bg-[#16201b] rounded-2xl border border-gray-200 dark:border-white/10 shadow-sm'
const muted = 'text-gray-500 dark:text-gray-400'
const input = 'w-full px-3 py-2 text-sm rounded-xl border border-gray-200 dark:border-white/10 bg-white dark:bg-[#0f1713] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25'
const btn = 'inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed'
const btnPrimary = `${btn} bg-[#1a3a2a] text-white hover:bg-[#24503a]`
const btnGhost = `${btn} border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5`

const PANEL_TYPES = ['Mono Bifacial TOPCON', 'Mono Bifacial TOPCON DCR', 'Mono PERC', 'Mono PERC DCR']

function today() {
  const d = new Date()
  const pad = (v) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const EMPTY = {
  customer_name: '', address: '', mobile: '', date: '',
  system_kw: '', inverter_make: '', inverter_kw: '', inverter_warranty: '10 YEAR',
  panel_company: '', panel_watt: '', no_of_panels: '', panel_type: PANEL_TYPES[0], panel_warranty: '30 YEAR',
  monthly_units: '', total_pay: '', subsidy: '',
}

// "3 kW" / "550" (catalog text) or a number → number, else NaN.
const toNum = (v) => parseFloat(String(v ?? '').replace(/[^\d.]/g, ''))
const toInt = (v) => parseInt(String(v ?? '').replace(/[^\d]/g, ''), 10)

function toPayload(f) {
  return {
    customer_name: f.customer_name.trim(),
    address: f.address.trim() || null,
    mobile: f.mobile.replace(/\D/g, '') || null,
    date: f.date,
    system_kw: toNum(f.system_kw),
    inverter_make: f.inverter_make,
    inverter_kw: toNum(f.inverter_kw),
    inverter_warranty: f.inverter_warranty.trim() || null,
    panel_company: f.panel_company,
    panel_watt: toInt(f.panel_watt),
    no_of_panels: toInt(f.no_of_panels),
    panel_type: f.panel_type.trim() || null,
    panel_warranty: f.panel_warranty.trim() || null,
    monthly_units: toInt(f.monthly_units),
    total_pay: toInt(f.total_pay),
    subsidy: toInt(f.subsidy) || 0,
  }
}

// First thing missing / wrong, as a sentence; null when the quotation is complete.
function problem(f) {
  const p = toPayload(f)
  if (!p.customer_name) return 'Enter the customer name'
  if (p.mobile && p.mobile.length !== 10) return 'Mobile must be 10 digits'
  if (!p.date) return 'Pick the date'
  if (!(p.system_kw > 0)) return 'Enter the system size (kW)'
  if (!p.inverter_make) return 'Pick the inverter company'
  if (!(p.inverter_kw > 0)) return 'Pick the inverter capacity'
  if (!p.panel_company) return 'Pick the panel company'
  if (!(p.panel_watt > 0)) return 'Pick the panel watt'
  if (!(p.no_of_panels > 0)) return 'Enter the number of panels'
  if (!(p.monthly_units > 0)) return 'Enter the approximate units per month'
  if (!(p.total_pay > 0)) return 'Enter the total price'
  if (p.subsidy > p.total_pay) return "Subsidy can't be more than the total price"
  return null
}

function fromSaved(q) {
  const s = (v) => (v === null || v === undefined ? '' : String(v))
  return Object.fromEntries(Object.keys(EMPTY).map((k) => [k, s(q[k])]))
}

function waNumber(phone) {
  const d = (phone || '').replace(/\D/g, '')
  return d.length === 10 ? `91${d}` : d
}

function waMessage(p) {
  return [
    `Namaste ${p.customer_name},`,
    '',
    `Thank you for your interest. Here is our quotation for a ${p.system_kw} kW rooftop on-grid solar system.`,
    '',
    `Total price: Rs. ${p.total_pay.toLocaleString('en-IN')}/-`,
    `Subsidy (deposited in your account): Rs. ${p.subsidy.toLocaleString('en-IN')}/-`,
    `*Price after subsidy: Rs. ${(p.total_pay - p.subsidy).toLocaleString('en-IN')}/-*`,
    '',
    'I am sending the quotation PDF in the next message.',
    '',
    COMPANY.name,
    '9021958595, 9860151533',
  ].join('\n')
}

function downloadFile(file) {
  const url = URL.createObjectURL(file)
  const a = document.createElement('a')
  a.href = url
  a.download = file.name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

// Wide screens (Tailwind `lg`) show the preview beside the form; narrower
// ones show it under the Price card.
const WIDE_QUERY = '(min-width: 1024px)'
function useIsWide() {
  const [wide, setWide] = useState(() => typeof window !== 'undefined' && window.matchMedia(WIDE_QUERY).matches)
  useEffect(() => {
    const mq = window.matchMedia(WIDE_QUERY)
    const onChange = () => setWide(mq.matches)
    onChange()
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return wide
}

// Redraw the preview this long after the last change. Drawing on the canvas
// takes a few milliseconds and builds no PDF, so this only skips mid-word redraws.
const PREVIEW_DELAY_MS = 250

const canShareFiles = (() => {
  try {
    return typeof navigator !== 'undefined' && !!navigator.canShare
      && navigator.canShare({ files: [new File([''], 'q.pdf', { type: 'application/pdf' })] })
  } catch {
    return false
  }
})()

function Field({ label, hint, children, className = '' }) {
  return (
    <label className={`block ${className}`}>
      <span className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">{label}</span>
      {children}
      {hint && <span className={`block text-[11px] mt-1 ${muted}`}>{hint}</span>}
    </label>
  )
}

export default function QuotationsPage() {
  const { values, warrantyFor } = useCatalog()
  const [form, setForm] = useState(() => ({ ...EMPTY, date: today() }))
  const [editingId, setEditingId] = useState(null)
  const [savedJson, setSavedJson] = useState(null) // payload as last saved
  const [subsidyTouched, setSubsidyTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [list, setList] = useState([])
  const [listLoading, setListLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [messageSent, setMessageSent] = useState(false) // WhatsApp step 1 done
  const wide = useIsWide()

  const issue = problem(form)
  const payload = useMemo(() => toPayload(form), [form])
  const dirty = JSON.stringify(payload) !== savedJson

  const set = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }))

  // ── Saved list ──
  const loadList = useCallback(async (text) => {
    setListLoading(true)
    try {
      const res = await listQuotations(text)
      setList(res.data.data)
    } catch (err) {
      toast.error(apiError(err, "Couldn't load saved quotations"))
    } finally {
      setListLoading(false)
    }
  }, [])
  useEffect(() => {
    const t = setTimeout(() => loadList(search.trim()), search ? 300 : 0)
    return () => clearTimeout(t)
  }, [search, loadList])

  // ── Linked fields ──
  function pickInverterMake(e) {
    const make = e.target.value
    setForm((f) => ({ ...f, inverter_make: make, inverter_warranty: warrantyFor('inverter_make', make) || f.inverter_warranty }))
  }
  function pickPanelCompany(e) {
    const company = e.target.value
    setForm((f) => ({ ...f, panel_company: company, panel_warranty: warrantyFor('panel_company', company) || f.panel_warranty }))
  }
  function pickInverterKw(e) {
    const kw = e.target.value
    setForm((f) => ({ ...f, inverter_kw: kw, system_kw: f.system_kw || String(toNum(kw) || '') }))
  }
  // The subsidy follows the system size until the admin types their own.
  useEffect(() => {
    if (subsidyTouched) return
    const kw = toNum(form.system_kw)
    setForm((f) => ({ ...f, subsidy: kw > 0 ? String(subsidyForKw(kw)) : '' }))
  }, [form.system_kw, subsidyTouched])

  // ── Actions ──
  // A save already on its way (e.g. WhatsApp step 1 while the server wakes
  // up): a second tap joins it instead of creating the quotation twice.
  const savingRef = useRef(null)
  function save(opts) {
    if (!savingRef.current) {
      savingRef.current = doSave(opts).finally(() => { savingRef.current = null })
    }
    return savingRef.current
  }

  async function doSave({ quiet = false } = {}) {
    if (issue) { toast.error(issue); return null }
    if (!dirty && editingId) return payload
    setBusy(true)
    try {
      const res = editingId ? await updateQuotation(editingId, payload) : await createQuotation(payload)
      const saved = res.data.data
      setEditingId(saved.id)
      setSavedJson(JSON.stringify(payload))
      setList((l) => [saved, ...l.filter((q) => q.id !== saved.id)])
      if (!quiet) toast.success('Quotation saved')
      return payload
    } catch (err) {
      toast.error(apiError(err, "Couldn't save the quotation"))
      return null
    } finally {
      setBusy(false)
    }
  }

  async function handleDownload() {
    const p = await save({ quiet: true })
    if (!p) return
    downloadFile(await quotationPdfFile(p))
  }

  // WhatsApp takes two taps, because nothing free does it in one: a wa.me
  // link opens the customer's chat by number (no saved contact needed) with
  // the message, but can't carry a file; the share menu can carry the file,
  // but can't pick the chat and WhatsApp drops its text.
  //
  // Step 1: open the chat with the message. Opened first, inside the click,
  // so the browser doesn't block it as a pop-up; saved alongside.
  async function sendMessage() {
    if (issue) { toast.error(issue); return }
    const p = payload
    window.open(`https://wa.me/${waNumber(p.mobile)}?text=${encodeURIComponent(waMessage(p))}`, '_blank', 'noopener')
    setMessageSent(true)
    await save({ quiet: true })
  }

  // Step 2: the PDF. Where the browser can share files (phones; laptops with
  // the WhatsApp app) the share menu opens with the file: the customer is at
  // the top of WhatsApp's recent chats after step 1. Elsewhere it downloads,
  // to drag into the chat. The menu must open within a few seconds of the
  // tap, and a save can take longer while the server wakes up, so the save
  // runs alongside the share instead of before it.
  async function sendPdf() {
    if (issue) { toast.error(issue); return }
    const p = payload
    const saving = save({ quiet: true })
    try {
      const file = await quotationPdfFile(p)
      if (canShareFiles) {
        await navigator.share({ files: [file] })
      } else {
        downloadFile(file)
        toast.success('PDF downloaded. Drag it into the WhatsApp chat.')
      }
    } catch (err) {
      if (err?.name === 'NotAllowedError') toast.error('Tap Send PDF again.')
      else if (err?.name !== 'AbortError') toast.error("Couldn't open sharing. Use Download instead.")
    }
    await saving // shows its own error if the save failed
  }

  function startNew() {
    setMessageSent(false)
    setForm({ ...EMPTY, date: today() })
    setEditingId(null)
    setSavedJson(null)
    setSubsidyTouched(false)
  }

  function open(q) {
    setMessageSent(false)
    setForm(fromSaved(q))
    setEditingId(q.id)
    setSavedJson(JSON.stringify(toPayload(fromSaved(q))))
    setSubsidyTouched(true)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  async function remove(q) {
    if (!window.confirm(`Delete the quotation for ${q.customer_name}? This can't be undone.`)) return
    try {
      await deleteQuotation(q.id)
      setList((l) => l.filter((x) => x.id !== q.id))
      if (editingId === q.id) startNew()
      toast.success('Quotation deleted')
    } catch (err) {
      toast.error(apiError(err, "Couldn't delete the quotation"))
    }
  }

  const keep = (type, v) => values(type, { keep: v || undefined })
  const after = (toInt(form.total_pay) || 0) - (toInt(form.subsidy) || 0)
  const panelKw = (toInt(form.panel_watt) || 0) * (toInt(form.no_of_panels) || 0) / 1000

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-5">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#1a3a2a]/10 dark:bg-white/10 flex items-center justify-center">
            <FileText className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-300" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">Quotations</h1>
            <p className={`text-sm ${muted}`}>
              {editingId ? `Editing the quotation for ${form.customer_name || '…'}` : 'New quotation'}
              {editingId && dirty && ' · unsaved changes'}
            </p>
          </div>
        </div>
        <button className={btnGhost} onClick={startNew}><Plus className="w-4 h-4" /> New quotation</button>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <div className="space-y-5 min-w-0">
          <section className={`${card} p-4 sm:p-5`}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-3">Customer</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Customer name *" className="sm:col-span-2">
                <input className={input} value={form.customer_name} onChange={set('customer_name')} maxLength={120} />
              </Field>
              <Field label="Address" className="sm:col-span-2">
                <textarea className={input} rows={2} value={form.address} onChange={set('address')} maxLength={300} />
              </Field>
              <Field label="Mobile" hint="Used for WhatsApp">
                <input className={input} inputMode="numeric" value={form.mobile} onChange={set('mobile')} maxLength={14} placeholder="10 digits" />
              </Field>
              <Field label="Date *">
                <input type="date" className={input} value={form.date} onChange={set('date')} />
              </Field>
            </div>
          </section>

          <section className={`${card} p-4 sm:p-5`}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-3">Solar system</h2>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="System size (kW) *" hint="Printed in “Quotation for X Kw…”">
                <input className={input} inputMode="decimal" value={form.system_kw} onChange={set('system_kw')} />
              </Field>
              <Field label="Units per month (approx.) *" hint="“upto X unit per Month Average”">
                <input className={input} inputMode="numeric" value={form.monthly_units} onChange={set('monthly_units')} />
              </Field>
              <Field label="Inverter company *">
                <select className={input} value={form.inverter_make} onChange={pickInverterMake}>
                  <option value="">Select…</option>
                  {keep('inverter_make', form.inverter_make).map((v) => <option key={v}>{v}</option>)}
                </select>
              </Field>
              <Field label="Inverter capacity *">
                <select className={input} value={form.inverter_kw} onChange={pickInverterKw}>
                  <option value="">Select…</option>
                  {/* Catalog text is "3 kW"; a saved quotation holds the number. */}
                  {[...new Set([...values('inverter_capacity').map((v) => String(toNum(v))), form.inverter_kw].filter(Boolean))]
                    .sort((a, b) => toNum(a) - toNum(b))
                    .map((v) => <option key={v} value={v}>{v} kW</option>)}
                </select>
              </Field>
              <Field label="Inverter warranty">
                <input className={input} value={form.inverter_warranty} onChange={set('inverter_warranty')} maxLength={30} />
              </Field>
              <div className="hidden sm:block" />
              <Field label="Panel company *">
                <select className={input} value={form.panel_company} onChange={pickPanelCompany}>
                  <option value="">Select…</option>
                  {keep('panel_company', form.panel_company).map((v) => <option key={v}>{v}</option>)}
                </select>
              </Field>
              <Field label="Panel watt *">
                <select className={input} value={form.panel_watt} onChange={set('panel_watt')}>
                  <option value="">Select…</option>
                  {[...new Set([...values('panel_watt').map((v) => String(toInt(v))), form.panel_watt].filter(Boolean))]
                    .sort((a, b) => toInt(a) - toInt(b))
                    .map((v) => <option key={v} value={v}>{v} W</option>)}
                </select>
              </Field>
              <Field label="Number of panels *" hint={panelKw ? `Panels total ${panelKw} kW` : undefined}>
                <input className={input} inputMode="numeric" value={form.no_of_panels} onChange={set('no_of_panels')} />
              </Field>
              <Field label="Panel type">
                <input className={input} list="panel-types" value={form.panel_type} onChange={set('panel_type')} maxLength={80} />
                <datalist id="panel-types">{PANEL_TYPES.map((t) => <option key={t} value={t} />)}</datalist>
              </Field>
              <Field label="Panel performance warranty">
                <input className={input} value={form.panel_warranty} onChange={set('panel_warranty')} maxLength={30} />
              </Field>
            </div>
          </section>

          <section className={`${card} p-4 sm:p-5`}>
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white mb-3">Price</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Total pay (₹) *">
                <input className={input} inputMode="numeric" value={form.total_pay} onChange={set('total_pay')} />
              </Field>
              <Field label="Subsidy (₹)" hint={subsidyTouched ? undefined : 'Filled from the system size'}>
                <input
                  className={input}
                  inputMode="numeric"
                  value={form.subsidy}
                  onChange={(e) => { setSubsidyTouched(true); set('subsidy')(e) }}
                />
              </Field>
              <Field label="Price after subsidy">
                <div className={`${input} bg-gray-50 dark:bg-white/5 font-semibold`}>
                  {form.total_pay ? fmtINR(after) : '—'}
                </div>
              </Field>
            </div>
          </section>

          {!wide && <PreviewPane quotation={payload} issue={issue} />}

          <div className={`${card} p-4 flex flex-wrap items-center gap-2`}>
            <button className={btnPrimary} disabled={busy || !!issue} onClick={handleDownload}>
              <Download className="w-4 h-4" /> Download PDF
            </button>
            <button className={btnGhost} disabled={busy || !!issue || (!dirty && !!editingId)} onClick={() => save()}>
              <Save className="w-4 h-4" /> {editingId && !dirty ? 'Saved' : 'Save'}
            </button>
            {issue && <span className="text-xs text-amber-700 dark:text-amber-300">{issue}</span>}

            <div className="basis-full mt-2 pt-3 border-t border-gray-100 dark:border-white/5">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-700 dark:text-gray-200 mb-2">
                <MessageCircle className="w-4 h-4 text-[#25D366]" /> Send on WhatsApp
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  className={messageSent
                    ? `${btn} border border-[#25D366] text-[#128C7E] dark:text-[#25D366] hover:bg-[#25D366]/10`
                    : `${btn} bg-[#25D366] text-white hover:bg-[#1ebe5b]`}
                  disabled={!!issue}
                  onClick={sendMessage}
                  title={form.mobile ? `Open the WhatsApp chat with ${form.mobile}` : 'No mobile: WhatsApp will ask you to pick the contact'}
                >
                  {messageSent ? <Check className="w-4 h-4" /> : <span className="font-bold">1</span>} Send message
                </button>
                <button
                  className={messageSent
                    ? `${btn} bg-[#25D366] text-white hover:bg-[#1ebe5b]`
                    : `${btn} border border-[#25D366] text-[#128C7E] dark:text-[#25D366] hover:bg-[#25D366]/10`}
                  disabled={!!issue}
                  onClick={sendPdf}
                >
                  <span className="font-bold">2</span> Send PDF
                </button>
              </div>
              {!issue && (
                <p className={`text-xs ${muted} mt-2`}>
                  {!messageSent
                    ? `1 opens ${form.mobile ? "the customer's chat" : 'WhatsApp'} with the message — tap Send there. Then come back for 2.`
                    : canShareFiles
                      ? `Now tap Send PDF, pick WhatsApp, then ${form.customer_name.trim() || 'the customer'} at the top of the recent chats, and Send.`
                      : 'Now tap Send PDF: it downloads the PDF to drag into the WhatsApp chat.'}
                </p>
              )}
            </div>
          </div>

          <section className={`${card} p-4 sm:p-5`}>
            <div className="flex items-center justify-between gap-3 mb-3">
              <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Saved quotations</h2>
              <button className={`${muted} hover:text-gray-700 dark:hover:text-gray-200`} onClick={() => loadList(search.trim())} title="Refresh">
                <RefreshCw className={`w-4 h-4 ${listLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
            <div className="relative mb-3">
              <Search className={`w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 ${muted}`} />
              <input className={`${input} pl-9`} placeholder="Search name or mobile" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
            {!listLoading && list.length === 0 && (
              <p className={`text-sm ${muted}`}>{search ? 'No quotation matches.' : 'No quotations yet.'}</p>
            )}
            <ul className="divide-y divide-gray-100 dark:divide-white/5">
              {list.map((q) => (
                <li key={q.id} className={`flex items-center gap-3 py-2.5 ${q.id === editingId ? 'bg-emerald-50/60 dark:bg-emerald-500/5 -mx-2 px-2 rounded-lg' : ''}`}>
                  <button className="flex-1 min-w-0 text-left" onClick={() => open(q)}>
                    <div className="text-sm font-medium text-gray-900 dark:text-white truncate">{q.customer_name}</div>
                    <div className={`text-xs ${muted} truncate`}>
                      {fmtDate(q.date)} · {q.system_kw} kW · {fmtINR(q.total_pay)}
                      {q.mobile ? ` · ${q.mobile}` : ''}
                    </div>
                  </button>
                  <button className="p-1.5 rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-500/10" onClick={() => remove(q)} title="Delete">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        </div>

        {wide && <PreviewPane quotation={payload} issue={issue} sticky />}
      </div>
    </div>
  )
}

// The live preview: the quotation drawn on a canvas from the same layout as
// the PDF (utils/quotationPdf.js). A canvas, not the PDF in an <iframe>,
// because phone browsers can't show a PDF inside a page.
function PreviewPane({ quotation, issue, sticky = false }) {
  return (
    <div className="min-w-0">
      <div className={`${card} p-2 ${sticky ? 'sticky top-20' : ''}`}>
        {!sticky && (
          <div className="flex items-baseline justify-between gap-2 px-2 pt-1 pb-2">
            <h2 className="text-sm font-semibold text-gray-900 dark:text-white">Preview</h2>
            <span className={`text-[11px] ${muted}`}>Pinch to zoom</span>
          </div>
        )}
        {issue ? (
          <div className={`${sticky ? 'h-[80vh]' : 'py-10'} flex flex-col items-center justify-center text-center gap-2 ${muted}`}>
            <FileText className="w-10 h-10 opacity-40" />
            <p className="text-sm">{issue} to see the quotation.</p>
          </div>
        ) : (
          <PreviewCanvas quotation={quotation} sticky={sticky} />
        )}
      </div>
    </div>
  )
}

function PreviewCanvas({ quotation, sticky }) {
  const canvasRef = useRef(null)
  const [ready, setReady] = useState(false)

  useEffect(() => {
    let cancelled = false
    const t = setTimeout(async () => {
      try {
        await drawQuotationPreview(canvasRef.current, quotation)
        if (!cancelled) setReady(true)
      } catch {
        // Leave the last drawing (or the "Preparing" note) in place.
      }
    }, PREVIEW_DELAY_MS)
    return () => { cancelled = true; clearTimeout(t) }
  }, [quotation])

  return (
    <div className={`relative rounded-xl overflow-auto bg-white ${sticky ? 'max-h-[80vh]' : ''}`}>
      <canvas ref={canvasRef} className="block w-full h-auto" style={{ aspectRatio: '595.28 / 841.89' }} aria-label="Quotation preview" role="img" />
      {!ready && (
        <div className={`absolute inset-0 flex items-center justify-center text-sm ${muted}`}>Preparing preview…</div>
      )}
    </div>
  )
}
