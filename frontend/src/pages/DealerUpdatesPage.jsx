import { useState, useEffect, useCallback } from 'react'
import { FileText, Send, FlaskConical, Loader2, RefreshCw, PauseCircle, PlayCircle, AlertTriangle } from 'lucide-react'
import toast from 'react-hot-toast'
import {
  getDealerUpdates, previewDealerUpdate, testDealerUpdate, sendDealerUpdate, runDealerUpdates,
  saveDealerUpdateSettings, refreshDealerUpdateStatus,
} from '../api/dealerUpdates'
import { fmtINR, fmtLocalDay } from '../utils/format'
import { apiError } from '../utils/authForm'
import { useConfirm } from '../utils/useConfirm'
import { muted, card, th, td, plural } from '../components/portal/styles'
import { Tile } from '../components/portal/ui'
import PageLoading from '../components/PageLoading'

// Dealer WhatsApp (admin, dealer_updates:manage): every morning each dealer gets Marathi WhatsApp
// messages, each with a PDF. Two reports, switched at the top (each its own template, pause and
// daily send): Payment = panels pending, then not started, with the money to collect; Agreement
// pending = customers at Upload agreement, the dealer sends us Aadhaar copy + signature. Here:
// today's figures per dealer, preview the PDF, send a test to any number, send one dealer or
// everyone now, pause the morning run. Server: routers/dealer_updates.py, services/dealer_*.py.

const TEST_KEY = 'dealerUpdates.testTo'
const REPORT_KEY = 'dealerUpdates.report'
const REPORTS = {
  payment: {
    tab: 'Payment to collect',
    about: 'customers on the portal whose panels are pending, then those not started, oldest first, with the money to collect (own share − received).',
    help: 'Document header and 7 variables: dealer, date, panels pending count + amount, not started count + amount, customers over 30 days.',
    none: 'No dealer has a customer with panels pending or not started.',
  },
  agreement: {
    tab: 'Agreement pending',
    about: 'customers whose upload agreement is pending on the portal, oldest first: the dealer sends us an Aadhaar copy and a signature on white paper for each, then follows up with us.',
    help: 'Document header and 5 variables: dealer, date, customers pending, of them work started, work not started.',
    none: 'No dealer has a customer with upload agreement pending.',
  },
}
const rs = (n) => fmtINR(n || 0)
const atText = (iso) => {
  if (!iso) return ''
  const d = new Date(iso)
  return `${fmtLocalDay(iso)} ${d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`
}
const KIND = { daily: 'Morning', manual: 'By hand', test: 'Test' }
const STATUS = {
  sending: ['Sending…', 'bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-300'],
  sent: ['Sent', 'bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300'],
  delivered: ['Delivered', 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'],
  read: ['Read', 'bg-emerald-600 text-white'],
  failed: ['Failed', 'bg-red-100 text-red-800 dark:bg-red-500/15 dark:text-red-300'],
}

function StatusChip({ send }) {
  if (!send) return <span className={`text-[12px] ${muted}`}>Not sent yet</span>
  const [label, cls] = STATUS[send.status] || [send.status, STATUS.sending[1]]
  return (
    <div className="leading-tight">
      <span className={`inline-block rounded-full px-2 py-0.5 text-[11.5px] font-semibold ${cls}`} title={send.error || ''}>{label}</span>
      <div className={`text-[11.5px] mt-0.5 ${muted}`}>{KIND[send.kind] || send.kind} · {atText(send.at)}</div>
    </div>
  )
}

const btn = 'inline-flex items-center justify-center gap-1.5 h-8 px-2.5 rounded-lg text-[12.5px] font-semibold border transition-colors disabled:opacity-50'
const plain = `${btn} border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5`
const main = `${btn} border-transparent bg-[#1a3a2a] text-white hover:bg-[#244d38] dark:bg-emerald-700`

export default function DealerUpdatesPage() {
  const [confirm, dialog] = useConfirm()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')        // "<action>:<dealer>" while a request runs
  const [testTo, setTestTo] = useState(() => localStorage.getItem(TEST_KEY) || '')
  const [tpl, setTpl] = useState({ template: '', language: '' })
  const [report, setReport] = useState(() => (REPORTS[localStorage.getItem(REPORT_KEY)] ? localStorage.getItem(REPORT_KEY) : 'payment'))
  const R = REPORTS[report]
  const isPay = report === 'payment'

  const load = useCallback(async () => {
    try {
      const res = await getDealerUpdates(report)
      setData(res.data.data)
      setTpl({ template: res.data.data.settings.template, language: res.data.data.settings.language })
      setError('')
    } catch (e) {
      setError(apiError(e, 'Could not load the dealer updates'))
    }
  }, [report])

  function pick(next) {
    if (next === report || busy) return
    localStorage.setItem(REPORT_KEY, next)
    setData(null)
    setReport(next)
  }
  useEffect(() => { load() }, [load])

  async function act(key, fn, ok) {
    setBusy(key)
    try {
      const res = await fn()
      if (ok) toast.success(typeof ok === 'function' ? ok(res.data) : ok)
      await load()
    } catch (e) {
      toast.error(apiError(e))
    } finally {
      setBusy('')
    }
  }

  async function preview(dealer) {
    // Open the tab on the tap itself, so no pop-up blocker stops it.
    const win = window.open('', '_blank')
    setBusy(`preview:${dealer}`)
    try {
      const { url } = (await previewDealerUpdate(report, dealer)).data.data
      if (win && !win.closed) { win.opener = null; win.location.href = url } else window.open(url, '_blank', 'noopener')
    } catch (e) {
      if (win && !win.closed) win.close()
      toast.error(apiError(e))
    } finally {
      setBusy('')
    }
  }

  function test(dealer) {
    const to = testTo.replace(/\D/g, '').slice(-10)
    if (to.length !== 10) { toast.error('Type your 10-digit mobile in "Test number" first'); return }
    localStorage.setItem(TEST_KEY, to)
    act(`test:${dealer}`, () => testDealerUpdate(report, dealer, to), `Test of ${dealer} sent to ${to}`)
  }

  async function sendOne(d) {
    const ok = await confirm({
      title: `Send to ${d.dealer} now?`,
      body: isPay
        ? <p>WhatsApp to {d.phone}: {plural(d.panels, 'customer')} with panels pending ({rs(d.panels_to_collect)}) and {plural(d.not_started, 'customer')} not started ({rs(d.not_started_to_collect)}), with the PDF.</p>
        : <p>WhatsApp to {d.phone}: {plural(d.count, 'customer')} with upload agreement pending ({d.started} with work started, {d.not_started} not started), asking for their Aadhaar copy and signature, with the PDF.</p>,
      confirmLabel: 'Send now',
    })
    if (ok) act(`send:${d.dealer}`, () => sendDealerUpdate(report, d.dealer), `Sent to ${d.dealer}`)
  }

  async function sendAll() {
    const ready = data.dealers.filter((d) => d.phone_ok && d.wanted)
    const ok = await confirm({
      title: `Send today's ${isPay ? 'payment update' : 'agreement pending list'} to every dealer now?`,
      body: <p>{plural(ready.length, 'dealer')} with a mobile get it now. Anyone who already had today's morning message is skipped. This counts as today's morning send.</p>,
      confirmLabel: 'Send to all',
    })
    if (ok) {
      act('run', () => runDealerUpdates(report), (r) => {
        const x = r.data
        return `Sent to ${x.sent.length}${x.failed.length ? `, ${x.failed.length} failed` : ''}${x.already.length ? `, ${x.already.length} already had it` : ''}`
      })
    }
  }

  async function togglePause() {
    const paused = !data.settings.paused
    const ok = await confirm({
      title: paused ? 'Pause the morning messages?' : 'Start the morning messages?',
      body: <p>{paused ? 'No dealer gets the automatic morning message until you start it again. You can still send by hand.'
        : `Every morning (about 9:30) every dealer with a mobile gets their ${isPay ? 'payment update' : 'agreement pending list'} on WhatsApp, using the template "${data.settings.template}".`}</p>,
      confirmLabel: paused ? 'Pause' : 'Start',
      tone: paused ? 'danger' : undefined,
    })
    if (ok) act('pause', () => saveDealerUpdateSettings(report, { paused }), paused ? 'Paused' : 'Morning messages are on')
  }

  const tabs = (
    <div className="inline-flex rounded-xl border border-gray-200 dark:border-white/10 p-1 mb-4 bg-white dark:bg-white/5">
      {Object.entries(REPORTS).map(([k, r]) => (
        <button key={k} onClick={() => pick(k)}
          className={`h-8 px-3 rounded-lg text-[13px] font-semibold ${k === report ? 'bg-[#1a3a2a] text-white dark:bg-emerald-700' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/5'}`}>
          {r.tab}
        </button>
      ))}
    </div>
  )

  if (error && !data) return <div className="p-6"><div className="text-red-700 dark:text-red-300">{error}</div></div>
  if (!data || data.report !== report) return <div className="px-4 sm:px-6 lg:px-8 py-4">{tabs}<PageLoading /></div>

  const s = data.settings
  const sum = (k) => data.dealers.reduce((a, d) => a + (d[k] || 0), 0)
  const noPhone = data.dealers.filter((d) => !d.phone_ok)

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5 max-w-[1240px]">
      {dialog}
      <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
        <div>
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Dealer WhatsApp</h1>
          <p className={`text-[13px] ${muted} max-w-2xl`}>
            Every morning each dealer gets a WhatsApp message with a PDF: {R.about}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button onClick={togglePause} disabled={!!busy}
            className={`${btn} ${s.paused ? 'border-amber-300 bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/30'
              : 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/30'}`}>
            {s.paused ? <PauseCircle size={15} /> : <PlayCircle size={15} />}
            {s.paused ? 'Morning messages paused · Start' : 'Morning messages on · Pause'}
          </button>
          <button onClick={sendAll} disabled={!!busy || !data.configured} className={main}>
            {busy === 'run' ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />} Send to all now
          </button>
        </div>
      </div>

      {tabs}

      {!data.configured && (
        <div className="mb-4 flex gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-[13px] text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
          <AlertTriangle size={16} className="mt-0.5 flex-shrink-0" />
          WhatsApp is not set up on the server: add MSG91_AUTHKEY and MSG91_WHATSAPP_NUMBER on Render.
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-4">
        <Tile tone="main" label="Dealers" value={data.dealers.length}
          sub={noPhone.length ? `${noPhone.length} without a mobile` : 'all have a mobile'} />
        {isPay ? <>
          <Tile tone="plain" label="Panels pending" value={sum('panels')} sub={`${rs(sum('panels_to_collect'))} to collect`} />
          <Tile tone="plain" label="Not started" value={sum('not_started')} sub={`${rs(sum('not_started_to_collect'))} to collect`} />
        </> : <>
          <Tile tone="plain" label="Work started" value={sum('started')} sub="signatures needed first" />
          <Tile tone="plain" label="Work not started" value={sum('not_started')} sub={`${sum('count')} agreements pending in all`} />
        </>}
        <Tile tone="red" label="Over 30 days" value={sum('late')} sub="since the portal date" />
      </div>

      <div className={`${card} p-3 mb-4 flex flex-wrap items-end gap-3`}>
        <label className="text-[12.5px]">
          <span className={`block mb-1 ${muted}`}>Test number (your mobile)</span>
          <input value={testTo} onChange={(e) => setTestTo(e.target.value)} inputMode="numeric" placeholder="10-digit mobile"
            className="h-9 w-44 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-white/5 px-2.5 text-[13px]" />
        </label>
        <label className="text-[12.5px]">
          <span className={`block mb-1 ${muted}`}>MSG91 template</span>
          <input value={tpl.template} onChange={(e) => setTpl({ ...tpl, template: e.target.value.trim() })}
            className="h-9 w-56 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-white/5 px-2.5 text-[13px] font-mono" />
        </label>
        <label className="text-[12.5px]">
          <span className={`block mb-1 ${muted}`}>Language</span>
          <input value={tpl.language} onChange={(e) => setTpl({ ...tpl, language: e.target.value.trim() })}
            className="h-9 w-20 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-white/5 px-2.5 text-[13px] font-mono" />
        </label>
        {(tpl.template !== s.template || tpl.language !== s.language) && (
          <button className={main} disabled={!!busy}
            onClick={() => act('tpl', () => saveDealerUpdateSettings(report, tpl), 'Template saved')}>Save template</button>
        )}
        <p className={`text-[12px] ${muted} basis-full`}>
          The template must be approved in MSG91 with a {R.help}
        </p>
      </div>

      <div className={`${card} overflow-x-auto mb-4`}>
        <table className="w-full min-w-[860px]">
          <thead>
            <tr>
              <th className={th}>Dealer</th>
              {isPay ? <>
                <th className={`${th} text-right`}>Panels pending</th>
                <th className={`${th} text-right`}>Not started</th>
              </> : <>
                <th className={`${th} text-right`}>Work started</th>
                <th className={`${th} text-right`}>Not started</th>
              </>}
              <th className={`${th} text-right`}>Over 30 days</th>
              <th className={th}>Last sent</th>
              <th className={`${th} text-right`}></th>
            </tr>
          </thead>
          <tbody>
            {data.dealers.map((d) => (
              <tr key={d.dealer}>
                <td className={td}>
                  <div className="font-semibold">{d.dealer}</div>
                  <div className={`text-[12px] ${d.phone_ok ? muted : 'text-amber-700 dark:text-amber-300'}`}>
                    {d.phone_ok ? d.phone : 'No mobile in the Dealer list: not sent'}
                  </div>
                </td>
                {isPay ? <>
                  <td className={`${td} text-right tabular-nums`}>
                    <b>{d.panels}</b><div className={`text-[12px] ${muted}`}>{rs(d.panels_to_collect)}</div>
                  </td>
                  <td className={`${td} text-right tabular-nums`}>
                    <b>{d.not_started}</b><div className={`text-[12px] ${muted}`}>{rs(d.not_started_to_collect)}</div>
                  </td>
                </> : <>
                  <td className={`${td} text-right tabular-nums`}><b>{d.started}</b></td>
                  <td className={`${td} text-right tabular-nums`}>{d.not_started}<div className={`text-[12px] ${muted}`}>oldest {d.oldest} days</div></td>
                </>}
                <td className={`${td} text-right tabular-nums ${d.late ? 'text-red-700 dark:text-red-300 font-bold' : ''}`}>{d.late}</td>
                <td className={td}><StatusChip send={d.last} /></td>
                <td className={`${td} text-right whitespace-nowrap`}>
                  <div className="inline-flex gap-1.5">
                    <button className={plain} disabled={!!busy} onClick={() => preview(d.dealer)} title="Open the PDF the dealer gets">
                      {busy === `preview:${d.dealer}` ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />} PDF
                    </button>
                    <button className={plain} disabled={!!busy || !data.configured} onClick={() => test(d.dealer)} title="Send this dealer's message to the test number">
                      {busy === `test:${d.dealer}` ? <Loader2 size={14} className="animate-spin" /> : <FlaskConical size={14} />} Test
                    </button>
                    <button className={main} disabled={!!busy || !data.configured || !d.phone_ok || !d.wanted} onClick={() => sendOne(d)}
                      title={d.wanted ? '' : 'Nothing for this dealer to send: not sent'}>
                      {busy === `send:${d.dealer}` ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} Send
                    </button>
                  </div>
                </td>
              </tr>
            ))}
            {data.dealers.length === 0 && (
              <tr><td colSpan={6} className={`${td} text-center ${muted}`}>{R.none}</td></tr>
            )}
          </tbody>
        </table>
      </div>
      {data.no_dealer > 0 && (
        <p className={`text-[12.5px] mb-4 ${muted}`}>{plural(data.no_dealer, 'customer')} on these lists {data.no_dealer === 1 ? 'has' : 'have'} no dealer set and {data.no_dealer === 1 ? 'is' : 'are'} in no message.</p>
      )}

      <div className={`${card}`}>
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100 dark:border-white/5">
          <div>
            <div className="font-semibold text-[14px]">Last 7 days</div>
            {data.run && <div className={`text-[12px] ${muted}`}>Today's run {atText(data.run.last_at)}: sent {data.run.sent?.length || 0}{data.run.failed?.length ? `, failed ${data.run.failed.length}` : ''}</div>}
          </div>
          <button className={plain} disabled={!!busy || !data.configured} onClick={() => act('refresh', refreshDealerUpdateStatus, (r) => r.message || 'Updated')}>
            {busy === 'refresh' ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Delivery status
          </button>
        </div>
        <table className="w-full">
          <tbody>
            {data.sends.map((x) => (
              <tr key={x.id}>
                <td className={td}><b>{x.dealer}</b><div className={`text-[12px] ${muted}`}>to {x.to}{x.by ? ` · by ${x.by}` : ''}</div></td>
                <td className={`${td} text-[12.5px] ${muted}`}>
                  {isPay ? `Panels ${x.figures.panels} · Not started ${x.figures.not_started}` : `Work started ${x.figures.started ?? '-'} · Not started ${x.figures.not_started ?? '-'}`} · Over 30: {x.figures.late}
                  {x.error && <div className="text-red-700 dark:text-red-300">{x.error}</div>}
                </td>
                <td className={td}><StatusChip send={x} /></td>
              </tr>
            ))}
            {data.sends.length === 0 && <tr><td className={`${td} ${muted}`}>Nothing sent yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
