import { useState } from 'react'
import { card, muted, th, td, plural } from './styles'
import { Fold, NameCell } from './ui'

// Portal page → Status tab: how the uploaded file and the app's customers line
// up (server: `match` / `match_lists` of services/portal_status.py). Every line
// of the file and every customer is in exactly one count, so both sides add up.

function Row({ label, value, strong, tone, hint }) {
  const color = tone === 'red' && value ? 'text-red-700 dark:text-red-300' : 'text-gray-900 dark:text-gray-100'
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 border-b border-gray-100 dark:border-white/5 last:border-0">
      <span className={`text-[13.5px] ${strong ? 'font-semibold text-gray-900 dark:text-gray-100' : 'text-gray-700 dark:text-gray-200'}`}>
        {label}
        {hint && <span className={`block text-[12px] font-normal ${muted}`}>{hint}</span>}
      </span>
      <b className={`tabular-nums ${strong ? 'text-[18px]' : 'text-[15px]'} ${color}`}>{value}</b>
    </div>
  )
}

function People({ rows, onOpen, extra }) {
  if (!rows.length) return <div className={`text-[13px] ${muted}`}>Nobody here.</div>
  return (
    <table className="w-full min-w-[620px] border-separate border-spacing-0">
      <thead><tr>
        <th scope="col" className={th}>Customer</th><th scope="col" className={th}>Consumer no</th>
        <th scope="col" className={th}>Portal app no</th>
        {extra && <th scope="col" className={th}>{extra.title}</th>}
      </tr></thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={`${r.customer_id || r.portal_app_no || r.portal_consumer_no}-${i}`}>
            <td className={td}><NameCell row={r} onOpen={onOpen} /></td>
            <td className={td}>{r.consumer_no || '—'}</td>
            <td className={td}>{r.subsidy_app_no || '—'}</td>
            {extra && <td className={td}>{extra.cell(r)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  )
}

export default function MatchSummary({ match: m, lists = {}, look = [], onOpen }) {
  const [open, setOpen] = useState({})
  if (!m) return null       // uploads made before the match was kept
  const notInApp = look.filter((r) => r.kind === 'not_in_app')
  const both = m.both + m.list_only > 0 && m.both + m.mis_only > 0
  const folds = [
    { key: 'not_in_app', title: 'On the portal, not in the app', rows: notInApp.map((r) => ({ ...r, consumer_no: r.portal_consumer_no, subsidy_app_no: r.portal_app_no })),
      hint: 'No customer here has this consumer no or application no',
      extra: { title: 'Portal status', cell: (r) => r.status || '—' } },
    { key: 'by_app_no', title: 'Matched by application no only', rows: lists.by_app_no || [],
      hint: 'The consumer no differs or is blank: check it',
      extra: { title: 'Consumer no on the portal', cell: (r) => r.portal_consumer_no || '—' } },
    { key: 'second', title: 'Second application of the same customer', rows: lists.second || [],
      hint: 'Left out: the first one in the file is used',
      extra: { title: 'The application left out', cell: (r) => [r.portal_app_no, r.status].filter(Boolean).join(' · ') || '—' } },
    { key: 'before_missing', title: 'Marked missing before', rows: lists.before_missing || [],
      hint: 'Still not on the portal',
      extra: { title: 'Last portal status', cell: (r) => r.status || '—' } },
    { key: 'never', title: 'Never on the portal', rows: lists.never || [],
      hint: 'In the app, but no upload has had them yet' },
  ].filter((f) => f.rows.length)

  return (
    <section>
      <h2 className="text-[16px] font-bold text-gray-900 dark:text-gray-100 mb-1">How the file matched</h2>
      <p className={`text-[12.5px] ${muted} mb-3`}>
        Matched by consumer no first, then by portal application no. Every application and every customer is counted once.
      </p>
      <div className="grid md:grid-cols-2 gap-3 mb-3">
        <div className={`${card} px-4 py-3`}>
          <Row strong label="Applications on the portal" value={m.lines}
            hint={both ? `${m.both} in both files · ${m.list_only} only in the list · ${m.mis_only} only in the MIS` : undefined} />
          <Row label="Matched to a customer" value={m.matched}
            hint={`${m.by_consumer_no} by consumer no · ${m.by_app_no} by application no only`} />
          <Row label="Second application of a matched customer" value={m.second} />
          <Row label="Not in the app" value={m.not_in_app} tone="red" />
        </div>
        <div className={`${card} px-4 py-3`}>
          <Row strong label="Customers in the app" value={m.customers} />
          <Row label="Matched on the portal" value={m.matched} />
          <Row label="Missing now" value={m.missing} tone="red" hint="On the portal before, not in this file" />
          <Row label="Marked missing before" value={m.before_missing} />
          <Row label="Never on the portal" value={m.never} />
        </div>
      </div>
      <div className="space-y-3">
        {folds.map((f) => (
          <Fold key={f.key} title={f.title} count={f.rows.length} hint={f.hint}
            open={!!open[f.key]} onToggle={() => setOpen((o) => ({ ...o, [f.key]: !o[f.key] }))}>
            <People rows={f.rows} onOpen={onOpen} extra={f.extra} />
          </Fold>
        ))}
      </div>
    </section>
  )
}

// The popup before customers are marked missing: who they are.
export function MissingConfirmBody({ rows, others }) {
  return (
    <>
      <p>These were on the portal before and are not in this file. They will show <b>Portal missing</b> everywhere in the app
        and leave the lists that show only customers on the portal. If a later file has them, they come back.</p>
      <ul className="mt-3 max-h-60 overflow-y-auto divide-y divide-gray-100 dark:divide-white/5 border border-gray-200 dark:border-white/10 rounded-lg">
        {rows.map((r) => (
          <li key={r.customer_id} className="px-3 py-2">
            <b>{r.name}</b>
            <div className={`text-[12px] ${muted}`}>
              {[r.consumer_no, `was at ${r.last_stage_label}`, ...(r.here || [])].filter(Boolean).join(' · ')}
            </div>
          </li>
        ))}
      </ul>
      {others > 0 && <p className="mt-3">{plural(others, 'other customer')} will be updated at the same time.</p>}
    </>
  )
}
