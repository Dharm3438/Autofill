import { useEffect, useRef, useState } from 'react'
import { X, Download, Printer, Loader2, AlertTriangle, Save, FileText, CheckCircle2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { getBankLetter, saveBankLetterSerials } from '../api/bankLetter'
import {
  bankLetterFileName, buildBankLetterPdf, drawBankLetterPreview, MAX_SERIALS, missingForLetter, printBankLetter,
} from '../utils/bankLetterPdf'
import {
  buildGuaranteePdf, drawGuaranteePreview, guaranteeFileName, missingForGuarantee, printGuarantee,
} from '../utils/guaranteeCertificatePdf'
import { downloadFile } from '../utils/share'

function localToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const SOURCE_LABEL = {
  dcr: 'Read from the uploaded DCR',
  manual: 'Typed in by hand',
  site: 'From the site link',
  portal: 'From the portal import',
}

// "6 of 6 panels from site · Ravi · 12-12-2026"
function siteLine({ worker, day, read, sent }) {
  return [`Site link: ${read} of ${sent} panel serials`, worker, day && day.split('-').reverse().join('-')]
    .filter(Boolean).join(' · ')
}

// The two bank documents, same window: Bajaj Finance gets the work completion
// letter, every other bank loan the guarantee certificate.
const KINDS = {
  bajaj: {
    title: 'Bank Letter — Work Completion',
    build: buildBankLetterPdf, preview: drawBankLetterPreview, print: printBankLetter,
    fileName: bankLetterFileName, missing: missingForLetter,
    wrongBank: (d) => !d.is_bajaj && `This letter is for Bajaj Finance loans. This customer's bank loan is ${d.BANK_LOAN || 'not set'}.`,
  },
  guarantee: {
    title: 'Guarantee Certificate',
    build: buildGuaranteePdf, preview: drawGuaranteePreview, print: printGuarantee,
    fileName: guaranteeFileName, missing: missingForGuarantee,
    wrongBank: (d) => (d.is_bajaj
      ? 'Bajaj Finance loans get the work completion letter instead.'
      : !d.BANK_LOAN && 'This customer has no bank loan set.'),
  },
}

// A bank document for the customer's loan bank: check
// the panel serial numbers (DCR, site link, or typed), then download or print.
export default function BankLetterModal({ customer, kind = 'bajaj', onClose, onEditCustomer }) {
  const doc = KINDS[kind]
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [letterDate, setLetterDate] = useState(localToday())
  const [serialText, setSerialText] = useState('')
  const [saving, setSaving] = useState(false)
  const [busy, setBusy] = useState('')
  const canvasRef = useRef(null)

  useEffect(() => {
    let live = true
    getBankLetter(customer.id)
      .then((res) => {
        if (!live) return
        setData(res.data.data)
        setSerialText((res.data.data.serials || []).join('\n'))
      })
      .catch((err) => live && setError(err.response?.data?.detail || 'Could not load the letter'))
    return () => { live = false }
  }, [customer.id])

  const opts = { letterDate }

  useEffect(() => {
    if (!data || !canvasRef.current) return
    const timer = setTimeout(() => {
      doc.preview(canvasRef.current, data, { letterDate }, 1.6).catch((err) => console.error(err))
    }, 150)
    return () => clearTimeout(timer)
  }, [data, letterDate, doc])

  const typed = serialText.split(/[\s,;]+/).map((s) => s.trim().toUpperCase()).filter(Boolean)
  const dirty = data && typed.join(',') !== (data.serials || []).join(',')

  async function saveSerials() {
    setSaving(true)
    try {
      const res = await saveBankLetterSerials(customer.id, serialText)
      setData(res.data.data)
      setSerialText((res.data.data.serials || []).join('\n'))
      toast.success(res.data.message || 'Saved')
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Could not save the serial numbers')
    } finally {
      setSaving(false)
    }
  }

  async function handleDownload() {
    setBusy('download')
    try {
      const bytes = await doc.build(data, opts)
      downloadFile(new File([bytes], doc.fileName(data), { type: 'application/pdf' }))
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
      await doc.print(data, opts)
    } catch (err) {
      console.error(err)
      toast.error('Could not print')
    } finally {
      setBusy('')
    }
  }

  const missing = data ? doc.missing(data) : []
  const wrongBank = data ? doc.wrongBank(data) : ''
  const lengths = new Set(typed.map((s) => s.length))

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-[#16201b] rounded-2xl shadow-xl w-full max-w-5xl max-h-[94vh] flex flex-col"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between px-5 py-4 border-b border-gray-100 dark:border-white/10">
          <div>
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100 flex items-center gap-2">
              <FileText className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-400" /> {doc.title}
            </h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
              {customer.CONSUMER_NAME}{data?.BANK_LOAN ? ` · ${data.BANK_LOAN}` : ''}
            </p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10 text-gray-400">
            <X className="w-5 h-5" />
          </button>
        </div>

        {!data && !error && (
          <div className="p-10 flex justify-center"><Loader2 className="w-6 h-6 animate-spin text-gray-400" /></div>
        )}
        {error && <p className="p-6 text-sm text-red-600">{error}</p>}

        {data && (
          <div className="flex-1 overflow-y-auto grid lg:grid-cols-[minmax(0,360px)_1fr] gap-5 p-5">
            <div className="space-y-4">
              {wrongBank && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 dark:bg-amber-500/10 dark:border-amber-500/20 p-3 text-xs text-amber-800 dark:text-amber-300">
                  {wrongBank}
                </div>
              )}

              {missing.length > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 dark:bg-amber-500/10 dark:border-amber-500/20 p-3">
                  <p className="text-xs font-semibold text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5" /> Missing on the letter
                  </p>
                  <p className="text-xs text-amber-800 dark:text-amber-300 mt-1">{missing.join(', ')}</p>
                  {onEditCustomer && (
                    <button onClick={() => onEditCustomer(customer)} className="mt-2 text-xs font-medium underline text-amber-900 dark:text-amber-200">
                      Fill in the customer details
                    </button>
                  )}
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">Letter date</label>
                <input
                  type="date"
                  value={letterDate}
                  onChange={(e) => setLetterDate(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 dark:border-white/10 dark:bg-white/5 px-3 py-2 text-sm"
                />
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-gray-600 dark:text-gray-300">
                    Panel serial numbers ({typed.length})
                  </label>
                  {data.serials_source && (
                    <span className="text-[11px] text-emerald-700 dark:text-emerald-400 flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3" /> {SOURCE_LABEL[data.serials_source]}
                    </span>
                  )}
                </div>
                {!data.serials_source && (
                  <p className="text-xs text-gray-500 dark:text-gray-400 mb-1.5">
                    {data.dcr_uploaded
                      ? 'No serial numbers could be read from the DCR. Type them below, one per line.'
                      : 'They come from the DCR (Upload Documents) or the site link — or type them below, one per line.'}
                  </p>
                )}
                <textarea
                  value={serialText}
                  onChange={(e) => setSerialText(e.target.value)}
                  rows={Math.min(12, Math.max(4, typed.length + 1))}
                  spellCheck={false}
                  className="w-full rounded-lg border border-gray-200 dark:border-white/10 dark:bg-white/5 px-3 py-2 text-sm font-mono uppercase"
                  placeholder="WS09269076851608"
                />
                {data.site_panels && (
                  <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">{siteLine(data.site_panels)}</p>
                )}
                {typed.length > MAX_SERIALS && (
                  <p className="text-xs text-amber-700 dark:text-amber-400 mt-1">The letter has room for {MAX_SERIALS} serial numbers; more will be cramped.</p>
                )}
                {lengths.size > 1 && (
                  <p className="text-xs text-amber-700 dark:text-amber-400 mt-1">Some serial numbers are a different length from the others.</p>
                )}
                {dirty && (
                  <button
                    onClick={saveSerials}
                    disabled={saving}
                    className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50"
                  >
                    {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
                    Save serial numbers
                  </button>
                )}
              </div>

              {data.inverter_note && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 dark:bg-amber-500/10 dark:border-amber-500/20 p-3">
                  <p className="text-xs font-semibold text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5" /> Inverter serial number
                  </p>
                  <p className="text-xs text-amber-800 dark:text-amber-300 mt-1">{data.inverter_note}</p>
                </div>
              )}

              {data.warnings?.length > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 dark:bg-amber-500/10 dark:border-amber-500/20 p-3 space-y-1">
                  <p className="text-xs font-semibold text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5" /> Please check
                  </p>
                  {data.warnings.map((w) => (
                    <p key={w} className="text-xs break-words text-amber-800 dark:text-amber-300">{w}</p>
                  ))}
                </div>
              )}

              {data.dcr?.certificate_no && (
                <p className="text-xs text-gray-500 dark:text-gray-400">
                  DCR {data.dcr.certificate_no}
                  {data.dcr.quantity ? ` · ${data.dcr.quantity} panels` : ''}
                  {data.dcr.kw ? ` · ${data.dcr.kw} kW` : ''}
                  {data.dcr.app_no ? ` · ${data.dcr.app_no}` : ''}
                </p>
              )}

              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  onClick={handleDownload}
                  disabled={!!busy || dirty}
                  title={dirty ? 'Save the serial numbers first' : undefined}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-xl bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50"
                >
                  {busy === 'download' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
                  Download PDF
                </button>
                <button
                  onClick={handlePrint}
                  disabled={!!busy || dirty}
                  title={dirty ? 'Save the serial numbers first' : undefined}
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-medium rounded-xl border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/10 disabled:opacity-50"
                >
                  {busy === 'print' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
                  Print
                </button>
              </div>
            </div>

            <div className="bg-gray-100 dark:bg-black/30 rounded-xl p-3 flex justify-center">
              <canvas ref={canvasRef} className="w-full max-w-[640px] h-auto shadow-md bg-white rounded-sm" />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
