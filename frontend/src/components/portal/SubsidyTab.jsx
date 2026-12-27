import { useState, useMemo } from 'react'
import { CheckCircle2, Copy, Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { markSubsidyReceived, markSubsidyNotYet } from '../../api/subsidyCheck'
import { fmtINR, fmtDate, fmtKw } from '../../utils/format'
import { apiError } from '../../utils/authForm'
import { useConfirm } from '../../utils/useConfirm'
import { muted, card, th, td, plural } from './styles'
import { Tile, Fold, NameCell } from './ui'

// Portal page → Subsidy: the daily check, top to bottom.
//  1 the MIS has the disbursed date → tick with it
//  2 the application list says Disbursed, the MIS has no date yet → tick; the
//    day of ticking stands in until a later MIS upload brings the real date
//  3 still pending → look each one up on the portal: Came / Not yet
// Server: routers/subsidy_check.py (mark, not-yet).

const LOOK_TEXT = {
  not_in_app: 'Disbursed on the portal, but no customer here has this consumer no or application no',
  not_disbursed: 'Ticked here, but the portal shows no disbursal',
  date_differs: 'Ticked here with a different date',
  date_overdue: 'Ticked from the portal more than 10 days ago, and the MIS still has no date',
}

const btn = 'inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg text-[13px] font-semibold whitespace-nowrap disabled:opacity-50'
const mainBtn = `${btn} bg-[#1a3a2a] dark:bg-emerald-600 text-white`
const plainBtn = `${btn} border border-gray-300 dark:border-white/15 text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-white/5`
const pill = 'rounded-full text-[11.5px] font-semibold px-2 py-0.5 whitespace-nowrap'

const daysSince = (iso) => {
  if (!iso) return null
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number)
  const now = new Date()
  return Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(y, m - 1, d)) / 86400000)
}

const sum = (rows) => rows.reduce((s, r) => s + (r.amount || 0), 0)
const sub = (r) => <div className={`text-[12px] ${muted}`}>{[r.city, fmtKw(r.kw)].filter(Boolean).join(' · ')}</div>

function Section({ title, hint, action, children }) {
  return (
    <section className={`${card} overflow-hidden mb-5`}>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-b border-gray-200 dark:border-white/10">
        <div>
          <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100">{title}</h2>
          <p className={`text-[12.5px] ${muted}`}>{hint}</p>
        </div>
        {action}
      </div>
      {children}
    </section>
  )
}

const Empty = ({ children }) => (
  <div className="flex items-center gap-2 px-4 py-5 text-[14px] text-emerald-700 dark:text-emerald-300">
    <CheckCircle2 className="w-5 h-5 flex-shrink-0" /> {children}
  </div>
)

// The rows to tick (lists 1 and 2).
function TickTable({ rows, selected, onToggle, onOpen, canTick }) {
  return (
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
          {rows.map((r) => (
            <tr key={r.customer_id} className={r.ticked ? 'opacity-60' : ''}>
              <td className={td}>
                {r.ticked ? <CheckCircle2 className="w-[18px] h-[18px] text-emerald-600" aria-label="Ticked" />
                  : canTick && <input type="checkbox" aria-label={`Select ${r.name}`} className="w-[18px] h-[18px] accent-[#1a3a2a]"
                    checked={selected.has(r.customer_id)} onChange={() => onToggle(r.customer_id)} />}
              </td>
              <td className={td}><NameCell row={{ ...r, on_hold: false }} onOpen={onOpen} sub={sub(r)} /></td>
              <td className={td}>{r.consumer_no || r.portal_consumer_no}</td>
              <td className={td}>{r.portal_app_no}</td>
              <td className={td}>{r.dealer || <span className={muted}>—</span>}</td>
              <td className={`${td} text-right tabular-nums`}>{fmtINR(r.amount)}</td>
              <td className={td}>
                <div className="flex flex-wrap gap-1">
                  {r.ticked && <span className="text-[12px] font-semibold text-emerald-700 dark:text-emerald-300">Ticked</span>}
                  {r.on_hold && <span className={`${pill} bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300`}>On hold</span>}
                  {r.category === 'old' && <span className={`${pill} bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-200`}>Old</span>}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export default function SubsidyTab({ check, onCheck, onOpen }) {
  const [confirm, dialog] = useConfirm()
  const dated = check.new
  const awaited = check.awaited || []
  // Everyone still to tick starts selected, except customers on hold.
  const [selected, setSelected] = useState(() => new Set(
    [...dated, ...awaited].filter((r) => !r.ticked && !r.on_hold).map((r) => r.customer_id)))
  const [busy, setBusy] = useState('')      // what is being saved
  const [open, setOpen] = useState(false)

  // Newest disbursal first (the server sorts them).
  const groups = useMemo(() => {
    const out = []
    for (const r of dated) {
      const g = out[out.length - 1]
      if (g && g.date === r.date) g.rows.push(r)
      else out.push({ date: r.date, rows: [r] })
    }
    return out
  }, [dated])

  const left = (rows) => rows.filter((r) => !r.ticked)
  const picked = (rows) => left(rows).filter((r) => selected.has(r.customer_id))
  // Not yet checked today first (then as sorted: waiting longest first), ticked last.
  const rank = (r) => (r.ticked ? 2 : r.checked_today ? 1 : 0)
  const coming = [...check.coming].sort((a, b) => rank(a) - rank(b))
  const pending = left(coming)
  const toCheck = pending.filter((r) => r.customer_id && !r.gone && !r.checked_today)
  const toTick = [...left(dated), ...left(awaited)]
  const counts = check.counts || {}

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

  async function save(what, call) {
    setBusy(what)
    try {
      const res = await call()
      const d = res.data.data
      onCheck(d.check || d)
      if (res.data.message) toast.success(res.data.message)
      d.failed?.forEach((f) => toast.error(`${f.name}: ${f.reason}`, { duration: 8000 }))
    } catch (e) {
      toast.error(apiError(e, "Couldn't save it"))
    } finally {
      setBusy('')
    }
  }

  async function mark(what, rows) {
    if (!rows.length) return
    const noDate = !rows[0].date
    const byDate = {}
    rows.forEach((r) => { if (r.date) byDate[r.date] = (byDate[r.date] || 0) + 1 })
    const one = rows.length === 1
    const ok = await confirm({
      title: one ? `Subsidy received: ${rows[0].name}?` : `Mark ${plural(rows.length, 'customer')} as Subsidy Received?`,
      body: (
        <div className="space-y-2 text-[14px]">
          {sum(rows) > 0 && <p>{fmtINR(sum(rows))}{one ? '' : ' in all'}.</p>}
          {noDate
            ? <p>The portal's date isn't known yet, so today's date is saved for now. A later MIS upload puts in the real date by itself.</p>
            : <ul className="list-disc pl-5">{Object.entries(byDate).map(([d, n]) => <li key={d}>Disbursed {fmtDate(d)}: {n}</li>)}</ul>}
          <p className={muted}>A tick can be undone in Installations → Manage.</p>
        </div>
      ),
      confirmLabel: one ? 'Mark received' : `Mark ${rows.length}`,
    })
    if (ok) await save(what, () => markSubsidyReceived(check.id, rows.map((r) => r.customer_id)))
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text)
      toast.success(`Copied ${text}`)
    } catch {
      toast.error("Couldn't copy it")
    }
  }

  // "Select all" + "Tick N received" of one list.
  const tickBar = (what, rows) => {
    const l = left(rows)
    const p = picked(rows)
    return l.length > 0 && (
      <div className="flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-[13px] font-medium cursor-pointer">
          <input type="checkbox" className="w-[18px] h-[18px] accent-[#1a3a2a]" checked={p.length === l.length}
            onChange={(e) => setMany(l, e.target.checked)} />
          Select all {l.length}
        </label>
        <button onClick={() => mark(what, p)} disabled={!p.length || !!busy} className={mainBtn}>
          {busy === what && <Loader2 className="w-4 h-4 animate-spin" />}
          Tick {p.length} received{sum(p) > 0 && ` · ${fmtINR(sum(p))}`}
        </button>
      </div>
    )
  }

  return (
    <>
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-5">
        <Tile tone="main" label="To tick" value={toTick.length}
          sub={toTick.length ? `${fmtINR(sum(toTick))} received` : 'Nothing left to tick'} />
        <Tile tone="amber" label="To check on portal" value={check.newest ? toCheck.length : 0}
          sub={`of ${pending.length} still pending`} />
        <Tile tone="plain" label="Already ticked here" value={counts.already ?? 0}
          sub={counts.date_awaited ? `+ ${counts.date_awaited} waiting for the portal's date` : `of ${counts.disbursed ?? 0} disbursed on the portal`} />
        <Tile tone="red" label="Needs a look" value={counts.look ?? 0} sub="see the list below" />
      </div>

      {!check.newest && (
        <p className="mb-4 text-[13px] font-medium text-amber-800 dark:text-amber-300">
          This is an older upload. Open the newest one to do lists 2 and 3.
        </p>
      )}
      {check.dated?.length > 0 && (
        <p className="mb-4 text-[13px] text-emerald-800 dark:text-emerald-300">
          This MIS had the date of {plural(check.dated.length, 'subsidy', 'subsidies')} ticked earlier. Filled in:{' '}
          {check.dated.map((r) => `${r.name} (${fmtDate(r.date)})`).join(', ')}.
        </p>
      )}

      <Section title={`1. Received, date confirmed · ${left(dated).length}`} hint="The MIS has the date. Newest first; customers on hold start unticked."
        action={tickBar('new', dated)}>
        {groups.length === 0 && <Empty>Every subsidy with a date in the MIS is ticked here.</Empty>}
        {groups.map((g) => {
          const l = left(g.rows)
          const all = l.every((r) => selected.has(r.customer_id))
          return (
            <div key={g.date} className="px-4 pt-3 pb-2">
              <div className="flex flex-wrap items-center gap-2 mb-2">
                <span className="rounded-full bg-emerald-50 dark:bg-emerald-500/10 text-[#1a3a2a] dark:text-emerald-300 font-bold text-[13px] px-3 py-1">
                  Disbursed {fmtDate(g.date)}
                </span>
                <span className={`text-[13px] ${muted}`}>{plural(g.rows.length, 'customer')} · {fmtINR(sum(g.rows))}</span>
                {l.length > 0 && (
                  <button onClick={() => setMany(l, !all)}
                    className="text-[12.5px] font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline">
                    {all ? 'Unselect this date' : 'Select this date'}
                  </button>
                )}
              </div>
              <TickTable rows={g.rows} selected={selected} onToggle={toggle} onOpen={onOpen} canTick />
            </div>
          )
        })}
      </Section>

      <Section title={`2. Received, date awaited · ${left(awaited).length}`}
        hint="The application list says Disbursed; the MIS has no date yet. A later MIS upload fills it in."
        action={check.newest && tickBar('awaited', awaited)}>
        {awaited.length === 0
          ? <Empty>{check.files?.list ? 'Nobody is waiting only for a date.' : 'Upload the application list too: it shows these.'}</Empty>
          : <div className="px-4 py-2"><TickTable rows={awaited} selected={selected} onToggle={toggle} onOpen={onOpen} canTick={check.newest} /></div>}
      </Section>

      <Section title={`3. Check on portal · ${pending.length}`}
        hint="Verified, money not shown as sent. Look each one up on the portal; waiting longest first.">
        {coming.length === 0 ? <Empty>Nobody is waiting for the subsidy.</Empty> : (
          <div className="overflow-x-auto px-4 py-2">
            <table className="w-full min-w-[860px] border-separate border-spacing-0">
              <thead><tr>
                <th scope="col" className={th}>Customer</th>
                <th scope="col" className={th}>Portal app no</th>
                <th scope="col" className={th}>Dealer</th>
                <th scope="col" className={th}>Verified</th>
                <th scope="col" className={`${th} text-right`}>Subsidy</th>
                <th scope="col" className={`${th} text-right`}>On the portal</th>
              </tr></thead>
              <tbody>
                {coming.map((r, i) => {
                  const days = daysSince(r.verified_on)
                  return (
                    <tr key={r.portal_app_no || i} className={r.ticked ? 'opacity-60' : ''}>
                      <td className={td}><NameCell row={r} onOpen={onOpen} sub={sub(r)} /></td>
                      <td className={td}>
                        {r.portal_app_no && (
                          <button onClick={() => copy(r.portal_app_no)} title="Copy the application number"
                            className="inline-flex items-center gap-1.5 min-h-[36px] text-left hover:underline">
                            {r.portal_app_no} <Copy className={`w-3.5 h-3.5 flex-shrink-0 ${muted}`} />
                          </button>
                        )}
                      </td>
                      <td className={td}>{r.dealer || <span className={muted}>—</span>}</td>
                      <td className={td}>{fmtDate(r.verified_on) || '—'}
                        {days != null && <div className={`text-[12px] ${muted}`}>{plural(days, 'day')} ago</div>}
                      </td>
                      <td className={`${td} text-right tabular-nums`}>{fmtINR(r.amount)}</td>
                      <td className={td}>
                        <div className="flex items-center justify-end gap-2">
                          {r.ticked ? <span className="text-[12.5px] font-semibold text-emerald-700 dark:text-emerald-300">Ticked</span>
                            : !r.customer_id || r.gone ? <span className={`text-[12.5px] ${muted}`}>Not in the app</span> : (
                              <>
                                {r.checked_today
                                  ? <span className={`${pill} bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-200`}>Checked today</span>
                                  : r.checked_on && <span className={`text-[12px] ${muted}`}>Checked {fmtDate(r.checked_on)}</span>}
                                {check.newest && (
                                  <>
                                    <button disabled={!!busy} className={plainBtn}
                                      onClick={() => save(r.customer_id, () => markSubsidyNotYet(check.id, r.customer_id, !r.checked_today))}>
                                      {r.checked_today ? 'Undo' : 'Not yet'}
                                    </button>
                                    <button disabled={!!busy} className={mainBtn} onClick={() => mark(r.customer_id, [r])}>
                                      {busy === r.customer_id && <Loader2 className="w-4 h-4 animate-spin" />} Came
                                    </button>
                                  </>
                                )}
                              </>
                            )}
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <div className="mb-5">
        <Fold title="Needs a look" count={check.look.length} hint="Not found here, ticked without a disbursal, a different date or no date yet"
          open={open} onToggle={() => setOpen((o) => !o)}>
          <table className="w-full min-w-[720px] border-separate border-spacing-0">
            <thead><tr>
              <th scope="col" className={th}>Customer</th><th scope="col" className={th}>Consumer no / app no</th>
              <th scope="col" className={th}>What</th><th scope="col" className={th}>Portal date</th>
              <th scope="col" className={th}>Our date</th>
            </tr></thead>
            <tbody>
              {check.look.map((r, i) => (
                <tr key={i}>
                  <td className={td}><NameCell row={r} onOpen={onOpen} sub={sub(r)} /></td>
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
      {dialog}
    </>
  )
}
