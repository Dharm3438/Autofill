import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { saveWorkerRates } from '../../api/workerPayments'
import AmountInput from '../AmountInput'
import { Change } from '../ConfirmDialog'
import { useConfirm } from '../../utils/useConfirm'
import { localToday } from '../../utils/workDay'
import { fmtDate, fmtINR } from '../../utils/format'
import { errorText, input, label, muted, primary, secondary, strong } from './shared'

const RATES = [
  ['structure_per_kw', 'Structure', 'per kW'], ['colour_per_3kw', 'Colour', 'per 3 kW'],
  ['gattu_each', 'Gattu', 'each, 4 a site unless changed'], ['wiring_site', 'Wiring', 'per site'],
  ['panel_base', 'Panels', 'up to 6 panels'], ['panel_extra', 'Extra panel', 'each panel above 6'],
]

// What one site pays, for "Try a site" only. The accounts use the server's
// job_pay (backend app/models/worker_pay.py): change both together.
function sitePay(r, { kw, panels, gattu }) {
  return [
    ['Structure', kw * r.structure_per_kw], ['Colour', (kw * r.colour_per_3kw) / 3], ['Gattu', gattu * r.gattu_each],
    ['Wiring', r.wiring_site], ['Panels', panels ? r.panel_base + Math.max(0, panels - 6) * r.panel_extra : 0],
  ].map(([name, v]) => [name, Math.round(v)])
}

// Admin: the rates (same for every worker), from which day they apply, and
// from which day work is counted at all.
export default function RatesForm({ data, onSaved, onCancel, onDirtyChange }) {
  const current = data.versions[data.versions.length - 1]
  const [rates, setRates] = useState(() => Object.fromEntries(RATES.map(([k]) => [k, String(current.rates[k])])))
  const [start, setStart] = useState(data.start)
  const [from, setFrom] = useState(() => (localToday() > data.start ? localToday() : data.start))
  const [site, setSite] = useState({ kw: '3', panels: '6', gattu: '4' })
  const [saving, setSaving] = useState(false)
  const [confirm, dialog] = useConfirm()

  const changed = RATES.filter(([k]) => Number(rates[k]) !== current.rates[k])
  const dirty = changed.length > 0 || start !== data.start
  useEffect(() => { onDirtyChange?.(dirty) }, [dirty, onDirtyChange])
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  async function save() {
    if (RATES.some(([k]) => rates[k] === '') || !start || !from) { toast.error('Fill every rate and date'); return }
    const ok = await confirm({
      title: 'Change the rates?', confirmLabel: 'Save rates',
      body: (
        <div className="space-y-1">
          {changed.map(([k, name]) => <Change key={k} label={name} from={fmtINR(current.rates[k])} to={fmtINR(rates[k])} />)}
          {start !== data.start && <Change label="Count work from" from={fmtDate(data.start)} to={fmtDate(start)} />}
          {changed.length > 0 && <p className="pt-2">For work done from <b>{fmtDate(from)}</b>. Work before that keeps its rate.</p>}
          {start !== data.start && <p className="pt-2">Every worker’s balance is worked out again from the new date.</p>}
        </div>
      ),
    })
    if (!ok) return
    setSaving(true)
    try {
      await saveWorkerRates({
        start, rates_from: changed.length ? from : current.from, base: data.updated_at,
        rates: Object.fromEntries(RATES.map(([k]) => [k, Number(rates[k])])),
      })
      toast.success('Rates saved')
      onSaved()
    } catch (e) {
      toast.error(errorText(e, 'Could not save the rates'))
    } finally {
      setSaving(false)
    }
  }

  const trial = sitePay(Object.fromEntries(RATES.map(([k]) => [k, Number(rates[k]) || 0])),
    { kw: Number(site.kw) || 0, panels: Number(site.panels) || 0, gattu: Number(site.gattu) || 0 })

  return (
    <div className="grid md:grid-cols-[1.3fr_1fr] md:divide-x divide-gray-200 dark:divide-white/10">
      <div className="p-4 sm:p-5 space-y-3">
        {RATES.map(([k, name, unit]) => (
          <label key={k} className="grid grid-cols-[1fr_7.5rem] items-center gap-3">
            <span className="min-w-0"><b className={`text-sm ${strong}`}>{name}</b> <span className={muted}>{unit}</span></span>
            <AmountInput value={rates[k]} onChange={(v) => setRates((r) => ({ ...r, [k]: v }))} className={`${input} text-right font-semibold tabular-nums`} />
          </label>
        ))}
        <div className="grid grid-cols-2 gap-3 pt-2 border-t border-gray-100 dark:border-white/5">
          <label className="block min-w-0"><span className={label}>New rates apply from</span>
            <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} className={input} /></label>
          <label className="block min-w-0"><span className={label}>Count work from</span>
            <input type="date" value={start} onChange={(e) => setStart(e.target.value)} className={input} /></label>
        </div>
        <p className={muted}>Work and payments before “Count work from” are left out. Put what was owed on that day in each worker’s opening balance.</p>
        <div className="flex gap-2">
          <button type="button" onClick={save} disabled={!dirty || saving} className={primary}>
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}Save rates
          </button>
          <button type="button" onClick={onCancel} disabled={saving} className={secondary}>Cancel</button>
        </div>
      </div>
      <div className="p-4 sm:p-5">
        <h3 className={`text-sm font-bold ${strong}`}>Try a site</h3>
        <div className="grid grid-cols-3 gap-2 my-3">
          {[['kw', 'kW', '0.1'], ['panels', 'Panels', '1'], ['gattu', 'Gattu', '1']].map(([k, name, step]) => (
            <label key={k} className="min-w-0"><span className={label}>{name}</span>
              <input type="number" min="0" step={step} value={site[k]} onChange={(e) => setSite((s) => ({ ...s, [k]: e.target.value }))} className={input} /></label>
          ))}
        </div>
        {[...trial, ['Whole site', trial.reduce((n, [, v]) => n + v, 0)]].map(([name, v], i) => (
          <p key={name} className={`flex justify-between py-1.5 text-sm ${i === trial.length ? `font-bold border-t border-gray-200 dark:border-white/10 ${strong}` : 'text-gray-700 dark:text-gray-300'}`}>
            <span>{name}</span><span className="tabular-nums">{fmtINR(v)}</span>
          </p>
        ))}
      </div>
      {dialog}
    </div>
  )
}
