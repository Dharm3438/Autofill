import { useCallback, useEffect, useState } from 'react'
import { ArrowLeft, Loader2, Plus, SlidersHorizontal } from 'lucide-react'
import { getWorkerAccount, getWorkerAccounts } from '../../api/workerPayments'
import { useAuth } from '../../context/AuthContext'
import { PERM } from '../../utils/access'
import { useConfirm } from '../../utils/useConfirm'
import { fmtDate, fmtINR } from '../../utils/format'
import PaymentForm from './PaymentForm'
import RatesForm from './RatesForm'
import WorkerAccount from './WorkerAccount'
import { Balance, Totals } from './Money'
import { errorText, muted, primary, secondary, strong } from './shared'

// Worker payments, whole: every worker, one worker's account, the payment form
// and (admin) the rates. It carries its own data and needs no page around it:
// the window over any page (WorkerPayProvider) and the Site work tab both just
// render it. `initial` = { workerId, pay }: where it opens.
export default function WorkerPayPanel({ initial = {}, onDirtyChange, headerExtra = null }) {
  const { can } = useAuth()
  const canManage = can(PERM.WORKER_PAYMENTS_MANAGE)
  // view: list | worker | pay | rates; `payment` = the entry being corrected
  const [at, setAt] = useState({ view: initial.pay ? 'pay' : initial.workerId ? 'worker' : 'list', workerId: initial.workerId || '' })
  const [data, setData] = useState(null)
  const [account, setAccount] = useState(null)
  const [error, setError] = useState('')
  const [reloadKey, setReloadKey] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [confirm, dialog] = useConfirm()
  const reload = useCallback(() => setReloadKey((k) => k + 1), [])

  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])

  useEffect(() => {
    let live = true
    getWorkerAccounts()
      .then((res) => { if (live) { setData(res.data.data); setError('') } })
      .catch((e) => { if (live) setError(errorText(e, 'Could not load worker payments')) })
    return () => { live = false }
  }, [reloadKey])

  const openId = at.view === 'worker' ? at.workerId : ''
  useEffect(() => {
    if (!openId) return undefined
    let live = true
    getWorkerAccount(openId)
      .then((res) => { if (live) setAccount(res.data.data) })
      .catch((e) => { if (live) setError(errorText(e, 'Could not load this worker')) })
    return () => { live = false }
  }, [openId, reloadKey])

  // Leaving a half-filled form asks first.
  async function go(next) {
    if (dirty && !(await confirm({
      title: 'Discard what you typed?', tone: 'danger', confirmLabel: 'Discard', cancelLabel: 'Keep editing',
      body: <p>This isn’t saved yet.</p>,
    }))) return
    setDirty(false)
    setAt(next)
  }
  const back = () => go(at.view === 'pay' && at.workerId ? { view: 'worker', workerId: at.workerId } : { view: 'list', workerId: '' })

  const shown = account?.id === openId ? account : null
  const worker = data?.workers.find((w) => w.id === at.workerId)
  const title = { list: 'Worker payments', worker: worker?.name || shown?.name || 'Worker', pay: at.payment ? 'Edit payment' : 'Add payment', rates: 'Worker rates' }[at.view]
  const sub = {
    list: data && `Work done from ${fmtDate(data.start)}, less the money given`,
    worker: data && `Counted from ${fmtDate(data.start)}`,
    pay: 'Money given to a worker',
    rates: 'Same for every worker',
  }[at.view]

  return (
    <div className="min-h-0 flex flex-col">
      <div className="flex flex-wrap items-center gap-2 px-4 sm:px-5 py-3.5 border-b border-gray-200 dark:border-white/10">
        {at.view !== 'list' && (
          <button type="button" onClick={back} aria-label="Back" className="p-1.5 -ml-1.5 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-white/10"><ArrowLeft className="w-5 h-5" /></button>
        )}
        <div className="flex-1 min-w-[9rem]">
          <h2 className={`text-[17px] font-bold leading-tight ${strong}`}>{title}</h2>
          {sub && <p className={muted}>{sub}</p>}
        </div>
        {at.view === 'list' && canManage && data && (
          <button type="button" onClick={() => go({ view: 'rates', workerId: '' })} className={secondary}><SlidersHorizontal className="w-4 h-4" />Rates</button>
        )}
        {(at.view === 'list' || at.view === 'worker') && data && (
          <button type="button" onClick={() => go({ view: 'pay', workerId: at.workerId })} className={primary}><Plus className="w-4 h-4" />Add payment</button>
        )}
        {headerExtra}
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto">
        {error ? (
          <div className="py-14 text-center text-sm text-gray-600 dark:text-gray-300">
            <p>{error}</p>
            <button type="button" onClick={() => { setError(''); reload() }} className={`${secondary} mt-3`}>Try again</button>
          </div>
        ) : !data || (at.view === 'worker' && !shown) ? (
          <div className="flex justify-center py-16 text-gray-400"><Loader2 className="w-6 h-6 animate-spin" /></div>
        ) : at.view === 'list' ? (
          <WorkerList data={data} onOpen={(id) => go({ view: 'worker', workerId: id })} onPay={(id) => go({ view: 'pay', workerId: id })} />
        ) : at.view === 'worker' ? (
          <WorkerAccount account={shown} canManage={canManage} onChanged={reload}
            onEdit={(payment) => go({ view: 'pay', workerId: at.workerId, payment })} />
        ) : at.view === 'pay' ? (
          <PaymentForm key={at.payment?.id || 'new'} workers={data.workers} workerId={at.workerId} payment={at.payment}
            onDirtyChange={setDirty} onCancel={back}
            onSaved={(p) => { setDirty(false); setAccount(null); setAt({ view: 'worker', workerId: p.worker_id }); reload() }} />
        ) : (
          <RatesForm data={data} onDirtyChange={setDirty} onCancel={back}
            onSaved={() => { setDirty(false); setAt({ view: 'list', workerId: '' }); reload() }} />
        )}
      </div>
      {dialog}
    </div>
  )
}

function WorkerList({ data, onOpen, onPay }) {
  const [allProblems, setAllProblems] = useState(false)
  const problems = allProblems ? data.problems : data.problems.slice(0, 5)
  return (
    <>
      {data.totals && <Totals data={data.totals} />}
      {data.problems.length > 0 && (
        <div className="px-4 sm:px-5 py-3 bg-amber-50 dark:bg-amber-500/10 border-b border-amber-200 dark:border-amber-500/20 text-[13px] text-amber-900 dark:text-amber-200">
          <p className="font-semibold">{data.problems.length} job{data.problems.length === 1 ? ' is' : 's are'} not counted for anyone. Fix in Manage or the customer’s details:</p>
          <ul className="mt-1 space-y-0.5">
            {problems.map((p) => <li key={`${p.customer_id}-${p.job}`}><b>{p.customer || 'Unnamed'}</b> · {p.label} · {fmtDate(p.date)}: {p.reason}</li>)}
          </ul>
          {data.problems.length > 5 && (
            <button type="button" onClick={() => setAllProblems((v) => !v)} className="mt-1 font-semibold underline">{allProblems ? 'Show fewer' : `Show all ${data.problems.length}`}</button>
          )}
        </div>
      )}
      {!data.workers.length && <p className={`py-14 text-center ${muted}`}>No workers yet. An admin adds them in Dropdown Lists → Workers.</p>}
      <ul className="divide-y divide-gray-100 dark:divide-white/5">
        {data.workers.map((w) => (
          <li key={w.id} className="grid grid-cols-[1fr_1fr_1.2fr] sm:grid-cols-[1.6fr_1fr_1fr_1.2fr_auto] items-center gap-x-3 gap-y-1.5 px-4 sm:px-5 py-3">
            <div className="col-span-2 sm:col-span-1 min-w-0">
              <button type="button" onClick={() => onOpen(w.id)} className={`text-sm font-semibold text-left hover:underline underline-offset-2 ${strong}`}>{w.name}</button>
              <p className={muted}>
                {w.jobs_count} job{w.jobs_count === 1 ? '' : 's'} done{!w.active && ' · hidden'}
                {w.opening !== 0 && ` · opening ${w.opening < 0 ? 'advance ' : ''}${fmtINR(Math.abs(w.opening))}`}
              </p>
            </div>
            {[['Earned', fmtINR(w.earned)], ['Given', fmtINR(w.given)], ['Balance', <Balance key="b" value={w.balance} />]].map(([name, v]) => (
              <div key={name} className="row-start-2 sm:row-start-auto sm:text-right text-sm tabular-nums text-gray-800 dark:text-gray-200">
                <p className={muted}>{name}</p>{v}
              </div>
            ))}
            <button type="button" onClick={() => onPay(w.id)} disabled={!w.active} title={w.active ? undefined : 'Hidden on the Workers list'}
              className={`${secondary} col-start-3 row-start-1 justify-self-end sm:col-start-auto sm:row-start-auto`}>Pay</button>
          </li>
        ))}
      </ul>
    </>
  )
}
