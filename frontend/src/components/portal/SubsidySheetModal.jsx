import { useEffect, useMemo, useState } from 'react'
import { X, Copy, Download, FileText, Loader2, Share2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { getSubsidiesReceived } from '../../api/subsidyCheck'
import { apiError } from '../../utils/authForm'
import { fmtDate } from '../../utils/format'
import { copyImage, isTouchDevice, shareOrDownload, toPng } from '../../utils/share'
import { IMAGE_MAX_ROWS, drawSheetImage, drawSheetPages, plainPlural, rupees, sheetImageFile, sheetPdfFile, sheetTotals } from '../../utils/subsidySheet'
import { muted } from './styles'

// Portal → Subsidy → Share sheet: whose subsidy came in, day by day, with the
// amount and the balance they owe us, as an image or a PDF. "Ticked today" is
// what was marked here today, whatever the portal's date (the portal is some
// days behind); the other choices go by the subsidy's own date.

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
const daysAgo = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return iso(d) }

const PERIODS = [
  { key: 'ticked', label: 'Ticked today' },
  { key: 'today', label: 'Today' },
  { key: 'week', label: 'Last 7 days' },
  { key: 'custom', label: 'Custom dates' },
]
const NO_DEALER = '__none__'
const box = 'h-10 rounded-lg border border-gray-300 dark:border-white/15 bg-white dark:bg-[#0f1712] text-[14px] text-gray-900 dark:text-gray-100 px-2.5'
const btn = 'inline-flex items-center justify-center gap-2 h-11 px-4 rounded-lg text-[14px] font-semibold disabled:opacity-50'

export default function SubsidySheetModal({ onClose }) {
  const today = iso(new Date())
  const [period, setPeriod] = useState('ticked')
  const [from, setFrom] = useState(daysAgo(6))
  const [to, setTo] = useState(today)
  const [dealer, setDealer] = useState('')
  const [loaded, setLoaded] = useState({ key: '', rows: [], error: '' })
  const [image, setImage] = useState({ canvas: null, file: null })
  const [busy, setBusy] = useState('')

  const start = period === 'custom' ? from : period === 'week' ? daysAgo(6) : today
  const end = period === 'custom' ? to : today
  const by = period === 'ticked' ? 'ticked' : 'portal'
  const badDates = !start || !end ? 'Choose both dates' : end < start ? 'The To date is before the From date' : ''
  const key = `${by}|${start}|${end}`

  useEffect(() => {
    if (badDates) return undefined
    let live = true
    getSubsidiesReceived(start, end, by)
      .then((res) => { if (live) setLoaded({ key, rows: res.data.data, error: '' }) })
      .catch((e) => { if (live) setLoaded({ key, rows: [], error: apiError(e, "Couldn't load the subsidies") }) })
    return () => { live = false }
  }, [start, end, by, key, badDates])

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const loading = !badDates && loaded.key !== key
  const dealers = useMemo(() => {
    const n = {}
    loaded.rows.forEach((r) => { const d = r.dealer || NO_DEALER; n[d] = (n[d] || 0) + 1 })
    return Object.entries(n).sort(([a], [b]) => a.localeCompare(b))
  }, [loaded])
  // A dealer with nobody in the new period falls back to everyone.
  const picked = dealers.some(([d]) => d === dealer) ? dealer : ''
  const rows = useMemo(() => (loading || badDates ? []
    : loaded.rows.filter((r) => !picked || (r.dealer || NO_DEALER) === picked)), [loaded, loading, badDates, picked])
  const info = useMemo(() => ({
    heading: 'Subsidy received',
    sub: by === 'ticked' ? `Marked on ${fmtDate(start)}` : start === end ? fmtDate(start) : `${fmtDate(start)} to ${fmtDate(end)}`,
    dealer: picked === NO_DEALER ? 'Not set' : picked,
  }), [by, start, end, picked])
  const tooLong = rows.length > IMAGE_MAX_ROWS
  const totals = sheetTotals(rows)

  // Preview: the image itself, or the PDF's first page when the list is too
  // long for one. The file is made alongside, because the share menu must open
  // within seconds of the tap.
  const canvas = useMemo(() => {
    if (!rows.length) return null
    return tooLong ? drawSheetPages(rows, info, 1)[0] : drawSheetImage(rows, info)
  }, [rows, info, tooLong])
  const preview = useMemo(() => canvas?.toDataURL('image/jpeg', 0.85), [canvas])
  useEffect(() => {
    if (!canvas || tooLong) return undefined
    let live = true
    sheetImageFile(canvas, info).then((file) => { if (live) setImage({ canvas, file }) })
      .catch(() => toast.error("Couldn't draw the sheet"))
    return () => { live = false }
  }, [canvas, info, tooLong])
  const file = !tooLong && image.canvas === canvas ? image.file : null

  async function send(what, make) {
    setBusy(what)
    try {
      const how = await shareOrDownload(await make())
      if (how === 'downloaded') toast.success(what === 'pdf' ? 'PDF saved' : 'Image saved')
    } catch (err) {
      if (err?.name === 'NotAllowedError') toast.error('Tap it once more.')
      else if (err?.name !== 'AbortError') toast.error("Couldn't share it")
    } finally {
      setBusy('')
    }
  }

  async function copy() {
    setBusy('copy')
    try {
      if (await copyImage(await toPng(file))) toast.success('Image copied. Paste it in WhatsApp with Ctrl+V.')
      else toast.error("Couldn't copy it. Use Save image instead.")
    } finally {
      setBusy('')
    }
  }

  const touch = isTouchDevice()
  const spin = <Loader2 className="w-4 h-4 animate-spin" />
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-3 sm:p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="Day-wise subsidy sheet" onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl h-[92vh] flex flex-col bg-white dark:bg-[#16201b] rounded-2xl shadow-xl border border-gray-200 dark:border-white/10">
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3">
          <div>
            <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100">Day-wise subsidy sheet</h2>
            <p className={`text-[12.5px] ${muted}`}>Who received the subsidy, how much, and what they still owe us.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2 px-5 pb-3 border-b border-gray-200 dark:border-white/10">
          <select aria-label="Period" className={box} value={period} onChange={(e) => setPeriod(e.target.value)}>
            {PERIODS.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
          </select>
          {period === 'custom' && (
            <>
              <input type="date" aria-label="From" className={box} value={from} max={today} onChange={(e) => setFrom(e.target.value)} />
              <span className={`text-[13px] ${muted}`}>to</span>
              <input type="date" aria-label="To" className={box} value={to} max={today} onChange={(e) => setTo(e.target.value)} />
            </>
          )}
          <select aria-label="Dealer" className={`${box} max-w-[15rem]`} value={picked} onChange={(e) => setDealer(e.target.value)}>
            <option value="">All dealers ({loading || badDates ? 0 : loaded.rows.length})</option>
            {!loading && !badDates && dealers.map(([d, n]) => <option key={d} value={d}>{d === NO_DEALER ? 'Dealer not set' : d} ({n})</option>)}
          </select>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto px-5 py-4 bg-gray-50 dark:bg-black/20">
          {badDates || loaded.error && !loading ? (
            <p className="py-10 text-center text-[14px] text-red-700 dark:text-red-300">{badDates || loaded.error}</p>
          ) : loading ? (
            <p className={`py-10 flex justify-center items-center gap-2 text-[14px] ${muted}`}>{spin} Loading…</p>
          ) : !rows.length ? (
            <p className={`py-10 text-center text-[14px] ${muted}`}>
              {period === 'ticked' ? 'No subsidy was ticked today.' : 'No subsidy came in on these dates.'}
              {period === 'today' && <><br />The portal's dates run some days behind. Try Ticked today or Last 7 days.</>}
            </p>
          ) : (
            <img src={preview} alt={`${info.heading} ${info.sub}: ${plainPlural(totals.count)}, subsidy ${rupees(totals.amount)}, balance ${rupees(totals.balance)}`}
              className="w-full border border-gray-200 dark:border-white/10" />
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 border-t border-gray-200 dark:border-white/10">
          <span className={`text-[13px] ${muted}`}>
            {tooLong ? `${rows.length} customers: too long for one image, use the PDF` : rows.length > 0 && plainPlural(rows.length)}
          </span>
          <div className="flex flex-wrap gap-2">
            <button disabled={!rows.length || !!busy} onClick={() => send('pdf', () => sheetPdfFile(rows, info))}
              className={`${btn} border border-gray-300 dark:border-white/15 text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-white/5`}>
              {busy === 'pdf' ? spin : <FileText className="w-4 h-4" />} {touch ? 'Share PDF' : 'Save PDF'}
            </button>
            {!touch && (
              <button disabled={!file || !!busy} onClick={() => send('image', async () => file)}
                className={`${btn} border border-gray-300 dark:border-white/15 text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-white/5`}>
                <Download className="w-4 h-4" /> Save image
              </button>
            )}
            <button disabled={!file || !!busy} onClick={() => (touch ? send('image', async () => file) : copy())}
              className={`${btn} bg-[#1a3a2a] dark:bg-emerald-600 text-white`}>
              {touch ? <Share2 className="w-4 h-4" /> : <Copy className="w-4 h-4" />} {touch ? 'Share image' : 'Copy image'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
