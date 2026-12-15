import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import AmountInput from '../components/AmountInput'
import SimilarBadge from '../components/SimilarBadge'
import {
  FileText, Download, MessageCircle, Check, Save, Plus, Trash2, Search, RefreshCw, Eye, Pencil,
  Printer, X, ChevronLeft, ChevronRight, AlertCircle, CheckCircle2,
} from 'lucide-react'
import toast from 'react-hot-toast'
import {
  listQuotations, listQuotationMakers, createQuotation, updateQuotation, deleteQuotation,
} from '../api/quotations'
import { useAuth } from '../context/AuthContext'
import { useCatalog } from '../context/CatalogContext'
import { PERM } from '../utils/access'
import { apiError } from '../utils/authForm'
import { fmtINR, fmtDate } from '../utils/format'
import { useConfirm } from '../utils/useConfirm'
import {
  drawQuotationPreview, printQuotation, quotationPdfFile, subsidyForKw, DEFAULT_HEADER,
  CABLE_SIZES, defaultCable, INSTALLATION_TYPES, PHASES,
} from '../utils/quotationPdf'
import { canShareFile, downloadFile, openWhatsApp } from '../utils/share'

// Quotations page (every role). Two tabs:
// - Make quotation: fill in a prospect's details and the system offered, see
//   the real PDF as you type (beside the form on wide screens), then download,
//   print or send it on WhatsApp. Every quotation downloaded / shared is saved
//   (POST/PUT /api/quotations) so it can be opened again.
// - Saved quotations: the saved ones, 10 a page (the server pages them), with
//   search and, for an admin, a "Made by" filter. Each user sees and changes
//   only their own; an admin also sees everyone's, view only.

const card = 'bg-white dark:bg-[#16201b] rounded-xl border border-gray-200 dark:border-white/10'
const muted = 'text-gray-500 dark:text-gray-400'
const fieldBase = 'w-full px-3 text-[13px] rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#0f1713] text-gray-800 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50 disabled:opacity-70 disabled:cursor-not-allowed'
const input = `${fieldBase} h-9`
const btn = 'inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg text-[13px] font-semibold transition-colors disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap'
const btnPrimary = `${btn} bg-[#1a3a2a] text-white hover:bg-[#24503a] dark:bg-emerald-500 dark:text-[#0f2419] dark:hover:bg-emerald-400`
const btnGhost = `${btn} border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40`
const iconBtn = 'w-8 h-8 inline-flex items-center justify-center rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10 hover:text-gray-900 dark:hover:text-gray-100 disabled:opacity-40'

// Saved quotations per page.
const PAGE_SIZE = 10

// Same list as PANEL_TYPES in backend/app/models/quotation.py.
const PANEL_TYPES = ['Mono Bifacial DCR', 'Mono Bifacial Topcon DCR', 'Mono Bifacial Non DCR', 'Mono Bifacial Topcon Non DCR']
const DEFAULT_PANEL_TYPE = 'Mono Bifacial Topcon DCR'

// The header is our company; only its mobile can be changed (a dealer prints
// their own number). Name, address and GSTIN are fixed, and the server stores
// FIXED_HEADER whatever is sent. The last mobile used is remembered on the
// device, so a dealer types theirs once. Storage can be unavailable.
const FIXED_HEADER = {
  company_name: DEFAULT_HEADER.company_name,
  company_address: DEFAULT_HEADER.company_address,
  company_gstin: DEFAULT_HEADER.company_gstin,
}
const MOBILE_KEY = 'quotation_header_mobile'
const VIEW_KEY = 'quotations.view'
function rememberedMobile() {
  try {
    const m = localStorage.getItem(MOBILE_KEY)
    if (m && /^\d{10}$/.test(m)) return m
  } catch { /* fall through */ }
  return DEFAULT_HEADER.company_mobile
}
function rememberMobile(m) {
  try { localStorage.setItem(MOBILE_KEY, m) } catch { /* not remembered */ }
}
function savedView() {
  try { return localStorage.getItem(VIEW_KEY) === 'saved' ? 'saved' : 'make' } catch { return 'make' }
}

function today() {
  const d = new Date()
  const pad = (v) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const EMPTY = {
  company_mobile: '',
  customer_name: '', address: '', mobile: '', date: '',
  system_kw: '', installation_type: 'Residential', phase: 'Single Phase',
  cable_size: '', // '' = follow the system size (defaultCable)
  inverter_make: '', inverter_kw: '', inverter_warranty: '10 YEAR',
  panel_company: '', panel_watt: '', no_of_panels: '', panel_type: DEFAULT_PANEL_TYPE, panel_warranty: '30 YEAR',
  monthly_units: '', total_pay: '', subsidy: '',
}

// "3 kW" / "550" (catalog text) or a number → number, else NaN.
const toNum = (v) => parseFloat(String(v ?? '').replace(/[^\d.]/g, ''))
const toInt = (v) => parseInt(String(v ?? '').replace(/[^\d]/g, ''), 10)

// What each field accepts while typing (the rest is refused as you type).
// A pasted "+91 98765 43210" becomes "9876543210" (so the mobile inputs have
// no maxLength: the browser would cut the paste before this sees it).
const digits = (max) => (v) => {
  let d = v.replace(/\D/g, '')
  if (max === 10 && d.length === 12 && d.startsWith('91')) d = d.slice(2)
  return d.slice(0, max)
}
const INPUT_FILTERS = {
  company_mobile: digits(10),
  mobile: digits(10),
  monthly_units: digits(7),
  no_of_panels: digits(2),
  total_pay: digits(9),
  subsidy: digits(9),
  // Up to 100 with at most 2 decimals: "4.7", "5.75". Anything else is ignored.
  system_kw: (v, prev) => (/^\d{0,3}(\.\d{0,2})?$/.test(v) && !(parseFloat(v) > 100) ? v : prev),
}

function toPayload(f) {
  return {
    ...FIXED_HEADER,
    company_mobile: f.company_mobile.replace(/\D/g, ''),
    customer_name: f.customer_name.trim(),
    address: f.address.trim() || null,
    mobile: f.mobile.replace(/\D/g, ''),
    date: f.date,
    system_kw: toNum(f.system_kw),
    installation_type: f.installation_type || 'Residential',
    phase: f.phase || 'Single Phase',
    cable_size: f.cable_size || (toNum(f.system_kw) > 0 ? defaultCable(toNum(f.system_kw)) : null),
    inverter_make: f.inverter_make,
    inverter_kw: toNum(f.inverter_kw),
    inverter_warranty: f.inverter_warranty.trim() || null,
    panel_company: f.panel_company,
    panel_watt: toInt(f.panel_watt),
    no_of_panels: toInt(f.no_of_panels),
    panel_type: f.panel_type || DEFAULT_PANEL_TYPE,
    panel_warranty: f.panel_warranty.trim() || null,
    monthly_units: toInt(f.monthly_units),
    total_pay: toInt(f.total_pay),
    subsidy: toInt(f.subsidy) || 0,
  }
}

// First thing missing / wrong, as a sentence; null when the quotation is complete.
function problem(f) {
  const p = toPayload(f)
  if (p.company_mobile.length !== 10) return 'The header mobile must be 10 digits'
  if (!p.customer_name) return 'Enter the customer name'
  if (p.mobile.length !== 10) return "Enter the customer's 10-digit mobile"
  if (!p.date) return 'Pick the date'
  if (!(p.system_kw > 0)) return 'Enter the system size (kW)'
  if (p.system_kw > 100) return 'System size can be at most 100 kW'
  if (!p.inverter_make) return 'Pick the inverter company'
  if (!(p.inverter_kw > 0)) return 'Pick the inverter capacity'
  if (!p.panel_company) return 'Pick the panel company'
  if (!(p.panel_watt > 0)) return 'Pick the panel watt'
  if (!(p.no_of_panels > 0 && p.no_of_panels <= 99)) return 'Enter the number of panels (1 to 99)'
  if (!(p.monthly_units > 0)) return 'Enter the approximate units per month'
  if (!(p.total_pay > 0)) return 'Enter the total price'
  if (p.subsidy > p.total_pay) return "Subsidy can't be more than the total price"
  return null
}

function fromSaved(q) {
  const s = (v) => (v === null || v === undefined ? '' : String(v))
  return Object.fromEntries(Object.keys(EMPTY).map((k) => [k, s(q[k])]))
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
    p.company_name,
    p.company_mobile,
  ].join('\n')
}

// Page numbers to show: first, last, and the two around the current page;
// "…" stands for two or more pages (a single missing page is shown instead).
function pageList(page, totalPages) {
  const pages = new Set([1, totalPages, page - 1, page, page + 1])
  const list = [...pages].filter((p) => p >= 1 && p <= totalPages).sort((a, b) => a - b)
  const out = []
  list.forEach((p, i) => {
    const gap = i > 0 ? p - list[i - 1] : 1
    if (gap === 2) out.push(p - 1)
    else if (gap > 2) out.push(`gap-${p}`)
    out.push(p)
  })
  return out
}

// Wide screens (Tailwind `lg`) show the preview beside the form; narrower
// ones show it under the actions.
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

const canShareFiles = canShareFile(new File([''], 'q.pdf', { type: 'application/pdf' }))

function Field({ label, hint, children, className = '' }) {
  return (
    <label className={`block min-w-0 ${className}`}>
      <span className="block text-[12px] font-medium text-gray-600 dark:text-gray-300 mb-1">{label}</span>
      {children}
      {hint && <span className={`block text-[11px] mt-1 ${muted}`}>{hint}</span>}
    </label>
  )
}

// One numbered part of the form (Customer, Solar system, Price).
function Section({ n, title, aside, children }) {
  return (
    <section className="p-4 sm:p-5 border-t border-gray-100 dark:border-white/5 first:border-t-0">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h2 className="flex items-center gap-2 text-[14px] font-semibold text-gray-900 dark:text-white">
          <span className="w-5 h-5 rounded-full bg-[#1a3a2a] dark:bg-emerald-500 text-white dark:text-[#0f2419] text-[11px] font-bold flex items-center justify-center">{n}</span>
          {title}
        </h2>
        {aside}
      </div>
      {children}
    </section>
  )
}

// A small caption splitting the Solar system part (Inverter, Panels).
function SubHead({ children }) {
  return (
    <div className="col-span-full flex items-center gap-2 pt-1">
      <span className={`text-[11px] font-semibold uppercase tracking-wider ${muted}`}>{children}</span>
      <span className="flex-1 h-px bg-gray-100 dark:bg-white/5" />
    </div>
  )
}

// Two or three choices side by side (Residential / Commercial, phase).
function Choice({ options, value, onChange }) {
  return (
    <div className="flex h-9 rounded-lg border border-gray-200 dark:border-white/10 p-0.5 bg-gray-50 dark:bg-white/5">
      {options.map((o) => (
        <button
          key={o}
          type="button"
          onClick={() => onChange(o)}
          className={`flex-1 px-2 text-[13px] rounded-md transition-colors whitespace-nowrap ${value === o
            ? 'bg-[#1a3a2a] text-white font-semibold shadow-sm dark:bg-emerald-500 dark:text-[#0f2419]'
            : 'text-gray-600 dark:text-gray-300 hover:bg-white dark:hover:bg-white/10'}`}
        >
          {o}
        </button>
      ))}
    </div>
  )
}

export default function QuotationsPage() {
  const { values, warrantyFor } = useCatalog()
  const { can } = useAuth()
  const [confirm, confirmDialog] = useConfirm()
  const seesAll = can(PERM.QUOTATIONS_ALL) // admin: everyone's quotations, view only
  const [view, setView] = useState(savedView) // 'make' | 'saved'
  const [form, setForm] = useState(() => ({ ...EMPTY, company_mobile: rememberedMobile(), date: today() }))
  const [editingId, setEditingId] = useState(null)
  // The open quotation was made by someone else: shown, downloaded and shared, never changed.
  const [viewing, setViewing] = useState(null) // {by} or null
  const [headerOpen, setHeaderOpen] = useState(false)
  const [makers, setMakers] = useState([])
  const [madeBy, setMadeBy] = useState('') // admin filter: '' = everyone
  const [savedJson, setSavedJson] = useState(null) // payload as last saved
  const [subsidyTouched, setSubsidyTouched] = useState(false)
  const [busy, setBusy] = useState(false)
  const [list, setList] = useState([])
  const [listTotal, setListTotal] = useState(0)
  const [listPage, setListPage] = useState(1)
  const [listLoading, setListLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [messageSent, setMessageSent] = useState(false) // WhatsApp step 1 done
  const [downloadingId, setDownloadingId] = useState(null) // list row being downloaded
  const wide = useIsWide()

  const issue = problem(form)
  const payload = useMemo(() => toPayload(form), [form])
  const dirty = JSON.stringify(payload) !== savedJson

  function pickView(v) {
    setView(v)
    try { localStorage.setItem(VIEW_KEY, v) } catch { /* not remembered */ }
  }

  const set = (key) => (e) => {
    const raw = e.target.value
    const filter = INPUT_FILTERS[key]
    setForm((f) => ({ ...f, [key]: filter ? filter(raw, f[key]) : raw }))
  }

  // ── Saved list (one page at a time) ──
  const listSeq = useRef(0) // answers that come back late are dropped
  const loadList = useCallback(async (text, by, page) => {
    const seq = ++listSeq.current
    setListLoading(true)
    try {
      const res = await listQuotations(text, by, page, PAGE_SIZE)
      if (seq !== listSeq.current) return
      const { data, total = 0 } = res.data
      // A page that emptied (its last quotation deleted): show the last one with rows.
      if (!data.length && page > 1 && total > 0) {
        setListPage(Math.ceil(total / PAGE_SIZE))
        return
      }
      setList(data || [])
      setListTotal(total)
    } catch (err) {
      if (seq === listSeq.current) toast.error(apiError(err, "Couldn't load saved quotations"))
    } finally {
      if (seq === listSeq.current) setListLoading(false)
    }
  }, [])
  useEffect(() => {
    const t = setTimeout(() => loadList(search.trim(), madeBy, listPage), search ? 300 : 0)
    return () => clearTimeout(t)
  }, [search, madeBy, listPage, loadList])
  const reloadList = () => loadList(search.trim(), madeBy, listPage)

  // Admin: who has made quotations, for the "Made by" filter.
  const loadMakers = useCallback(async () => {
    if (!seesAll) return
    try {
      setMakers((await listQuotationMakers()).data.data)
    } catch { /* the filter just offers fewer names */ }
  }, [seesAll])
  useEffect(() => { loadMakers() }, [loadMakers])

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
  // Commercial systems get no PM Surya Ghar subsidy: 0 unless typed.
  useEffect(() => {
    if (subsidyTouched) return
    const kw = toNum(form.system_kw)
    const commercial = form.installation_type === 'Commercial'
    setForm((f) => ({ ...f, subsidy: kw > 0 ? String(commercial ? 0 : subsidyForKw(kw)) : '' }))
  }, [form.system_kw, form.installation_type, subsidyTouched])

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
    if (viewing) return payload // someone else's: shared as it is, never saved
    if (!dirty && editingId) return payload
    setBusy(true)
    try {
      const res = editingId ? await updateQuotation(editingId, payload) : await createQuotation(payload)
      const saved = res.data.data
      setEditingId(saved.id)
      setSavedJson(JSON.stringify(payload))
      rememberMobile(payload.company_mobile)
      // A new one is at the top of page 1; an edit stays where it is.
      if (!editingId) {
        loadMakers()
        if (listPage !== 1) setListPage(1); else reloadList()
      } else {
        setList((l) => l.map((q) => (q.id === saved.id ? saved : q)))
      }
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

  // Saved first, like Download (someone else's prints as it is, unsaved).
  async function handlePrint() {
    const p = await save({ quiet: true })
    if (!p) return
    try {
      await printQuotation(p)
    } catch {
      toast.error("Couldn't print the quotation")
    }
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
    openWhatsApp(p.mobile, waMessage(p))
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
    setViewing(null)
    setForm({ ...EMPTY, company_mobile: rememberedMobile(), date: today() })
    setEditingId(null)
    setSavedJson(null)
    setSubsidyTouched(false)
    setHeaderOpen(false)
    pickView('make')
  }

  function open(q) {
    setMessageSent(false)
    setViewing(q.mine === false ? { by: q.created_by_name || 'someone else' } : null)
    setForm(fromSaved(q))
    setEditingId(q.id)
    setSavedJson(JSON.stringify(toPayload(fromSaved(q))))
    setSubsidyTouched(true)
    setHeaderOpen(false)
    pickView('make')
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  // The PDF of a saved quotation, straight from the list (nothing is saved).
  async function downloadSaved(q) {
    setDownloadingId(q.id)
    try {
      downloadFile(await quotationPdfFile(toPayload(fromSaved(q))))
    } catch {
      toast.error("Couldn't make the PDF")
    } finally {
      setDownloadingId(null)
    }
  }

  async function remove(q) {
    const ok = await confirm({
      title: 'Delete this quotation?',
      body: `The quotation for ${q.customer_name} (${fmtDate(q.date)}, ${fmtINR(q.total_pay)}) will be deleted. This can't be undone.`,
      tone: 'danger',
      confirmLabel: 'Delete',
    })
    if (!ok) return
    try {
      await deleteQuotation(q.id)
      if (editingId === q.id) { startNew(); pickView('saved') }
      reloadList()
      loadMakers()
      toast.success('Quotation deleted')
    } catch (err) {
      toast.error(apiError(err, "Couldn't delete the quotation"))
    }
  }

  const keep = (type, v) => values(type, { keep: v || undefined })
  const after = (toInt(form.total_pay) || 0) - (toInt(form.subsidy) || 0)
  const panelKw = (toInt(form.panel_watt) || 0) * (toInt(form.no_of_panels) || 0) / 1000
  const showHeader = headerOpen || /header/i.test(issue || '')
  const totalPages = Math.max(1, Math.ceil(listTotal / PAGE_SIZE))
  const firstShown = listTotal ? (listPage - 1) * PAGE_SIZE + 1 : 0
  const lastShown = Math.min(listPage * PAGE_SIZE, listTotal)

  const status = viewing
    ? `Made by ${viewing.by} · view only`
    : editingId
      ? `Editing ${form.customer_name.trim() || 'quotation'}${dirty ? ' · unsaved changes' : ' · saved'}`
      : 'New quotation'

  // Download / Print / Save and the two WhatsApp steps: above the preview on
  // wide screens, under the form on phones.
  const actions = (
    <div className={`${card} p-4`}>
      <div className={`flex items-start gap-2 text-[13px] mb-3 ${issue ? 'text-amber-700 dark:text-amber-300' : 'text-emerald-700 dark:text-emerald-300'}`}>
        {issue ? <AlertCircle className="w-4 h-4 mt-px shrink-0" /> : <CheckCircle2 className="w-4 h-4 mt-px shrink-0" />}
        <span className="font-medium">{issue || 'Ready to download or send'}</span>
      </div>
      <div className={`grid gap-2 ${viewing ? 'grid-cols-2' : 'grid-cols-3'}`}>
        <button className={btnPrimary} disabled={busy || !!issue} onClick={handleDownload}>
          <Download className="w-4 h-4" /> <span className="hidden sm:inline">Download</span> PDF
        </button>
        <button className={btnGhost} disabled={busy || !!issue} onClick={handlePrint}>
          <Printer className="w-4 h-4" /> Print
        </button>
        {!viewing && (
          <button className={btnGhost} disabled={busy || !!issue || (!dirty && !!editingId)} onClick={() => save()}>
            {editingId && !dirty ? <Check className="w-4 h-4" /> : <Save className="w-4 h-4" />}
            {editingId && !dirty ? 'Saved' : 'Save'}
          </button>
        )}
      </div>

      <div className="mt-3 pt-3 border-t border-gray-100 dark:border-white/5">
        <div className="flex items-center gap-1.5 text-[12px] font-semibold text-gray-700 dark:text-gray-200 mb-2">
          <MessageCircle className="w-4 h-4 text-[#25D366]" /> Send on WhatsApp
        </div>
        <div className="grid grid-cols-2 gap-2">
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
          <p className={`text-[12px] ${muted} mt-2`}>
            {!messageSent
              ? `1 opens ${form.mobile ? "the customer's chat" : 'WhatsApp'} with the message — tap Send there. Then come back for 2.`
              : canShareFiles
                ? `Now tap Send PDF, pick WhatsApp, then ${form.customer_name.trim() || 'the customer'} at the top of the recent chats, and Send.`
                : 'Now tap Send PDF: it downloads the PDF to drag into the WhatsApp chat.'}
          </p>
        )}
      </div>
    </div>
  )

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 mb-3">
        <div className="flex items-baseline gap-3 flex-1 min-w-[200px]">
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Quotations</h1>
          <p className={`hidden sm:block text-[13px] ${muted} truncate`}>Price offers for people who aren't customers yet</p>
        </div>
        <button className={btnPrimary} onClick={startNew}><Plus className="w-4 h-4" /> New quotation</button>
      </div>

      {/* Tabs */}
      <div role="tablist" aria-label="Quotations" className="flex items-center gap-1 mb-4 border-b border-gray-200 dark:border-white/10 overflow-x-auto [scrollbar-width:none]">
        {[
          ['make', editingId ? (viewing ? 'View quotation' : 'Edit quotation') : 'Make quotation'],
          ['saved', seesAll ? 'All quotations' : 'My quotations'],
        ].map(([id, label]) => {
          const active = view === id
          return (
            <button
              key={id}
              role="tab"
              aria-selected={active}
              onClick={() => pickView(id)}
              className={`flex items-center gap-2 h-10 px-3 -mb-px border-b-2 text-[13px] font-semibold whitespace-nowrap transition-colors ${active
                ? 'border-[#1a3a2a] dark:border-emerald-400 text-[#1a3a2a] dark:text-emerald-300'
                : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100'}`}
            >
              {label}
              {id === 'saved' && !search && listTotal > 0 && (
                <span className={`px-1.5 py-px rounded-full text-[11px] tabular-nums ${active
                  ? 'bg-[#1a3a2a]/10 dark:bg-emerald-400/15'
                  : 'bg-gray-100 dark:bg-white/10'}`}
                >
                  {listTotal}
                </span>
              )}
            </button>
          )
        })}
        {view === 'make' && (
          <span className={`ml-auto pl-3 text-[12px] ${muted} whitespace-nowrap hidden sm:inline`}>{status}</span>
        )}
      </div>

      {view === 'make' ? (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,1fr)] items-start">
          <div className="space-y-4 min-w-0">
            {viewing && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 px-4 py-3 text-[13px] text-amber-800 dark:text-amber-200">
                <Eye className="w-4 h-4 mt-0.5 shrink-0" />
                <span>{viewing.by} made this quotation. You can download or send it, but only they can change or delete it.</span>
              </div>
            )}

            {/* Someone else's quotation: every field is read-only. */}
            <fieldset disabled={!!viewing} className={`${card} min-w-0 p-0 m-0`}>
              <Section
                n={1}
                title="Customer"
                aside={!showHeader && (
                  <button type="button" onClick={() => setHeaderOpen(true)} className={`inline-flex items-center gap-1 text-[12px] ${muted} hover:text-gray-900 dark:hover:text-gray-100`} title="The mobile printed at the top of the quotation">
                    Printed mobile <span className="font-semibold tabular-nums text-gray-700 dark:text-gray-200">{form.company_mobile || 'none'}</span>
                    <Pencil className="w-3 h-3" />
                  </button>
                )}
              >
                {showHeader && (
                  <div className="mb-3 p-3 rounded-lg bg-gray-50 dark:bg-white/5 grid gap-3 sm:grid-cols-[minmax(0,14rem)_1fr] items-end">
                    <Field label="Printed mobile *">
                      <input className={input} inputMode="numeric" value={form.company_mobile} onChange={set('company_mobile')} placeholder="10 digits" />
                    </Field>
                    <p className={`text-[11px] ${muted} sm:pb-2`}>Printed at the top of the quotation and under the WhatsApp message. Remembered on this device.</p>
                  </div>
                )}
                <div className="grid gap-3 grid-cols-2 sm:grid-cols-6">
                  <Field label="Customer name *" className="col-span-2 sm:col-span-4">
                    <input className={input} value={form.customer_name} onChange={set('customer_name')} maxLength={120} />
                  </Field>
                  <Field label="Mobile *" className="col-span-2 sm:col-span-2">
                    <input className={input} inputMode="numeric" value={form.mobile} onChange={set('mobile')} placeholder="10 digits" />
                  </Field>
                  <Field label="Address" className="col-span-2 sm:col-span-4">
                    <input className={input} value={form.address} onChange={set('address')} maxLength={300} placeholder="Village / town, taluka" />
                  </Field>
                  <Field label="Date *" className="col-span-2 sm:col-span-2">
                    <input type="date" className={input} value={form.date} onChange={set('date')} />
                  </Field>
                </div>
              </Section>

              <Section n={2} title="Solar system">
                <div className="grid gap-3 grid-cols-2 sm:grid-cols-6">
                  <Field label="Type" className="col-span-2 sm:col-span-3">
                    <Choice options={INSTALLATION_TYPES} value={form.installation_type}
                      onChange={(v) => setForm((f) => ({ ...f, installation_type: v }))} />
                  </Field>
                  <Field label="Phase" className="col-span-2 sm:col-span-3">
                    <Choice options={PHASES} value={form.phase}
                      onChange={(v) => setForm((f) => ({ ...f, phase: v }))} />
                  </Field>
                  <Field label="System size (kW) *" className="sm:col-span-2">
                    <input className={input} inputMode="decimal" value={form.system_kw} onChange={set('system_kw')} placeholder="e.g. 4.7" />
                  </Field>
                  <Field label="Units / month *" className="sm:col-span-2">
                    <input className={input} inputMode="numeric" value={form.monthly_units} onChange={set('monthly_units')} placeholder="Approx." />
                  </Field>
                  <Field
                    label="DC / AC wire"
                    className="col-span-2 sm:col-span-2"
                    hint={form.cable_size ? 'Picked by you' : toNum(form.system_kw) > 0 ? 'From the system size' : undefined}
                  >
                    <select
                      className={input}
                      value={form.cable_size || (toNum(form.system_kw) > 0 ? defaultCable(toNum(form.system_kw)) : '')}
                      onChange={(e) => setForm((f) => ({ ...f, cable_size: e.target.value }))}
                    >
                      {!(toNum(form.system_kw) > 0) && !form.cable_size && <option value="">Enter size first</option>}
                      {CABLE_SIZES.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                  </Field>

                  <SubHead>Inverter</SubHead>
                  <Field label="Company *" className="col-span-2 sm:col-span-2">
                    <select className={input} value={form.inverter_make} onChange={pickInverterMake}>
                      <option value="">Select…</option>
                      {keep('inverter_make', form.inverter_make).map((v) => <option key={v}>{v}</option>)}
                    </select>
                  </Field>
                  <Field label="Capacity *" className="sm:col-span-2">
                    <select className={input} value={form.inverter_kw} onChange={pickInverterKw}>
                      <option value="">Select…</option>
                      {/* Catalog text is "3 kW"; a saved quotation holds the number. */}
                      {[...new Set([...values('inverter_capacity').map((v) => String(toNum(v))), form.inverter_kw].filter(Boolean))]
                        .sort((a, b) => toNum(a) - toNum(b))
                        .map((v) => <option key={v} value={v}>{v} kW</option>)}
                    </select>
                  </Field>
                  <Field label="Warranty" className="sm:col-span-2">
                    <input className={input} value={form.inverter_warranty} onChange={set('inverter_warranty')} maxLength={30} />
                  </Field>

                  <SubHead>Panels</SubHead>
                  <Field label="Company *" className="col-span-2 sm:col-span-2">
                    <select className={input} value={form.panel_company} onChange={pickPanelCompany}>
                      <option value="">Select…</option>
                      {keep('panel_company', form.panel_company).map((v) => <option key={v}>{v}</option>)}
                    </select>
                  </Field>
                  <Field label="Watt *" className="sm:col-span-2">
                    <select className={input} value={form.panel_watt} onChange={set('panel_watt')}>
                      <option value="">Select…</option>
                      {[...new Set([...values('panel_watt').map((v) => String(toInt(v))), form.panel_watt].filter(Boolean))]
                        .sort((a, b) => toInt(a) - toInt(b))
                        .map((v) => <option key={v} value={v}>{v} W</option>)}
                    </select>
                  </Field>
                  <Field label="How many *" className="sm:col-span-2" hint={panelKw ? `${panelKw} kW in all` : undefined}>
                    <input className={input} inputMode="numeric" value={form.no_of_panels} onChange={set('no_of_panels')} maxLength={2} />
                  </Field>
                  <Field label="Type *" className="col-span-2 sm:col-span-4">
                    <select className={input} value={form.panel_type} onChange={set('panel_type')}>
                      {PANEL_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                  </Field>
                  <Field label="Performance warranty" className="col-span-2 sm:col-span-2">
                    <input className={input} value={form.panel_warranty} onChange={set('panel_warranty')} maxLength={30} />
                  </Field>
                </div>
              </Section>

              <Section n={3} title="Price">
                <div className="grid gap-3 grid-cols-2 sm:grid-cols-3 items-start">
                  <Field label="Total price (₹) *">
                    <AmountInput className={input} value={form.total_pay} onChange={(v) => set('total_pay')({ target: { value: v } })} />
                  </Field>
                  <Field label="Subsidy (₹)" hint={subsidyTouched ? undefined : 'From the system size'}>
                    <AmountInput
                      className={input}
                      value={form.subsidy}
                      onChange={(v) => { setSubsidyTouched(true); set('subsidy')({ target: { value: v } }) }}
                    />
                  </Field>
                  <div className="col-span-2 sm:col-span-1 rounded-lg bg-emerald-50 dark:bg-emerald-500/10 border border-emerald-100 dark:border-emerald-500/20 px-3 py-2">
                    <span className="block text-[11px] font-medium text-emerald-800/80 dark:text-emerald-200/80">Price after subsidy</span>
                    <span className="block text-[18px] leading-6 font-bold tabular-nums text-[#1a3a2a] dark:text-emerald-200">
                      {form.total_pay ? fmtINR(after) : '—'}
                    </span>
                  </div>
                </div>
              </Section>
            </fieldset>

            {!wide && actions}
            {!wide && <PreviewPane quotation={payload} issue={issue} />}
          </div>

          {wide && (
            <div className="min-w-0 space-y-4 sticky top-4">
              {actions}
              <PreviewPane quotation={payload} issue={issue} sticky />
            </div>
          )}
        </div>
      ) : (
        <div className={card}>
          {/* Search, maker filter, refresh */}
          <div className="flex flex-wrap items-center gap-2 px-3 sm:px-4 py-2.5 border-b border-gray-200 dark:border-white/10">
            <label className="relative flex-1 min-w-[200px] sm:max-w-sm">
              <span className="sr-only">Search quotations</span>
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
              <input
                className={`${input} pl-9 pr-8`}
                placeholder="Search name or mobile"
                value={search}
                onChange={(e) => { setSearch(e.target.value); setListPage(1) }}
                onKeyDown={(e) => { if (e.key === 'Escape') { setSearch(''); setListPage(1) } }}
              />
              {search && (
                <button
                  type="button"
                  onClick={() => { setSearch(''); setListPage(1) }}
                  aria-label="Clear search"
                  className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 rounded text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </label>
            {seesAll && (
              <select className={`${input} !w-auto min-w-[11rem] pr-7`} value={madeBy} onChange={(e) => { setMadeBy(e.target.value); setListPage(1) }} aria-label="Made by">
                <option value="">Made by: everyone</option>
                {makers.map((m) => <option key={m.id} value={m.id}>{m.name} ({m.count})</option>)}
              </select>
            )}
            <span className={`text-[13px] ${muted} tabular-nums sm:ml-auto`}>
              {listLoading && !list.length ? 'Loading…' : `${listTotal} ${listTotal === 1 ? 'quotation' : 'quotations'}${search ? ' found' : ''}`}
            </span>
            <button className={iconBtn} onClick={() => { reloadList(); loadMakers() }} title="Refresh" aria-label="Refresh">
              <RefreshCw className={`w-4 h-4 ${listLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          {/* Column titles (wide screens) */}
          <div className={`hidden md:grid ${seesAll ? 'md:grid-cols-[minmax(0,1.6fr)_6.5rem_minmax(0,1.3fr)_8.5rem_minmax(0,0.8fr)_7rem]' : 'md:grid-cols-[minmax(0,1.6fr)_6.5rem_minmax(0,1.3fr)_8.5rem_7rem]'} gap-4 px-4 py-2 text-[11px] font-semibold uppercase tracking-wider ${muted} bg-gray-50/70 dark:bg-white/[0.02] border-b border-gray-200 dark:border-white/10`}>
            <span>Customer</span>
            <span>Date</span>
            <span>System</span>
            <span className="text-right">Price</span>
            {seesAll && <span>Made by</span>}
            <span className="text-right">Actions</span>
          </div>

          {!listLoading && list.length === 0 ? (
            <div className={`py-14 text-center text-[13px] ${muted}`}>
              <FileText className="w-8 h-8 mx-auto mb-2 opacity-40" />
              {search ? 'No quotation matches.' : 'No quotations yet.'}
              {!search && (
                <div className="mt-3">
                  <button className={btnPrimary} onClick={startNew}><Plus className="w-4 h-4" /> Make the first one</button>
                </div>
              )}
            </div>
          ) : (
            <ul className={`divide-y divide-gray-100 dark:divide-white/5 ${listLoading ? 'opacity-60' : ''}`}>
              {list.map((q) => {
                const mine = q.mine !== false
                const current = q.id === editingId
                return (
                  <li
                    key={q.id}
                    className={`relative grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1 px-4 py-2.5 md:items-center md:gap-4 ${seesAll ? 'md:grid-cols-[minmax(0,1.6fr)_6.5rem_minmax(0,1.3fr)_8.5rem_minmax(0,0.8fr)_7rem]' : 'md:grid-cols-[minmax(0,1.6fr)_6.5rem_minmax(0,1.3fr)_8.5rem_7rem]'} ${current ? 'bg-emerald-50/70 dark:bg-emerald-500/[0.06]' : 'hover:bg-gray-50 dark:hover:bg-white/[0.03]'}`}
                  >
                    <button className="min-w-0 text-left" onClick={() => open(q)} title={mine ? 'Open to edit' : 'Open (view only)'}>
                      <span className="flex items-center gap-2 text-[14px] font-semibold text-gray-900 dark:text-white">
                        <span className="truncate">{q.customer_name}</span>
                        <SimilarBadge customer={q} shape="tag" />
                        {current && <span className="shrink-0 px-1.5 py-px rounded text-[10px] font-semibold bg-[#1a3a2a] text-white dark:bg-emerald-500 dark:text-[#0f2419]">Open</span>}
                      </span>
                      <span className={`block text-[12px] ${muted} truncate tabular-nums`}>
                        {[q.mobile, q.address].filter(Boolean).join(' · ') || '—'}
                      </span>
                    </button>
                    <span className={`hidden md:block text-[13px] text-gray-700 dark:text-gray-300 tabular-nums`}>{fmtDate(q.date)}</span>
                    <span className="hidden md:block min-w-0 text-[13px] text-gray-700 dark:text-gray-300">
                      <span className="block truncate"><b className="font-semibold text-gray-900 dark:text-white">{q.system_kw} kW</b> · {q.installation_type === 'Commercial' ? 'Commercial' : 'Residential'}</span>
                      <span className={`block text-[12px] ${muted} truncate`}>
                        {[q.no_of_panels && q.panel_watt ? `${q.no_of_panels} × ${q.panel_watt} W` : null, q.panel_company, q.inverter_make].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                    <span className="hidden md:block text-right tabular-nums">
                      <span className="block text-[13px] font-semibold text-gray-900 dark:text-white">{fmtINR(q.total_pay)}</span>
                      <span className={`block text-[12px] ${muted}`}>{fmtINR((q.total_pay || 0) - (q.subsidy || 0))} after</span>
                    </span>
                    {seesAll && (
                      <span className={`hidden md:block text-[13px] truncate ${mine ? 'text-gray-700 dark:text-gray-300' : muted}`}>
                        {mine ? 'You' : (q.created_by_name || 'Someone else')}
                      </span>
                    )}

                    {/* Phones: date, size, price on one line under the name */}
                    <span className={`md:hidden col-start-1 text-[12px] ${muted} tabular-nums truncate`}>
                      {fmtDate(q.date)} · {q.system_kw} kW · <b className="font-semibold text-gray-800 dark:text-gray-200">{fmtINR(q.total_pay)}</b>
                      {seesAll && ` · ${mine ? 'You' : (q.created_by_name || 'Someone else')}`}
                    </span>

                    <span className="row-start-1 col-start-2 md:row-auto md:col-auto flex items-center justify-end gap-0.5">
                      <button className={iconBtn} onClick={() => open(q)} title={mine ? 'Open to edit' : 'View (made by someone else)'} aria-label={mine ? `Edit the quotation for ${q.customer_name}` : `View the quotation for ${q.customer_name}`}>
                        {mine ? <Pencil className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                      </button>
                      <button className={iconBtn} disabled={downloadingId === q.id} onClick={() => downloadSaved(q)} title="Download PDF" aria-label={`Download the quotation for ${q.customer_name}`}>
                        {downloadingId === q.id ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                      </button>
                      {mine ? (
                        <button className={`${iconBtn} hover:!text-red-600 hover:!bg-red-50 dark:hover:!bg-red-500/10`} onClick={() => remove(q)} title="Delete" aria-label={`Delete the quotation for ${q.customer_name}`}>
                          <Trash2 className="w-4 h-4" />
                        </button>
                      ) : (
                        <span className="w-8" aria-hidden="true" />
                      )}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}

          {/* Footer: what's shown, pages */}
          {listTotal > 0 && (
            <div className={`flex flex-wrap items-center gap-3 px-4 py-2.5 border-t border-gray-200 dark:border-white/10 text-[13px] ${muted}`}>
              <span className="tabular-nums">Showing <b className="font-semibold text-gray-800 dark:text-gray-200">{firstShown}–{lastShown}</b> of {listTotal}</span>
              {totalPages > 1 && (
                <nav aria-label="Pages" className="ml-auto flex items-center gap-1">
                  <button
                    disabled={listPage === 1 || listLoading}
                    onClick={() => setListPage((p) => p - 1)}
                    aria-label="Previous page"
                    className="w-8 h-8 flex items-center justify-center rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 disabled:opacity-40 hover:bg-gray-50 dark:hover:bg-white/5"
                  >
                    <ChevronLeft className="w-4 h-4" />
                  </button>
                  {pageList(listPage, totalPages).map((p) => (typeof p === 'string' ? (
                    <span key={p} className="px-1">…</span>
                  ) : (
                    <button
                      key={p}
                      onClick={() => setListPage(p)}
                      aria-current={p === listPage ? 'page' : undefined}
                      className={`min-w-8 h-8 px-2 rounded-lg text-[13px] font-semibold tabular-nums ${p === listPage
                        ? 'bg-[#1a3a2a] text-white dark:bg-emerald-500 dark:text-[#0f2419]'
                        : 'border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5'}`}
                    >
                      {p}
                    </button>
                  )))}
                  <button
                    disabled={listPage === totalPages || listLoading}
                    onClick={() => setListPage((p) => p + 1)}
                    aria-label="Next page"
                    className="w-8 h-8 flex items-center justify-center rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 disabled:opacity-40 hover:bg-gray-50 dark:hover:bg-white/5"
                  >
                    <ChevronRight className="w-4 h-4" />
                  </button>
                </nav>
              )}
            </div>
          )}
        </div>
      )}
      {confirmDialog}
    </div>
  )
}

// The live preview: the quotation drawn on a canvas from the same layout as
// the PDF (utils/quotationPdf.js). A canvas, not the PDF in an <iframe>,
// because phone browsers can't show a PDF inside a page.
function PreviewPane({ quotation, issue, sticky = false }) {
  return (
    <div className={`${card} p-2 min-w-0`}>
      <div className="flex items-baseline justify-between gap-2 px-2 pt-1 pb-2">
        <h2 className="text-[13px] font-semibold text-gray-900 dark:text-white">Preview</h2>
        <span className={`text-[11px] ${muted}`}>{sticky ? 'A4 · updates as you type' : 'Pinch to zoom'}</span>
      </div>
      {issue ? (
        <div className={`${sticky ? 'h-[calc(100vh-22rem)] min-h-[16rem]' : 'py-10'} flex flex-col items-center justify-center text-center gap-2 rounded-lg bg-gray-50 dark:bg-white/[0.03] ${muted}`}>
          <FileText className="w-10 h-10 opacity-40" />
          <p className="text-[13px] px-4">{issue} to see the quotation.</p>
        </div>
      ) : (
        <PreviewCanvas quotation={quotation} sticky={sticky} />
      )}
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
    <div className={`relative rounded-lg overflow-auto bg-white border border-gray-100 dark:border-white/5 ${sticky ? 'max-h-[calc(100vh-22rem)] min-h-[16rem]' : ''}`}>
      <canvas ref={canvasRef} className="block w-full h-auto" style={{ aspectRatio: '595.28 / 841.89' }} aria-label="Quotation preview" role="img" />
      {!ready && (
        <div className={`absolute inset-0 flex items-center justify-center text-sm ${muted}`}>Preparing preview…</div>
      )}
    </div>
  )
}
