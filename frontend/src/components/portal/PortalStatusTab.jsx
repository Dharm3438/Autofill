import { useEffect, useMemo, useState } from 'react'
import toast from 'react-hot-toast'
import { Loader2 } from 'lucide-react'
import { applyPortalStatus } from '../../api/subsidyCheck'
import { apiError } from '../../utils/authForm'
import { Link } from 'react-router-dom'
import { ArrowRight, CheckCircle2, AlertTriangle } from 'lucide-react'
import { fmtDate } from '../../utils/format'
import { STAGES, OWNER_LABEL, OWNER_STYLE } from '../../utils/portalStage'
import { card, muted, th, td, plural } from './styles'
import { Fold, NameCell } from './ui'
import { useConfirm } from '../../utils/useConfirm'
import MatchSummary, { MissingConfirmBody } from './MatchSummary'

// Portal page → Status tab: where every customer stands on the portal after
// the uploaded portal file(s) (server: services/portal_status.py, saved on the check
// as `status`): counts per stage, what moved since the last upload, what we
// still have to do on the portal, and what needs a look. Marking customers
// missing always asks first, naming them.

const DO_ON_PORTAL = [
  { key: 'agreement', title: 'Upload agreement', hint: 'Agreement not uploaded on the portal yet' },
  { key: 'installation', title: 'Submit installation', hint: 'Agreement is up; installation details not submitted' },
  { key: 'subsidy_request', title: 'Request subsidy', hint: 'Inspected; raise the subsidy request' },
  { key: 'subsidy_returned', title: 'Subsidy returned', hint: 'The portal sent the subsidy request back: fix it and send it again' },
]

const LOOK_TEXT = {
  installed_here: 'Panels are in here, but the portal is still before installation: submit the installation',
  net_meter_here: 'Net meter is in here, but the portal still shows inspection pending',
  inspection_returned: 'The portal sent the inspection back',
  subsidy_returned: 'The portal sent the subsidy back',
  not_in_app: 'On the portal, but no customer here has this consumer no or application no',
  not_in_list: 'In the MIS file but not in the application list: the portal may have removed it. Check it there',
  mis_behind: 'The MIS file is behind the application list: its dates for this customer are not in yet',
  reverification: 'The portal marks this application for reverification',
  duplicate: 'The portal marks this application as a duplicate',
}

// Why the Missing list may be wrong (server: `missing_caution`); its rows then start unticked.
const CAUTION_TEXT = {
  mis_only: 'This upload had only the MIS file, which can be some days behind. Upload the application list too before marking anyone missing.',
  many: 'That is a lot of customers at once. Check that the file is the full export and not a filtered part of it before marking them missing.',
}

// Whole days from an ISO date to today (India's day in the browser).
function daysSince(iso) {
  if (!iso) return null
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number)
  const now = new Date()
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.max(0, Math.round((today - Date.UTC(y, m - 1, d)) / 86400000))
}

function StageTiles({ counts }) {
  return (
    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5 mb-5">
      {STAGES.filter((s) => s.key !== 'other' || counts.other).map((s) => (
        <Link key={s.key} to={`/installations?portal_stage=${s.key}`}
          title={`${s.hint}. Opens these customers on Installations.`}
          className={`rounded-xl border p-3 hover:shadow-sm transition-shadow ${card}`}>
          <span className={`inline-block text-[10.5px] font-semibold px-1.5 py-px rounded border ${OWNER_STYLE[s.owner]}`}>
            {OWNER_LABEL[s.owner] || 'Off the list'}
          </span>
          <b className="block text-[26px] leading-tight font-bold mt-1.5 text-gray-900 dark:text-gray-100 tabular-nums">
            {counts[s.key] ?? 0}
          </b>
          <span className="block text-[12.5px] font-medium text-gray-700 dark:text-gray-200">{s.label}</span>
        </Link>
      ))}
    </div>
  )
}

function MoveGroup({ move, onOpen, defaultOpen, ticks, picked, setPicked }) {
  const [open, setOpen] = useState(defaultOpen)
  return (
    <div className="border-b border-gray-100 dark:border-white/5 last:border-0">
      <button onClick={() => setOpen((o) => !o)} aria-expanded={open}
        className="w-full flex flex-wrap items-center gap-2 px-4 py-2.5 text-left hover:bg-gray-50 dark:hover:bg-white/5">
        <span className={`text-[13px] font-medium ${muted}`}>{move.from_label}</span>
        <ArrowRight className={`w-4 h-4 ${move.back ? 'text-red-600' : 'text-emerald-600'}`} />
        <span className={`text-[13.5px] font-bold ${move.back ? 'text-red-700 dark:text-red-300' : 'text-gray-900 dark:text-gray-100'}`}>
          {move.to_label}
        </span>
        <span className="rounded-full bg-gray-100 dark:bg-white/10 text-[12px] font-bold px-2 py-0.5 tabular-nums">{move.people.length}</span>
        {move.back && <span className="text-[12px] text-red-700 dark:text-red-300">went back</span>}
        <span className={`ml-auto text-[12px] ${muted}`}>{open ? 'Hide' : 'Show'}</span>
      </button>
      <TickAll ids={move.people.map((r) => r.customer_id).filter((id) => ticks.has(id))} picked={picked} setPicked={setPicked} />
      {open && (
        <div className="px-4 pb-3 overflow-x-auto">
          <table className="w-full min-w-[620px] border-separate border-spacing-0">
            <thead><tr>
              <th scope="col" className={`${th} w-10`}><span className="sr-only">Approve</span></th>
              <th scope="col" className={th}>Customer</th><th scope="col" className={th}>Consumer no</th>
              <th scope="col" className={th}>Portal app no</th><th scope="col" className={th}>Reached on</th>
            </tr></thead>
            <tbody>
              {move.people.map((r) => (
                <tr key={r.customer_id}>
                  <td className={td}><TickBox id={r.customer_id} ticks={ticks} picked={picked} setPicked={setPicked} /></td>
                  <td className={td}><NameCell row={r} onOpen={onOpen} /></td>
                  <td className={td}>{r.consumer_no || '—'}</td>
                  <td className={td}>{r.subsidy_app_no || '—'}</td>
                  <td className={td}>{fmtDate(r.date) || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// Approval boxes: a row still waiting has a tick box; one already saved shows "Saved".
function TickBox({ id, ticks, picked, setPicked }) {
  if (!ticks.has(id)) return <span className="text-[11.5px] font-semibold text-emerald-700 dark:text-emerald-300">Saved</span>
  return (
    <input type="checkbox" className="w-4 h-4 accent-[#1a3a2a]" checked={picked.has(id)} aria-label="Approve"
      onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n })} />
  )
}

function TickAll({ ids, picked, setPicked }) {
  if (!ids.length) return null
  const all = ids.every((id) => picked.has(id))
  return (
    <label className={`flex items-center gap-2 px-4 pb-2 text-[12.5px] ${muted}`}>
      <input type="checkbox" className="w-4 h-4 accent-[#1a3a2a]" checked={all}
        onChange={() => setPicked((p) => { const n = new Set(p); ids.forEach((id) => (all ? n.delete(id) : n.add(id))); return n })} />
      Tick all {ids.length} here
    </label>
  )
}

function MissingTable({ rows, onOpen, ticks, picked, setPicked }) {
  return (
    <table className="w-full min-w-[680px] border-separate border-spacing-0">
      <thead><tr>
        <th scope="col" className={`${th} w-10`}><span className="sr-only">Approve</span></th>
        <th scope="col" className={th}>Customer</th><th scope="col" className={th}>Consumer no</th>
        <th scope="col" className={th}>Portal app no</th><th scope="col" className={th}>Was at</th>
        <th scope="col" className={th}>Done here</th>
      </tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.customer_id}>
            <td className={td}><TickBox id={r.customer_id} ticks={ticks} picked={picked} setPicked={setPicked} /></td>
            <td className={td}><NameCell row={r} onOpen={onOpen} /></td>
            <td className={td}>{r.consumer_no || '—'}</td>
            <td className={td}>{r.subsidy_app_no || '—'}</td>
            <td className={td}>{r.last_stage_label}</td>
            <td className={td}>{(r.here || []).join(' · ') || '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function TodoTable({ rows, onOpen }) {
  return (
    <table className="w-full min-w-[760px] border-separate border-spacing-0">
      <thead><tr>
        <th scope="col" className={th}>Customer</th><th scope="col" className={th}>Consumer no / app no</th>
        <th scope="col" className={th}>Dealer</th><th scope="col" className={`${th} text-right`}>Waiting</th>
        <th scope="col" className={th}>Done here</th>
      </tr></thead>
      <tbody>
        {rows.map((r) => {
          const days = daysSince(r.since)
          return (
            <tr key={r.customer_id}>
              <td className={td}><NameCell row={r} onOpen={onOpen} sub={<div className={`text-[12px] ${muted}`}>
                {r.city || ''}{r.comment && <div className="text-amber-800 dark:text-amber-300">“{r.comment}”</div>}
              </div>} /></td>
              <td className={td}>{r.consumer_no || '—'}<div className={`text-[12px] ${muted}`}>{r.subsidy_app_no || ''}</div></td>
              <td className={td}>{r.dealer || <span className={muted}>—</span>}</td>
              <td className={`${td} text-right tabular-nums whitespace-nowrap`}>
                {days == null ? '—' : <><b className={days > 30 ? 'text-red-700 dark:text-red-300' : ''}>{days}</b> days</>}
                {r.since && <div className={`text-[11.5px] ${muted}`}>since {fmtDate(r.since)}</div>}
              </td>
              <td className={td}>
                <div className="flex flex-wrap gap-1">
                  {(r.here || []).map((h) => (
                    <span key={h} className="rounded bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300 text-[11.5px] font-semibold px-1.5 py-0.5">{h}</span>
                  ))}
                </div>
              </td>
            </tr>
          )
        })}
      </tbody>
    </table>
  )
}

export default function PortalStatusTab({ check, onOpen, onCheck }) {
  const status = check?.status
  const [open, setOpen] = useState({})
  const toggle = (k) => setOpen((o) => ({ ...o, [k]: !o[k] }))
  const approval = check?.approval || { ticks: [], details: 0, waiting: 0 }
  const ticks = useMemo(() => new Set(approval.ticks), [approval.ticks])
  const [picked, setPicked] = useState(new Set())
  const [details, setDetails] = useState(true)
  const [saving, setSaving] = useState(false)
  const [confirm, confirmDialog] = useConfirm()
  // Everything waiting starts ticked: untick what should not be saved. The
  // missing ones start unticked when that list may be wrong.
  useEffect(() => {
    const doubtful = new Set(status?.missing_caution ? (status.missing || []).map((r) => r.customer_id) : [])
    setPicked(new Set(approval.ticks.filter((id) => !doubtful.has(id))))
    setDetails(true)
  }, [check?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const chosen = [...picked].filter((id) => ticks.has(id))
  const withDetails = details && approval.details > 0
  const toSave = chosen.length + (withDetails ? approval.details : 0)

  async function approve() {
    const ids = new Set(chosen)
    const goneNow = (status.missing || []).filter((r) => ids.has(r.customer_id))
    if (goneNow.length && !(await confirm({
      title: `Mark ${plural(goneNow.length, 'customer')} as Portal missing?`,
      body: <MissingConfirmBody rows={goneNow} others={toSave - goneNow.length} />,
      tone: 'danger',
      confirmLabel: 'Mark missing and save',
    }))) return
    setSaving(true)
    try {
      const res = await applyPortalStatus(check.id, chosen, withDetails)
      onCheck?.(res.data.data)
      toast.success(res.data.message)
    } catch (e) {
      toast.error(apiError(e, "Couldn't save them"))
    } finally {
      setSaving(false)
    }
  }

  if (!status) {
    return (
      <div className={`${card} p-5 text-[14px] text-gray-700 dark:text-gray-200`}>
        This upload was made before the portal status was read. Upload the latest portal files to see every customer's portal stage.
      </div>
    )
  }
  const { counts = {}, moves = [], missing = [], todo = {}, look = [], summary = {} } = status
  const moved = summary.moved ?? moves.reduce((n, m) => n + m.people.length, 0)
  const fewMoves = moved <= 25

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100 mb-1">Portal stage of every customer</h2>
        <p className={`text-[12.5px] ${muted} mb-3`}>
          From this file. {approval.waiting > 0
            ? 'Nothing is saved in the app until you approve the changes below.'
            : 'Every change from this file is saved.'} Tap a stage to open those customers on Installations.
        </p>
        <StageTiles counts={counts} />
      </div>

      <MatchSummary key={check.id} match={status.match} lists={status.match_lists} look={look} onOpen={onOpen} />

      <section className={`${card} overflow-hidden`}>
        <div className="px-4 py-3 border-b border-gray-200 dark:border-white/10">
          <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100">Moved since the last upload · {moved}</h2>
          <p className={`text-[12.5px] ${muted}`}>Each customer whose portal stage changed with this file.</p>
        </div>
        {moves.length === 0 ? (
          <div className="flex items-center gap-2 px-4 py-5 text-[14px] text-gray-600 dark:text-gray-300">
            <CheckCircle2 className="w-5 h-5 text-emerald-600" /> Nobody moved: every customer is where the last upload left them.
          </div>
        ) : moves.map((m) => (
          <MoveGroup key={`${m.from}-${m.to}`} move={m} onOpen={onOpen} defaultOpen={fewMoves}
            ticks={ticks} picked={picked} setPicked={setPicked} />
        ))}
      </section>

      <section className={`${card} overflow-hidden`}>
        <div className="px-4 py-3 border-b border-gray-200 dark:border-white/10">
          <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100">Missing on portal · {missing.length}</h2>
          <p className={`text-[12.5px] ${muted}`}>
            Were on the portal before, but this file has neither their consumer no nor their application no.
            Approving marks them “Portal missing”; you are asked once more before that.
          </p>
        </div>
        {CAUTION_TEXT[status.missing_caution] && (
          <div className="flex items-start gap-2 px-4 py-3 text-[13px] bg-amber-50 text-amber-900 dark:bg-amber-500/10 dark:text-amber-200">
            <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" /> {CAUTION_TEXT[status.missing_caution]} Nobody here is ticked yet.
          </div>
        )}
        {missing.length === 0 ? (
          <div className="flex items-center gap-2 px-4 py-5 text-[14px] text-gray-600 dark:text-gray-300">
            <CheckCircle2 className="w-5 h-5 text-emerald-600" /> Nobody is missing: everyone who was on the portal is still in the file.
          </div>
        ) : (
          <div className="pt-2">
            <TickAll ids={missing.map((r) => r.customer_id).filter((id) => ticks.has(id))} picked={picked} setPicked={setPicked} />
            <div className="px-4 pb-3 overflow-x-auto">
              <MissingTable rows={missing} onOpen={onOpen} ticks={ticks} picked={picked} setPicked={setPicked} />
            </div>
          </div>
        )}
      </section>

      {approval.waiting > 0 && (
        <div className={`${card} sticky bottom-3 z-10 p-3 flex flex-wrap items-center gap-3 shadow-lg`}>
          {approval.details > 0 && (
            <label className="flex items-center gap-2 text-[13px] text-gray-700 dark:text-gray-200">
              <input type="checkbox" className="w-4 h-4 accent-[#1a3a2a]" checked={details} onChange={(e) => setDetails(e.target.checked)} />
              Also refresh dates and loan details for {plural(approval.details, 'customer')} (no stage change)
            </label>
          )}
          <button onClick={approve} disabled={!toSave || saving}
            className="ml-auto inline-flex items-center gap-2 h-10 px-4 rounded-lg bg-[#1a3a2a] text-white text-[14px] font-semibold disabled:opacity-50">
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            Approve and save {toSave}
          </button>
        </div>
      )}

      <div>
        <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100 mb-1">Do on the portal</h2>
        <p className={`text-[12.5px] ${muted} mb-3`}>The next move is ours. Waiting longest first; “Done here” shows work already finished in the app.</p>
        <div className="space-y-3">
          {DO_ON_PORTAL.map((d) => (
            <Fold key={d.key} title={d.title} count={(todo[d.key] || []).length} hint={d.hint}
              open={!!open[d.key]} onToggle={() => toggle(d.key)}>
              {(todo[d.key] || []).length ? <TodoTable rows={todo[d.key]} onOpen={onOpen} />
                : <div className={`text-[13px] ${muted}`}>Nobody here.</div>}
            </Fold>
          ))}
        </div>
      </div>

      <Fold title="Needs a look" count={look.length} tone={look.length ? 'red' : undefined}
        hint="Work done here that the portal is behind on, returns, the MIS behind the list, portal flags, lines not in the app"
        open={!!open.look} onToggle={() => toggle('look')}>
        {look.length === 0 ? <div className={`text-[13px] ${muted}`}>Nothing.</div> : (
          <table className="w-full min-w-[760px] border-separate border-spacing-0">
            <thead><tr>
              <th scope="col" className={th}>Customer</th><th scope="col" className={th}>Consumer no / app no</th>
              <th scope="col" className={th}>What</th><th scope="col" className={th}>Date</th>
            </tr></thead>
            <tbody>
              {look.map((r, i) => (
                <tr key={`${r.kind}-${r.customer_id || r.portal_app_no || i}`}>
                  <td className={td}><NameCell row={r} onOpen={onOpen} /></td>
                  <td className={td}>{r.consumer_no || r.portal_consumer_no || '—'}<div className={`text-[12px] ${muted}`}>{r.subsidy_app_no || r.portal_app_no || ''}</div></td>
                  <td className={td}>
                    <div className="flex items-start gap-1.5">
                      <AlertTriangle className="w-4 h-4 text-amber-600 flex-shrink-0 mt-px" />
                      <span>{LOOK_TEXT[r.kind] || r.kind}{r.comment ? `: “${r.comment}”` : ''}</span>
                    </div>
                    {r.status && <div className={`text-[12px] ${muted}`}>Portal status: {r.status}{r.mis_status ? ` · MIS still says ${r.mis_status}` : ''}</div>}
                  </td>
                  <td className={td}>{fmtDate(r.date || r.our_date) || '—'}{r.our_date && !r.date && <div className={`text-[11.5px] ${muted}`}>done here</div>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Fold>
      {confirmDialog}
    </div>
  )
}
