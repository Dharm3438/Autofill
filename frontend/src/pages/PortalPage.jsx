import { useState, useEffect, useCallback, useRef } from 'react'
import { Upload, FileSpreadsheet, AlertCircle, Loader2, History, Share2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { getSubsidyChecks, getSubsidyCheck, uploadSubsidyCheck } from '../api/subsidyCheck'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtLocalDay } from '../utils/format'
import { apiError } from '../utils/authForm'
import InstallationModal from '../components/InstallationModal'
import PortalStatusTab from '../components/portal/PortalStatusTab'
import SubsidyTab from '../components/portal/SubsidyTab'
import SubsidySheetModal from '../components/portal/SubsidySheetModal'
import { muted, card, th, td, plural } from '../components/portal/styles'

// Portal page (admin, subsidy:check): upload the portal's application list
// (My_Applications_List.xlsx: the up-to-date status) and its MIS export (.csv:
// dates, subsidy amounts, loans), both together or either alone. One upload
// feeds both tabs; the Subsidy tab needs the MIS. Status: every customer's portal stage (saved on the
// customers), what moved, what to do on the portal (components/portal/PortalStatusTab.jsx).
// Subsidy: whose subsidy came in that isn't ticked here yet, and who to check
// on the portal by hand (components/portal/SubsidyTab.jsx). Server: routers/subsidy_check.py.

const TABS = [
  { key: 'status', label: 'Status' },
  { key: 'subsidy', label: 'Subsidy' },
]
const TAB_KEY = 'portal.tab'
const firstTab = () => {
  const asked = new URLSearchParams(window.location.search).get('tab')
  const saved = asked || localStorage.getItem(TAB_KEY)
  return TABS.some((t) => t.key === saved) ? saved : 'status'
}

const atText = (iso) => {
  if (!iso) return ''
  const d = new Date(iso)
  return `${fmtLocalDay(iso)} ${d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`
}
export default function PortalPage() {
  const { can } = useAuth()
  const [history, setHistory] = useState([])
  const [check, setCheck] = useState(null)
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const [manage, setManage] = useState(null)
  const [sheet, setSheet] = useState(false)      // the day-wise sheet to share
  const [tab, setTabState] = useState(firstTab)
  const setTab = (t) => { setTabState(t); localStorage.setItem(TAB_KEY, t) }
  const fileRef = useRef(null)

  const loadHistory = useCallback(async () => {
    const res = await getSubsidyChecks()
    setHistory(res.data.data)
    return res.data.data
  }, [])

  // Opening the page shows the latest check, so a list left half-ticked can be finished.
  useEffect(() => {
    (async () => {
      try {
        const list = await loadHistory()
        if (list[0]) setCheck((await getSubsidyCheck(list[0].id)).data.data)
      } catch (e) {
        setError(apiError(e, "Couldn't load the uploads"))
      } finally {
        setLoading(false)
      }
    })()
  }, [loadHistory])

  async function upload(fileList) {
    const files = [...(fileList || [])]
    if (!files.length) return
    if (files.length > 2) {
      toast.error('Choose at most two files: the application list (.xlsx) and the MIS export (.csv).')
      return
    }
    if (files.some((f) => !/\.(csv|xlsx)$/i.test(f.name))) {
      toast.error('Upload the portal files: My_Applications_List (.xlsx) and/or Vendor_My_Applications_List (.csv).')
      return
    }
    setUploading(true)
    setError('')
    try {
      const res = await uploadSubsidyCheck(files)
      const data = res.data.data
      setCheck(data)
      loadHistory().catch(() => {})
      const n = (data.counts.new || 0) + (data.counts.awaited || 0)
      const filled = data.dated?.length ? ` Portal date filled in for ${plural(data.dated.length, 'subsidy', 'subsidies')} ticked earlier.` : ''
      const moved = (data.status?.summary?.moved ?? 0) + (data.status?.summary?.missing ?? 0)
      const subsidy = !data.subsidy_checked ? 'Subsidies not checked: add the MIS file for that.'
        : n ? `${plural(n, 'subsidy', 'subsidies')} not ticked yet.` : 'Every disbursed subsidy is ticked.'
      const noList = !data.files?.list ? ' Add the application list too: it shows disbursed subsidies days before the MIS.' : ''
      toast.success(`Portal files read: ${plural(moved, 'customer')} to approve on the Status tab. ${subsidy}${filled}${noList}`, { duration: 8000 })
    } catch (e) {
      toast.error(apiError(e, "Couldn't read the file"))
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function openCheck(id, { scroll = true } = {}) {
    try {
      setCheck((await getSubsidyCheck(id)).data.data)
      if (scroll) window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (e) {
      toast.error(apiError(e, "Couldn't open that upload"))
    }
  }

  // Still to do on the Subsidy tab: subsidies to tick + customers not checked today.
  const subsidyTodo = [...(check?.new || []), ...(check?.awaited || [])].filter((r) => !r.ticked).length
    + (check?.newest ? (check.coming || []).filter((r) => r.customer_id && !r.gone && !r.ticked && !r.checked_today).length : 0)
  const counts = check?.counts || {}
  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5 max-w-[1240px]">
      <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
        <div>
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Portal</h1>
          <p className={`text-[13px] ${muted} max-w-2xl`}>
            Upload both portal files together: the application list (My_Applications_List.xlsx), whose status is up to
            date, and the MIS export (Vendor_My_Applications_List_….csv) for the dates, subsidies and loans. Every
            customer's portal stage is brought up to date, and you see whose subsidy came in and who to check by hand.
          </p>
        </div>
        {history[0] && (
          <p className={`text-[13px] ${muted}`}>
            Last upload: <b className="text-gray-800 dark:text-gray-100">{atText(history[0].at)}</b>
            {history[0].by_name && ` by ${history[0].by_name}`}
          </p>
        )}
      </div>

      {/* Upload */}
      <label
        onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); upload(e.dataTransfer.files) }}
        className={`flex flex-wrap items-center gap-4 p-5 rounded-xl border-2 border-dashed cursor-pointer transition-colors mb-5
          ${dragging ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-500/10' : 'border-gray-300 dark:border-white/15 bg-white dark:bg-[#16201b] hover:border-[#1a3a2a]/50'}`}>
        <div className="w-12 h-12 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 flex items-center justify-center">
          {uploading ? <Loader2 className="w-6 h-6 animate-spin text-[#1a3a2a] dark:text-emerald-300" />
            : <Upload className="w-6 h-6 text-[#1a3a2a] dark:text-emerald-300" />}
        </div>
        <div className="flex-1 min-w-[220px]">
          <div className="text-[15px] font-semibold text-gray-900 dark:text-gray-100">
            {uploading ? 'Checking the files…' : 'Drop both files here (list .xlsx + MIS .csv), or tap to choose them'}
          </div>
          <div className={`text-[13px] ${muted}`}>Select both at once (Ctrl or long-press). Either alone works too: the list alone updates the stages, the MIS is needed for subsidies. Stages and subsidies are saved only when you approve or tick them; an upload by itself only fills in the portal's date on subsidies ticked before it was known.</div>
        </div>
        <span className="inline-flex items-center h-11 px-4 rounded-lg bg-[#1a3a2a] text-white text-[14px] font-semibold">Choose files</span>
        <input ref={fileRef} type="file" multiple className="sr-only" disabled={uploading}
          accept=".csv,text/csv,.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onChange={(e) => upload(e.target.files)} />
      </label>

      {loading && <div className={`text-[14px] ${muted}`}>Loading…</div>}
      {error && <div className="flex items-center gap-2 text-red-700 dark:text-red-300 text-[14px] mb-4"><AlertCircle className="w-4 h-4" />{error}</div>}

      {check && (
        <>
          <div className="flex items-center gap-2 mb-3 text-[13px]">
            <FileSpreadsheet className={`w-4 h-4 ${muted}`} />
            <span className="font-semibold text-gray-800 dark:text-gray-100 truncate">{check.file_name || 'Portal file'}</span>
            {!check.files?.list && <span className="rounded bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300 text-[11.5px] font-semibold px-1.5 py-px" title="Without the application list the status comes from the MIS, which can be behind">MIS only</span>}
            {!check.files?.mis && <span className="rounded bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300 text-[11.5px] font-semibold px-1.5 py-px" title="Without the MIS there are no dates, subsidy amounts or loans">List only</span>}
            <span className={muted}>· {counts.lines} applications · uploaded {atText(check.at)}{check.by_name ? ` by ${check.by_name}` : ''}</span>
          </div>

          <div role="tablist" aria-label="Portal" className="flex gap-1 border-b border-gray-200 dark:border-white/10 mb-5">
            {TABS.map((t) => {
              const badge = t.key === 'subsidy' ? subsidyTodo : ((check.status?.summary?.moved ?? 0) + (check.status?.summary?.missing ?? 0))
              return (
                <button key={t.key} role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
                  className={`-mb-px inline-flex items-center gap-2 h-11 px-4 text-[14px] font-semibold border-b-2 transition-colors
                    ${tab === t.key ? 'border-[#1a3a2a] text-[#1a3a2a] dark:border-emerald-400 dark:text-emerald-300'
                      : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-100'}`}>
                  {t.label}
                  {badge > 0 && (
                    <span className="rounded-full bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300 text-[11.5px] font-bold px-1.5 py-px tabular-nums">
                      {badge}
                    </span>
                  )}
                </button>
              )
            })}
          </div>

          {tab === 'status' && <div className="mb-5"><PortalStatusTab check={check} onOpen={setManage} onCheck={(c) => { setCheck(c); loadHistory().catch(() => {}) }} /></div>}
        </>
      )}

      {check && tab === 'subsidy' && can(PERM.PAYMENTS_MANAGE) && (
        <div className="flex justify-end mb-3">
          <button onClick={() => setSheet(true)}
            className="inline-flex items-center gap-2 h-10 px-4 rounded-lg border border-gray-300 dark:border-white/15 text-[14px] font-semibold text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-white/5">
            <Share2 className="w-4 h-4" /> Share day-wise sheet
          </button>
        </div>
      )}

      {check && tab === 'subsidy' && check.subsidy_checked === false && (
        <div className={`${card} p-5 mb-5 flex items-start gap-2 text-[14px] text-gray-700 dark:text-gray-200`}>
          <AlertCircle className="w-5 h-5 text-amber-600 flex-shrink-0" />
          <div>This upload had only the application list, which has no subsidy dates or amounts. Upload the MIS export
            (with the list) to see whose subsidy came in and tick it.</div>
        </div>
      )}

      {check && tab === 'subsidy' && check.subsidy_checked !== false && (
        <SubsidyTab key={check.id} check={check} onOpen={setManage}
          onCheck={(c) => { setCheck(c); loadHistory().catch(() => {}) }} />
      )}

      {/* Past uploads */}
      {history.length > 0 && (
        <section className={`${card} overflow-hidden`}>
          <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-200 dark:border-white/10">
            <History className={`w-4 h-4 ${muted}`} />
            <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100">Past uploads</h2>
          </div>
          <div className="relative px-4 pb-3 overflow-x-auto">
            <table className="w-full min-w-[760px] border-separate border-spacing-0">
              <thead><tr>
                <th scope="col" className={th}>Uploaded</th><th scope="col" className={th}>By</th>
                <th scope="col" className={th}>File</th>
                <th scope="col" className={`${th} text-right`} title="Applications in the file that matched a customer">Matched</th>
                <th scope="col" className={`${th} text-right`} title="Customers whose portal stage changed">Moved</th>
                <th scope="col" className={`${th} text-right`} title="On the portal before, not in this file">Missing</th>
                <th scope="col" className={`${th} text-right`} title="Subsidies found that weren't ticked here">New subsidies</th>
                <th scope="col" className={`${th} text-right`}>Ticked</th><th scope="col" className={th}><span className="sr-only">Open</span></th>
              </tr></thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.id} className={check?.id === h.id ? 'bg-emerald-50/60 dark:bg-emerald-500/5' : ''}>
                    <td className={td}>{atText(h.at)}</td>
                    <td className={td}>{h.by_name || '—'}</td>
                    <td className={`${td} max-w-[280px] truncate`} title={h.file_name}>{h.file_name || '—'}</td>
                    <td className={`${td} text-right tabular-nums`}>{h.status_match?.matched ?? '—'}</td>
                    <td className={`${td} text-right tabular-nums`}>{h.status_summary ? h.status_summary.moved : '—'}</td>
                    <td className={`${td} text-right tabular-nums`}>{h.status_summary?.missing ?? '—'}</td>
                    <td className={`${td} text-right tabular-nums`}>{(h.counts?.new ?? 0) + (h.counts?.awaited ?? 0)}</td>
                    <td className={`${td} text-right tabular-nums font-semibold`}>{h.ticked_count}</td>
                    <td className={td}>
                      {check?.id === h.id ? <span className={`text-[12.5px] ${muted}`}>Shown</span> : (
                        <button onClick={() => openCheck(h.id)} className="text-[13px] font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline">Open</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {sheet && <SubsidySheetModal onClose={() => setSheet(false)} />}
      {manage && (
        <InstallationModal
          customer={manage}
          canPayments={can(PERM.PAYMENTS_MANAGE)}
          canHold={can(PERM.CUSTOMERS_HOLD)}
          onClose={() => setManage(null)}
          onChanged={() => check && openCheck(check.id, { scroll: false })}
        />
      )}
    </div>
  )
}
