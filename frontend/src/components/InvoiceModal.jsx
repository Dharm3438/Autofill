import { useEffect, useMemo, useRef, useState } from 'react'
import {
  X, Download, Printer, Loader2, Save, FileText, Plus, Trash2, MessageCircle, AlertTriangle, Check,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { getInvoice, markInvoice, saveInvoice } from '../api/invoices'
import {
  buildInvoicePdf, drawInvoicePreview, invoiceFileName, invoiceMessage, invoiceTotals, paise, printInvoice,
} from '../utils/invoicePdf'
import { canShareFile, downloadFile, openWhatsApp } from '../utils/share'
import { fmtINR, fmtLocalDay } from '../utils/format'
import { localToday, workDayProblem, EARLIEST_WORK_DAY } from '../utils/workDay'
import { useConfirm } from '../utils/useConfirm'

const MAX_LINES = 8 // same as models/invoice.py
const input = 'w-full rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-white/5 px-2.5 py-1.5 text-sm text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/30'
const label = 'block text-[11px] font-medium text-gray-500 dark:text-gray-400 mb-0.5'
const btn = 'inline-flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-xl disabled:opacity-50'
const wa = `${btn} border border-[#25D366] text-[#128C7E] dark:text-[#25D366] hover:bg-[#25D366]/10`

// Same rule as INVOICE_NO_RE in models/invoice.py.
const INVOICE_NO_RE = /^[A-Za-z0-9][A-Za-z0-9/\-._ ]{0,39}$/
const invoiceNoChars = (v) => String(v ?? '').replace(/[^A-Za-z0-9/\-._ ]/g, '').slice(0, 40)

const wholeRupees = (v) => String(v ?? '').replace(/[^0-9]/g, '')

// The form's state from a saved invoice or the server's draft.
function toForm(src) {
  return {
    invoice_no: src.invoice_no || '',
    date: src.date || localToday(),
    total: src.total ? String(src.total) : '',
    customer_gstin: src.customer_gstin || '',
    lines: (src.lines || []).map((l) => ({
      key: l.key || null,
      description: l.description || '',
      note: l.note || '',
      hsn: l.hsn || '',
      qty: l.qty != null ? String(l.qty) : '1',
      unit: l.unit || '',
      amount: l.amount != null ? String(l.amount) : '',
      gst_rate: l.gst_rate ?? 5,
    })),
  }
}

// The form as the server takes it (and as the PDF draws it).
function toInvoice(form) {
  return {
    invoice_no: form.invoice_no.trim().replace(/\s+/g, ' '),
    date: form.date,
    total: Number(form.total) || 0,
    customer_gstin: form.customer_gstin.trim() || null,
    lines: form.lines.map((l) => ({
      key: l.key,
      description: l.description.trim(),
      note: l.note.trim() || null,
      hsn: l.hsn.trim() || null,
      qty: Number(l.qty) || 0,
      unit: l.unit.trim() || null,
      amount: Number(l.amount) || 0,
      gst_rate: Number(l.gst_rate),
    })),
  }
}

function problem(inv, savedDate) {
  if (!inv.invoice_no) return 'Enter the invoice number'
  if (!INVOICE_NO_RE.test(inv.invoice_no)) return 'Invoice number: letters, digits and / - . _ only (like INV/26-27/0001)'
  if (!inv.date) return 'Enter the invoice date'
  const dp = workDayProblem(inv.date, savedDate)
  if (dp) return `Invoice date: ${dp}`
  if (!inv.total) return 'Enter the invoice total'
  if (!inv.lines.length) return 'Add at least one line'
  for (const [i, l] of inv.lines.entries()) {
    if (!l.description) return `Line ${i + 1}: enter a description`
    if (!(l.qty > 0)) return `Line ${i + 1}: enter the quantity`
    if (l.hsn && !/^[0-9 ]{2,12}$/.test(l.hsn)) return `Line ${i + 1}: HSN/SAC is digits only`
  }
  const sum = inv.lines.reduce((a, l) => a + l.amount, 0)
  if (sum !== inv.total) return `The lines add up to ${fmtINR(sum)}, not the total ${fmtINR(inv.total)}`
  if (inv.customer_gstin && !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(inv.customer_gstin.toUpperCase())) {
    return 'Customer GSTIN must be 15 characters, like 27ABCDE1234F1Z5'
  }
  return ''
}

// A customer's tax invoice (admin only): the total and its split over the line
// items, a live preview, Save (the admin types the invoice number), then Download,
// Print and WhatsApp (two steps, like receipts: message, then the PDF).
// `onChange(summary)` gets {invoice_no, date, total, sent_at, printed_at} after a save / mark.
export default function InvoiceModal({ customer, onClose, onChange }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [form, setForm] = useState(null)
  const [savedForm, setSavedForm] = useState('')   // serialized form as last saved / loaded (or the draft)
  const [busy, setBusy] = useState('')
  const [messageSent, setMessageSent] = useState(false)
  const canvasRef = useRef(null)
  const [confirm, confirmDialog] = useConfirm()

  function load(d) {
    setData(d)
    const f = toForm(d.invoice || d.draft)
    setForm(f)
    setSavedForm(JSON.stringify(toInvoice(f)))  // a draft counts as unchanged until edited
  }

  useEffect(() => {
    let live = true
    getInvoice(customer.id)
      .then((res) => live && load(res.data.data))
      .catch((err) => live && setError(err.response?.data?.detail || 'Could not load the invoice'))
    return () => { live = false }
  }, [customer.id])

  const inv = useMemo(() => (form ? toInvoice(form) : null), [form])
  const saved = data?.invoice
  const dirty = !!form && JSON.stringify(toInvoice(form)) !== savedForm
  const why = inv ? problem(inv, saved?.date) : ''
  const totals = useMemo(() => (inv ? invoiceTotals(inv.lines) : null), [inv])
  const lineSum = inv ? inv.lines.reduce((a, l) => a + l.amount, 0) : 0
  const ready = !!saved && !dirty   // Download / Print / WhatsApp: what's saved, numbered

  useEffect(() => {
    if (!data || !inv || !canvasRef.current) return
    const timer = setTimeout(() => {
      drawInvoicePreview(canvasRef.current, data, inv, 1.6).catch((err) => console.error(err))
    }, 200)
    return () => clearTimeout(timer)
  }, [data, inv])

  async function close() {
    if (dirty) {
      const ok = await confirm({
        title: 'Close without saving?', tone: 'danger', confirmLabel: 'Close',
        body: 'Your changes to this invoice are not saved.',
      })
      if (!ok) return
    }
    onClose()
  }

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const setLine = (i, patch) => setForm((f) => ({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, ...patch } : l)) }))

  function fillDifference() {
    const last = form.lines.length - 1
    if (last < 0) return
    const rest = (Number(form.total) || 0) - (lineSum - (Number(form.lines[last].amount) || 0))
    if (rest < 0) { toast.error('The other lines already add up to more than the total'); return }
    setLine(last, { amount: String(rest) })
  }

  async function save() {
    if (why) { toast.error(why); return }
    setBusy('save')
    try {
      const res = await saveInvoice(customer.id, { ...toInvoice(form), base_updated_at: saved?.updated_at || null })
      load(res.data.data)
      onChange?.(summary(res.data.data.invoice))
      toast.success(res.data.message || 'Invoice saved')
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Could not save the invoice')
    } finally {
      setBusy('')
    }
  }

  const summary = (i) => i && { invoice_no: i.invoice_no, date: i.date, total: i.total, sent_at: i.sent_at, printed_at: i.printed_at }

  async function mark(what) {
    try {
      const res = await markInvoice(customer.id, what)
      setData(res.data.data)
      onChange?.(summary(res.data.data.invoice))
    } catch {
      // the mark is a convenience; the invoice itself went out
    }
  }

  async function pdfFile() {
    const bytes = await buildInvoicePdf(data, inv)
    return new File([bytes], invoiceFileName(data, inv), { type: 'application/pdf' })
  }

  async function handleDownload() {
    setBusy('download')
    try {
      downloadFile(await pdfFile())
    } catch (err) {
      console.error(err)
      toast.error('Could not make the PDF')
    } finally {
      setBusy('')
    }
  }

  async function handlePrint() {
    setBusy('print')
    try {
      await printInvoice(data, inv)
      mark('printed')
    } catch (err) {
      console.error(err)
      toast.error('Could not print')
    } finally {
      setBusy('')
    }
  }

  function sendMessage() {
    if (!data.customer.CONSUMER_PHONE) { toast.error("This customer has no mobile number"); return }
    openWhatsApp(data.customer.CONSUMER_PHONE, invoiceMessage(data, inv))
    setMessageSent(true)
    mark('sent')
  }

  async function sendPdf() {
    setBusy('share')
    try {
      const file = await pdfFile()
      if (canShareFile(file)) {
        await navigator.share({ files: [file] }).catch(() => {})
      } else {
        downloadFile(file)
        toast('PDF downloaded: attach it in the WhatsApp chat', { icon: '📎' })
      }
      mark('sent')
    } catch (err) {
      console.error(err)
      toast.error('Could not make the PDF')
    } finally {
      setBusy('')
    }
  }

  const c = data?.customer || {}
  const quickTotals = [
    ['Agreement cost', c.AGREEMENT_SYSTEM_COST],
    ['System cost', c.SYSTEM_COST],
  ].filter(([, v]) => v)

  return (
    <>
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-2 sm:p-4" onClick={close}>
      <div
        className="bg-white dark:bg-[#16201b] rounded-2xl shadow-xl w-full max-w-6xl max-h-[94vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between px-5 py-4 border-b border-gray-100 dark:border-white/10">
          <div>
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100 flex items-center gap-2">
              <FileText className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-400" /> Tax Invoice
              {saved?.invoice_no && (
                <span className="text-xs font-semibold px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300">
                  {saved.invoice_no}
                </span>
              )}
            </h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
              {customer.CONSUMER_NAME}
              {saved?.sent_at && ` · ✓ Sent ${fmtLocalDay(saved.sent_at)}`}
              {saved?.printed_at && ` · ✓ Printed ${fmtLocalDay(saved.printed_at)}`}
            </p>
          </div>
          <button onClick={close} className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10 text-gray-400" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        {!data && !error && (
          <div className="p-10 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-gray-400" /></div>
        )}
        {error && <p className="p-6 text-sm text-red-600">{error}</p>}

        {data && form && (
          <div className="flex-1 overflow-y-auto grid lg:grid-cols-[minmax(0,460px)_1fr] gap-5 p-5">
            <div className="space-y-4 min-w-0">
              {!saved && (
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  Pre-filled from the customer. Check the split and the GST rates with your accountant, type the invoice number, then Save.
                </p>
              )}

              <div>
                <label className={label} htmlFor="inv-no">Invoice number <span className="text-red-500">*</span></label>
                <input id="inv-no" className={`${input} font-semibold ${form.invoice_no.trim() ? '' : 'border-red-300 dark:border-red-500/50'}`}
                  value={form.invoice_no} maxLength={40} placeholder="e.g. INV/26-27/0001" required autoFocus={!saved}
                  onChange={(e) => setForm({ ...form, invoice_no: invoiceNoChars(e.target.value) })} />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={label} htmlFor="inv-date">Invoice date</label>
                  <input id="inv-date" type="date" className={input} value={form.date} min={EARLIEST_WORK_DAY} max={localToday()}
                    onChange={(e) => setForm({ ...form, date: e.target.value })} />
                </div>
                <div>
                  <label className={label} htmlFor="inv-total">Invoice total (GST included)</label>
                  <div className="relative">
                    <span className="absolute left-2.5 top-1.5 text-sm text-gray-400">₹</span>
                    <input id="inv-total" inputMode="numeric" className={`${input} pl-6 font-semibold`} value={form.total}
                      onChange={(e) => setForm({ ...form, total: wholeRupees(e.target.value) })} />
                  </div>
                </div>
              </div>
              {quickTotals.length > 0 && (
                <div className="flex flex-wrap gap-1.5 -mt-2">
                  {quickTotals.map(([name, v]) => (
                    <button key={name} type="button" onClick={() => setForm({ ...form, total: String(v) })}
                      className={`text-[11px] px-2 py-0.5 rounded-md border ${Number(form.total) === Number(v)
                        ? 'border-[#1a3a2a] bg-[#1a3a2a] text-white'
                        : 'border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/10'}`}>
                      {name} {fmtINR(v)}
                    </button>
                  ))}
                </div>
              )}

              <div>
                <label className={label} htmlFor="inv-gstin">Customer GSTIN (only if they have one)</label>
                <input id="inv-gstin" className={`${input} uppercase`} value={form.customer_gstin} maxLength={15} placeholder="Unregistered"
                  onChange={(e) => setForm({ ...form, customer_gstin: e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, '') })} />
              </div>

              <div className="space-y-2">
                <p className="text-xs font-semibold text-gray-700 dark:text-gray-200">Line items (amounts include GST)</p>
                {form.lines.map((l, i) => {
                  const tx = totals?.lines[i]
                  return (
                    <div key={i} className="rounded-xl border border-gray-200 dark:border-white/10 p-2.5 space-y-1.5 bg-gray-50/60 dark:bg-white/5">
                      <div className="flex gap-1.5 items-start">
                        <span className="text-xs text-gray-400 pt-2 w-4">{i + 1}</span>
                        <div className="flex-1 min-w-0 space-y-1.5">
                          <input aria-label={`Line ${i + 1} description`} className={input} value={l.description} placeholder="Description"
                            onChange={(e) => setLine(i, { description: e.target.value })} />
                          <input aria-label={`Line ${i + 1} note`} className={`${input} text-xs`} value={l.note} placeholder="Second line (optional): serial no., warranty…"
                            onChange={(e) => setLine(i, { note: e.target.value })} />
                        </div>
                        <button type="button" title="Remove line" disabled={form.lines.length <= 1}
                          onClick={() => setForm({ ...form, lines: form.lines.filter((_, j) => j !== i) })}
                          className="p-1.5 rounded-md text-gray-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-30">
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                      <div className="grid grid-cols-[1fr_0.7fr_0.7fr_1.2fr_0.8fr] gap-1.5 pl-5">
                        <div>
                          <label className={label}>HSN/SAC</label>
                          <input className={input} value={l.hsn} inputMode="numeric"
                            onChange={(e) => setLine(i, { hsn: e.target.value.replace(/[^0-9 ]/g, '') })} />
                        </div>
                        <div>
                          <label className={label}>Qty</label>
                          <input className={input} value={l.qty} inputMode="decimal"
                            onChange={(e) => setLine(i, { qty: e.target.value.replace(/[^0-9.]/g, '') })} />
                        </div>
                        <div>
                          <label className={label}>Unit</label>
                          <input className={input} value={l.unit} maxLength={10} onChange={(e) => setLine(i, { unit: e.target.value })} />
                        </div>
                        <div>
                          <label className={label}>Amount ₹</label>
                          <input className={`${input} text-right font-medium`} value={l.amount} inputMode="numeric"
                            onChange={(e) => setLine(i, { amount: wholeRupees(e.target.value) })} />
                        </div>
                        <div>
                          <label className={label}>GST</label>
                          <select className={input} value={l.gst_rate} onChange={(e) => setLine(i, { gst_rate: Number(e.target.value) })}>
                            {data.gst_rates.map((r) => <option key={r} value={r}>{r}%</option>)}
                          </select>
                        </div>
                      </div>
                      {tx && (
                        <p className="pl-5 text-[11px] text-gray-500 dark:text-gray-400">
                          Taxable ₹{paise(tx.taxable)} + GST ₹{paise(tx.tax)}
                        </p>
                      )}
                    </div>
                  )
                })}
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" disabled={form.lines.length >= MAX_LINES}
                    onClick={() => setForm({ ...form, lines: [...form.lines, { key: null, description: '', note: '', hsn: '', qty: '1', unit: 'No', amount: '0', gst_rate: 18 }] })}
                    className="inline-flex items-center gap-1 text-xs font-medium px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/10 disabled:opacity-40">
                    <Plus className="w-3.5 h-3.5" /> Add line
                  </button>
                </div>
              </div>

              <div className={`rounded-xl p-3 text-sm ${lineSum === inv.total
                ? 'bg-emerald-50 text-emerald-900 dark:bg-emerald-500/10 dark:text-emerald-200'
                : 'bg-amber-50 text-amber-900 dark:bg-amber-500/10 dark:text-amber-200'}`}>
                <div className="flex justify-between gap-2"><span>Lines add up to</span><span className="font-semibold">{fmtINR(lineSum)}</span></div>
                <div className="flex justify-between gap-2"><span>Invoice total</span><span className="font-semibold">{fmtINR(inv.total)}</span></div>
                {lineSum === inv.total ? (
                  <p className="text-xs mt-1 flex items-center gap-1"><Check className="w-3.5 h-3.5" />
                    Taxable ₹{paise(totals.taxable)} · CGST ₹{paise(totals.cgst)} · SGST ₹{paise(totals.sgst)}
                  </p>
                ) : (
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                    <span className="flex items-center gap-1"><AlertTriangle className="w-3.5 h-3.5" />
                      {lineSum > inv.total ? `${fmtINR(lineSum - inv.total)} too much` : `${fmtINR(inv.total - lineSum)} short`}
                    </span>
                    <button type="button" onClick={fillDifference} className="underline font-medium">
                      Adjust the last line to match
                    </button>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap gap-2 pt-1">
                <button onClick={save} disabled={!!busy || (!dirty && !!saved)} title={why || undefined}
                  className={`${btn} bg-[#1a3a2a] text-white hover:bg-[#2d5a3d]`}>
                  {busy === 'save' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                  {saved ? (dirty ? 'Save changes' : 'Saved') : 'Save invoice'}
                </button>
                <button onClick={handleDownload} disabled={!!busy || !ready} title={ready ? undefined : 'Save the invoice first'}
                  className={`${btn} border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/10`}>
                  {busy === 'download' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />} PDF
                </button>
                <button onClick={handlePrint} disabled={!!busy || !ready} title={ready ? undefined : 'Save the invoice first'}
                  className={`${btn} border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/10`}>
                  {busy === 'print' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />} Print
                </button>
              </div>
              <div className="flex flex-wrap gap-2">
                <button onClick={sendMessage} disabled={!!busy || !ready} className={wa}>
                  <MessageCircle className="w-4 h-4" /> 1 · Send message
                </button>
                <button onClick={sendPdf} disabled={!!busy || !ready}
                  className={messageSent ? `${btn} bg-[#25D366] text-white hover:bg-[#1ebe5b]` : wa}>
                  {busy === 'share' ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />} 2 · Send PDF
                </button>
              </div>
              {!ready && saved && dirty && (
                <p className="text-xs text-amber-700 dark:text-amber-400">Save the changes before downloading, printing or sending.</p>
              )}
            </div>

            <div className="bg-gray-100 dark:bg-black/30 rounded-xl p-3 flex justify-center items-start">
              <canvas ref={canvasRef} className="w-full max-w-[680px] h-auto shadow-md bg-white rounded-sm" />
            </div>
          </div>
        )}
      </div>
    </div>
    {confirmDialog}
    </>
  )
}
