import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { Upload, FileSpreadsheet, CheckCircle2, AlertCircle, Loader2, History } from 'lucide-react'
import toast from 'react-hot-toast'
import { getSubsidyChecks, getSubsidyCheck, uploadSubsidyCheck, markSubsidyReceived } from '../api/subsidyCheck'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR, fmtDate, fmtKw, fmtLocalDay } from '../utils/format'
import { apiError } from '../utils/authForm'
import { useConfirm } from '../utils/useConfirm'
import InstallationModal from '../components/InstallationModal'
import PortalStatusTab from '../components/portal/PortalStatusTab'
import { muted, card, th, td, plural } from '../components/portal/styles'
import { Tile, Fold } from '../components/portal/ui'

// Portal page (admin, subsidy:check): upload the portal's MIS export. One
// upload feeds both tabs. Status: every customer's portal stage (saved on the
// customers), what moved, what to do on the portal (components/portal/PortalStatusTab.jsx).
// Subsidy: whose subsidy came in that isn't ticked here yet, by the date it was
// disbursed; tick them in one go. Server: routers/subsidy_check.py.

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

const LOOK_TEXT = {
  not_in_app: 'Disbursed on the portal, but no customer here has this consumer no or application no',
  not_disbursed: 'Ticked here, but the portal shows no disbursal',
  date_differs: 'Ticked here with a different date',
}

const atText = (iso) => {
  if (!iso) return ''
  const d = new Date(iso)
  return `${fmtLocalDay(iso)} ${d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`
}
export default function PortalPage() {
  const { can } = useAuth()
  const [confirm, dialog] = useConfirm()
  const [history, setHistory] = useState([])
  const [check, setCheck] = useState(null)
  const [selected, setSelected] = useState(() => new Set())
  const [loading, setLoading] = useState(true)
  const [uploading, setUploading] = useState(false)
  const [marking, setMarking] = useState(false)
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const [open, setOpen] = useState({ coming: false, look: false })
  const [manage, setManage] = useState(null)
  const [tab, setTabState] = useState(firstTab)
  const setTab = (t) => { setTabState(t); localStorage.setItem(TAB_KEY, t) }
  const fileRef = useRef(null)

  // Fresh selection for a check: every row still to tick, except customers on hold.
  const show = useCallback((c) => {
    setCheck(c)
    setSelected(new Set((c?.new || []).filter((r) => !r.ticked && !r.on_hold).map((r) => r.customer_id)))
  }, [])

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
        if (list[0]) show((await getSubsidyCheck(list[0].id)).data.data)
      } catch (e) {
        setError(apiError(e, "Couldn't load the uploads"))
      } finally {
        setLoading(false)
      }
    })()
  }, [loadHistory, show])

  async function upload(file) {
    if (!file) return
    if (!/\.csv$/i.test(file.name)) {
      toast.error('Upload the .csv file from the portal (Vendor My Applications List).')
      return
    }
    setUploading(true)
    setError('')
    try {
      const res = await uploadSubsidyCheck(file)
      show(res.data.data)
      loadHistory().catch(() => {})
      const n = res.data.data.counts.new
      const moved = res.data.data.status?.summary?.moved ?? 0
      toast.success(`Portal status read: ${plural(moved, 'customer')} moved. ${n
        ? `${plural(n, 'subsidy', 'subsidies')} not ticked yet.` : 'Every disbursed subsidy is ticked.'}`, { duration: 6000 })
    } catch (e) {
      toast.error(apiError(e, "Couldn't read the file"))
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function openCheck(id, { scroll = true } = {}) {
    try {
      show((await getSubsidyCheck(id)).data.data)
      if (scroll) window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (e) {
      toast.error(apiError(e, "Couldn't open that upload"))
    }
  }

  // New rows grouped by disbursed date, newest first (the server sorts them).
  const groups = useMemo(() => {
    const out = []
    for (const r of check?.new || []) {
      const g = out[out.length - 1]
      if (g && g.date === r.date) g.rows.push(r)
      else out.push({ date: r.date, rows: [r] })
    }
    return out
  }, [check])

  const pending = useMemo(() => (check?.new || []).filter((r) => !r.ticked), [check])
  const picked = pending.filter((r) => selected.has(r.customer_id))
  const pickedAmount = picked.reduce((s, r) => s + (r.amount || 0), 0)

  const toggle = (id) => setSelected((s) => {
    const n = new Set(s)
    if (n.has(id)) n.delete(id); else n.add(id)
    return n
  })
  const setMany = (rows, on) => setSelected((s) => {
    const n = new Set(s)
    rows.forEach((r) => (on ? n.add(r.customer_id) : n.delete(r.customer_id)))
    return n
  })

  async function mark() {
    if (!picked.length) return
    const byDate = {}
    picked.forEach((r) => { byDate[r.date] = (byDate[r.date] || 0) + 1 })
    const ok = await confirm({
      title: `Mark ${plural(picked.length, 'customer')} as Subsidy Received?`,
      body: (
        <div className="space-y-2 text-[14px]">
          <p>Subsidy Received is ticked with the date the portal disbursed it, Done by “Portal MIS”. {fmtINR(pickedAmount)} in all.</p>
          <ul className="list-disc pl-5">
            {Object.entries(byDate).map(([d, n]) => <li key={d}>Disbursed {fmtDate(d)}: {n}</li>)}
          </ul>
          <p className={muted}>A tick can be undone in Installations → Manage.</p>
        </div>
      ),
      confirmLabel: `Mark ${picked.length}`,
    })
    if (!ok) return
    setMarking(true)
    try {
      const res = await markSubsidyReceived(check.id, picked.map((r) => r.customer_id))
      const d = res.data.data
      show(d.check)
      loadHistory().catch(() => {})
      toast.success(res.data.message)
      d.failed.forEach((f) => toast.error(`${f.name}: ${f.reason}`, { duration: 8000 }))
    } catch (e) {
      toast.error(apiError(e, "Couldn't tick them"))
    } finally {
      setMarking(false)
    }
  }

  const counts = check?.counts || {}
  const nameCell = (r) => (
    <div className="min-w-0">
      {r.customer_id ? (
        <button onClick={() => setManage({ id: r.customer_id, CONSUMER_NAME: r.name })}
          className="font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline text-left">{r.name || r.portal_name}</button>
      ) : (
        <span className="font-semibold">{r.portal_name || r.name}</span>
      )}
      <div className={`text-[12px] ${muted}`}>{[r.city, fmtKw(r.kw)].filter(Boolean).join(' · ')}</div>
    </div>
  )

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5 max-w-[1240px]">
      <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
        <div>
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Portal</h1>
          <p className={`text-[13px] ${muted} max-w-2xl`}>
            Upload the portal's MIS export (Vendor_My_Applications_List_….csv): every customer's portal stage is brought
            up to date, and you see whose subsidy came in that isn't ticked here yet.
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
        onDrop={(e) => { e.preventDefault(); setDragging(false); upload(e.dataTransfer.files?.[0]) }}
        className={`flex flex-wrap items-center gap-4 p-5 rounded-xl border-2 border-dashed cursor-pointer transition-colors mb-5
          ${dragging ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-500/10' : 'border-gray-300 dark:border-white/15 bg-white dark:bg-[#16201b] hover:border-[#1a3a2a]/50'}`}>
        <div className="w-12 h-12 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 flex items-center justify-center">
          {uploading ? <Loader2 className="w-6 h-6 animate-spin text-[#1a3a2a] dark:text-emerald-300" />
            : <Upload className="w-6 h-6 text-[#1a3a2a] dark:text-emerald-300" />}
        </div>
        <div className="flex-1 min-w-[220px]">
          <div className="text-[15px] font-semibold text-gray-900 dark:text-gray-100">
            {uploading ? 'Checking the file…' : 'Drop the MIS .csv here, or tap to choose it'}
          </div>
          <div className={`text-[13px] ${muted}`}>Uploading updates each customer's portal stage, nothing else. Subsidies are ticked only when you choose.</div>
        </div>
        <span className="inline-flex items-center h-11 px-4 rounded-lg bg-[#1a3a2a] text-white text-[14px] font-semibold">Choose file</span>
        <input ref={fileRef} type="file" accept=".csv,text/csv" className="sr-only" disabled={uploading}
          onChange={(e) => upload(e.target.files?.[0])} />
      </label>

      {loading && <div className={`text-[14px] ${muted}`}>Loading…</div>}
      {error && <div className="flex items-center gap-2 text-red-700 dark:text-red-300 text-[14px] mb-4"><AlertCircle className="w-4 h-4" />{error}</div>}

      {check && (
        <>
          <div className="flex items-center gap-2 mb-3 text-[13px]">
            <FileSpreadsheet className={`w-4 h-4 ${muted}`} />
            <span className="font-semibold text-gray-800 dark:text-gray-100 truncate">{check.file_name || 'MIS file'}</span>
            <span className={muted}>· {counts.lines} applications · uploaded {atText(check.at)}{check.by_name ? ` by ${check.by_name}` : ''}</span>
          </div>

          <div role="tablist" aria-label="Portal" className="flex gap-1 border-b border-gray-200 dark:border-white/10 mb-5">
            {TABS.map((t) => {
              const badge = t.key === 'subsidy' ? pending.length : (check.status?.summary?.moved ?? 0)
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

          {tab === 'status' && <div className="mb-5"><PortalStatusTab check={check} onOpen={setManage} /></div>}
        </>
      )}

      {check && tab === 'subsidy' && (
        <>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
            <Tile tone="main" label="New subsidies to tick" value={pending.length}
              sub={pending.length ? `${fmtINR(pending.reduce((s, r) => s + (r.amount || 0), 0))} · on ${plural(new Set(pending.map((r) => r.date)).size, 'date')}` : 'Nothing left to tick'} />
            <Tile tone="plain" label="Already ticked here" value={counts.already ?? 0}
              sub={`of ${counts.disbursed ?? 0} disbursed on the portal`} />
            <Tile tone="amber" label="Coming next" value={counts.coming ?? 0} sub="verified, money not yet sent" />
            <Tile tone="red" label="Needs a look" value={counts.look ?? 0} sub="see the list below" />
          </div>

          {/* New subsidies */}
          <section className={`${card} overflow-hidden mb-5`}>
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-gray-200 dark:border-white/10">
              <div>
                <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100">New subsidies: not ticked here</h2>
                <p className={`text-[12.5px] ${muted}`}>Newest disbursal first. Customers on hold start unticked.</p>
              </div>
              {pending.length > 0 && (
                <label className="flex items-center gap-2 text-[13px] font-medium cursor-pointer">
                  <input type="checkbox" className="w-[18px] h-[18px] accent-[#1a3a2a]"
                    checked={picked.length === pending.length}
                    onChange={(e) => setMany(pending, e.target.checked)} />
                  Select all {pending.length}
                </label>
              )}
            </div>
            {groups.length === 0 && (
              <div className="flex items-center gap-2 px-4 py-6 text-[14px] text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="w-5 h-5" /> Every subsidy disbursed on the portal is ticked here.
              </div>
            )}
            {groups.map((g) => {
              const left = g.rows.filter((r) => !r.ticked)
              const amount = g.rows.reduce((s, r) => s + (r.amount || 0), 0)
              return (
                <div key={g.date} className="px-4 pt-3 pb-2">
                  <div className="flex flex-wrap items-center gap-2 mb-2">
                    <span className="rounded-full bg-emerald-50 dark:bg-emerald-500/10 text-[#1a3a2a] dark:text-emerald-300 font-bold text-[13px] px-3 py-1">
                      Disbursed {fmtDate(g.date)}
                    </span>
                    <span className={`text-[13px] ${muted}`}>{plural(g.rows.length, 'customer')} · {fmtINR(amount)}</span>
                    {left.length > 0 && (
                      <button onClick={() => setMany(left, !left.every((r) => selected.has(r.customer_id)))}
                        className="text-[12.5px] font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline">
                        {left.every((r) => selected.has(r.customer_id)) ? 'Unselect this date' : 'Select this date'}
                      </button>
                    )}
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full min-w-[820px] border-separate border-spacing-0">
                      <thead><tr>
                        <th scope="col" className={`${th} w-10`}><span className="sr-only">Select</span></th>
                        <th scope="col" className={th}>Customer</th>
                        <th scope="col" className={th}>Consumer no</th>
                        <th scope="col" className={th}>Portal app no</th>
                        <th scope="col" className={th}>Dealer</th>
                        <th scope="col" className={`${th} text-right`}>Subsidy</th>
                        <th scope="col" className={th}>Note</th>
                      </tr></thead>
                      <tbody>
                        {g.rows.map((r) => (
                          <tr key={r.customer_id} className={r.ticked ? 'opacity-60' : ''}>
                            <td className={td}>
                              {r.ticked ? <CheckCircle2 className="w-[18px] h-[18px] text-emerald-600" aria-label="Ticked" />
                                : <input type="checkbox" aria-label={`Select ${r.name}`} className="w-[18px] h-[18px] accent-[#1a3a2a]"
                                  checked={selected.has(r.customer_id)} onChange={() => toggle(r.customer_id)} />}
                            </td>
                            <td className={td}>{nameCell(r)}</td>
                            <td className={td}>{r.consumer_no || r.portal_consumer_no}</td>
                            <td className={td}>{r.portal_app_no}</td>
                            <td className={td}>{r.dealer || <span className={muted}>—</span>}</td>
                            <td className={`${td} text-right tabular-nums`}>{fmtINR(r.amount)}</td>
                            <td className={td}>
                              <div className="flex flex-wrap gap-1">
                                {r.ticked && <span className="text-[12px] font-semibold text-emerald-700 dark:text-emerald-300">Ticked</span>}
                                {r.on_hold && <span className="rounded-full bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300 text-[11.5px] font-semibold px-2 py-0.5">On hold</span>}
                                {r.category === 'old' && <span className="rounded-full bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-200 text-[11.5px] font-semibold px-2 py-0.5">Old</span>}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )
            })}
          </section>

          <div className="space-y-3 mb-5">
            <Fold title="Coming next" count={check.coming.length} hint="Verified or at “Subsidy Disbursal” on the portal, no money yet"
              open={open.coming} onToggle={() => setOpen((o) => ({ ...o, coming: !o.coming }))}>
              <table className="w-full min-w-[640px] border-separate border-spacing-0">
                <thead><tr>
                  <th scope="col" className={th}>Customer</th><th scope="col" className={th}>Portal app no</th>
                  <th scope="col" className={th}>Portal status</th><th scope="col" className={th}>Verified</th>
                  <th scope="col" className={`${th} text-right`}>Subsidy</th>
                </tr></thead>
                <tbody>
                  {check.coming.map((r, i) => (
                    <tr key={r.portal_app_no || i}>
                      <td className={td}>{nameCell(r)}</td><td className={td}>{r.portal_app_no}</td>
                      <td className={td}>{r.status}</td><td className={td}>{fmtDate(r.verified_on) || '—'}</td>
                      <td className={`${td} text-right tabular-nums`}>{fmtINR(r.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Fold>
            <Fold title="Needs a look" count={check.look.length} hint="Not found here, ticked without a disbursal, or a different date"
              open={open.look} onToggle={() => setOpen((o) => ({ ...o, look: !o.look }))}>
              <table className="w-full min-w-[720px] border-separate border-spacing-0">
                <thead><tr>
                  <th scope="col" className={th}>Customer</th><th scope="col" className={th}>Consumer no / app no</th>
                  <th scope="col" className={th}>What</th><th scope="col" className={th}>Portal date</th>
                  <th scope="col" className={th}>Our date</th>
                </tr></thead>
                <tbody>
                  {check.look.map((r, i) => (
                    <tr key={i}>
                      <td className={td}>{nameCell(r)}</td>
                      <td className={td}>{r.consumer_no || r.portal_consumer_no}<div className={`text-[12px] ${muted}`}>{r.portal_app_no}</div></td>
                      <td className={td}>{LOOK_TEXT[r.kind] || r.kind}</td>
                      <td className={td}>{fmtDate(r.date) || (r.status ? r.status : '—')}</td>
                      <td className={td}>{fmtDate(r.our_date) || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Fold>
          </div>
        </>
      )}

      {/* Past uploads */}
      {history.length > 0 && (
        <section className={`${card} overflow-hidden`}>
          <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-200 dark:border-white/10">
            <History className={`w-4 h-4 ${muted}`} />
            <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100">Past uploads</h2>
          </div>
          <div className="px-4 pb-3 overflow-x-auto">
            <table className="w-full min-w-[640px] border-separate border-spacing-0">
              <thead><tr>
                <th scope="col" className={th}>Uploaded</th><th scope="col" className={th}>By</th>
                <th scope="col" className={th}>File</th>
                <th scope="col" className={`${th} text-right`} title="Customers whose portal stage changed">Moved</th>
                <th scope="col" className={`${th} text-right`} title="Subsidies found that weren't ticked here">New subsidies</th>
                <th scope="col" className={`${th} text-right`}>Ticked</th><th scope="col" className={th}><span className="sr-only">Open</span></th>
              </tr></thead>
              <tbody>
                {history.map((h) => (
                  <tr key={h.id} className={check?.id === h.id ? 'bg-emerald-50/60 dark:bg-emerald-500/5' : ''}>
                    <td className={td}>{atText(h.at)}</td>
                    <td className={td}>{h.by_name || '—'}</td>
                    <td className={`${td} max-w-[280px] truncate`} title={h.file_name}>{h.file_name || '—'}</td>
                    <td className={`${td} text-right tabular-nums`}>{h.status_summary ? h.status_summary.moved : '—'}</td>
                    <td className={`${td} text-right tabular-nums`}>{h.counts?.new ?? 0}</td>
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

      {/* Mark bar */}
      {check && tab === 'subsidy' && pending.length > 0 && (
        <div className="sticky bottom-0 z-30 mt-5 -mx-4 sm:-mx-6 lg:-mx-8 border-t border-gray-200 dark:border-white/10 bg-white/95 dark:bg-[#111a15]/95 backdrop-blur">
          <div className="px-4 sm:px-6 lg:px-8 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="text-[14px] text-gray-800 dark:text-gray-100">
              <b>{picked.length} selected</b>{picked.length > 0 && ` · ${fmtINR(pickedAmount)}`}
              <span className={`hidden sm:inline ${muted}`}> · ticked with the portal's disbursed date, Done by “Portal MIS”</span>
            </div>
            <button onClick={mark} disabled={!picked.length || marking}
              className="inline-flex items-center gap-2 h-11 px-5 rounded-lg bg-[#1a3a2a] dark:bg-emerald-600 text-white text-[14px] font-semibold disabled:opacity-50">
              {marking && <Loader2 className="w-4 h-4 animate-spin" />}
              Mark {picked.length} as Subsidy Received
            </button>
          </div>
        </div>
      )}

      {manage && (
        <InstallationModal
          customer={manage}
          canPayments={can(PERM.PAYMENTS_MANAGE)}
          canHold={can(PERM.CUSTOMERS_HOLD)}
          onClose={() => setManage(null)}
          onChanged={() => check && openCheck(check.id, { scroll: false })}
        />
      )}
      {dialog}
    </div>
  )
}
