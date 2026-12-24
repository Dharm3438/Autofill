import { useEffect, useState } from 'react'
import { HardHat, Loader2, Plus } from 'lucide-react'
import toast from 'react-hot-toast'
import { getSiteWorkerPay, setGattu } from '../../api/workerPayments'
import { useWorkerPay } from '../../utils/useWorkerPay'
import { fmtDate, fmtINR } from '../../utils/format'
import { errorText, input, muted, secondary, strong } from './shared'

// One customer's card in Manage: who did which paid job here and what it
// costs. Money is entered per worker, not per site, so Add payment opens the
// Worker payments window. `version` changes when the checklist does.
export default function SiteWorkerPay({ customerId, version = '' }) {
  const openWorkerPay = useWorkerPay()
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let live = true
    getSiteWorkerPay(customerId)
      .then((res) => { if (live) { setData(res.data.data); setError('') } })
      .catch((e) => { if (live) setError(errorText(e, 'Could not load worker payments')) })
    return () => { live = false }
  }, [customerId, version])

  async function changeGattu(count) {
    setSaving(true)
    try {
      const res = await setGattu(customerId, { count, base: data.gattu_saved })
      setData(res.data.data)
      toast.success(`Gattu on this site: ${count}`)
    } catch (e) {
      toast.error(errorText(e, 'Could not save'))
    } finally {
      setSaving(false)
    }
  }

  // One worker on this site = straight to their form.
  const ids = [...new Set((data?.jobs || []).map((j) => j.worker_id).filter(Boolean))]

  return (
    <section className="rounded-xl border border-gray-200 dark:border-white/10 p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className={`flex items-center gap-2 text-sm font-bold ${strong}`}><HardHat className="w-4 h-4 text-gray-400" />Worker cost</h3>
        {data && <b className={`text-base tabular-nums ${strong}`}>{fmtINR(data.total)}</b>}
      </div>
      {error ? <p className={`mt-2 ${muted}`}>{error}</p> : !data ? <Loader2 className="w-4 h-4 mt-3 animate-spin text-gray-400" /> : (
        <>
          {!data.jobs.length && <p className={`mt-1.5 ${muted}`}>No paid work ticked here from {fmtDate(data.start)} yet.</p>}
          {data.jobs.map((j) => (
            <div key={j.job} className="flex items-start justify-between gap-3 py-2 border-b border-gray-100 dark:border-white/5">
              <div className="min-w-0">
                <p className={`text-[13px] ${strong}`}>
                  <b>{j.label}</b> ·{' '}
                  {j.worker_id
                    ? <button type="button" onClick={() => openWorkerPay({ workerId: j.worker_id })} className="font-semibold underline underline-offset-2">{j.worker}</button>
                    : <span className="text-amber-700 dark:text-amber-400">{j.worker ? `${j.worker} (not on the Workers list)` : 'Done by not set'}</span>}
                </p>
                <p className={muted}>{fmtDate(j.date)} · {j.how}</p>
              </div>
              <b className={`text-[13px] tabular-nums ${strong}`}>{j.amount == null ? '?' : fmtINR(j.amount)}</b>
            </div>
          ))}
          <div className="flex flex-wrap items-center justify-between gap-2 mt-3">
            <label className="flex items-center gap-2 text-[13px] text-gray-600 dark:text-gray-300">
              Gattu on this site
              <select value={data.gattu} disabled={saving} onChange={(e) => changeGattu(Number(e.target.value))} className={`${input} !w-16 !h-8 !px-2`}>
                {Array.from({ length: data.gattu_max }, (_, i) => i + 1).map((n) => <option key={n}>{n}</option>)}
              </select>
            </label>
            <button type="button" onClick={() => openWorkerPay({ workerId: ids.length === 1 ? ids[0] : '', pay: true })} className={secondary}>
              <Plus className="w-4 h-4" />Add payment
            </button>
          </div>
        </>
      )}
    </section>
  )
}
