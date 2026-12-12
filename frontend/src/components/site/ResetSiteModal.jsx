import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, Loader2, Trash2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { resetSitePlan, resetSiteWork } from '../../api/site'
import { RESET_SCOPES } from '../../utils/siteReset'

// Reset site work (Site work page, admin): undo what the site link did, so a
// wrong send can start again from blank. Shows exactly what goes (records,
// photos, serials, the steps the site ticked — admin can keep any), warns
// about later steps already done, and asks for DELETE. Backend:
// routers/site.py `reset_site_work` (it never touches what the office entered).

const PART_NAMES = {
  structure: 'Structure', grouting: 'Cement grouting', painting: 'Colour', panels: 'Panels', wiring: 'Wiring', inverter: 'Inverter',
}
// One tick box per step, but the wiring group's members (ticked together) as one.
function stepRows(plan, parts) {
  return parts.filter((k) => plan.parts[k]).flatMap((k) => {
    const steps = plan.parts[k].steps
    if (k === 'wiring' && steps.length > 1) {
      return [{ id: 'wiring', keys: steps.map((s) => s.key), label: `Wiring & Electrical (${steps.length} steps)`,
        date: steps[0].date, by: steps[0].by, sure: steps.every((s) => s.sure), checked: steps.some((s) => s.checked) }]
    }
    return steps.map((s) => ({ ...s, id: s.key, keys: [s.key] }))
  })
}
const day = (iso) => (iso ? iso.slice(0, 10).split('-').reverse().join('-') : '')

export default function ResetSiteModal({ customerId, customerName, scope, onClose, onDone }) {
  const { label, parts, cancelLinks } = RESET_SCOPES[scope]
  const [plan, setPlan] = useState(null)
  const [untick, setUntick] = useState({})   // step key -> true/false
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    resetSitePlan(customerId)
      .then(({ data }) => {
        const p = data.data
        setPlan(p)
        setUntick(Object.fromEntries(stepRows(p, parts).map((r) => [r.id, r.checked])))
      })
      .catch((e) => { toast.error(e.response?.data?.detail || 'Could not load'); onClose() })
  }, [customerId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape' && !busy) { e.stopPropagation(); e.preventDefault(); onClose() }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [busy, onClose])

  const sent = useMemo(() => (plan ? parts.filter((k) => plan.parts[k]) : []), [plan, parts])
  const steps = plan ? stepRows(plan, parts) : []
  const nothing = plan && !sent.length && !(cancelLinks && plan.links.length)
  const ready = typed.trim().toUpperCase() === 'DELETE' && !busy && plan && !nothing

  async function go() {
    setBusy(true)
    try {
      const { data } = await resetSiteWork(customerId, {
        parts,
        untick: steps.filter((r) => untick[r.id]).flatMap((r) => r.keys),
        base: Object.fromEntries(parts.map((k) => [k, plan.parts[k]?.sent_at || null])),
        cancel_links: cancelLinks,
      })
      if (data.data.problems?.length) toast.error(data.message, { duration: 8000 })
      else toast.success(data.message || 'Site work reset')
      onDone(data.data)
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Could not reset')
      setBusy(false)
    }
  }

  const row = (text) => <li className="flex gap-2"><span className="text-red-600">•</span><span>{text}</span></li>

  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4" onClick={() => !busy && onClose()}>
      <div role="alertdialog" aria-modal="true" onClick={(e) => e.stopPropagation()}
        className="bg-white dark:bg-[#121a16] rounded-xl shadow-2xl w-full max-w-md max-h-[90vh] flex flex-col">
        <div className="px-5 pt-5 pb-3 flex gap-3">
          <div className="w-9 h-9 rounded-full bg-red-100 dark:bg-red-500/15 flex items-center justify-center shrink-0"><Trash2 className="w-5 h-5 text-red-600" /></div>
          <div>
            <div className="font-semibold text-gray-900 dark:text-gray-100">{label}?</div>
            <div className="text-sm text-gray-500">{customerName}. This can&apos;t be undone.</div>
          </div>
        </div>

        <div className="px-5 overflow-y-auto text-sm text-gray-700 dark:text-gray-300 space-y-3">
          {!plan ? (
            <div className="flex items-center gap-2 text-gray-500 py-4"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div>
          ) : nothing ? (
            <div className="text-gray-500 py-2">Nothing was sent from site for this.</div>
          ) : (
            <>
              <div>
                <div className="font-medium mb-1">What will be deleted</div>
                <ul className="space-y-0.5">
                  {sent.map((k) => {
                    const p = plan.parts[k]
                    const bits = [`sent by ${p.worker || '—'}`, `${p.photos} photo${p.photos === 1 ? '' : 's'}`]
                    if (k === 'panels') bits.push(`${p.serials} panel serial${p.serials === 1 ? '' : 's'}`)
                    if (k === 'inverter' && p.serial) bits.push(`serial ${p.serial}`)
                    return <li key={k} className="flex gap-2"><span className="text-red-600">•</span><span><b>{PART_NAMES[k]}</b>: {bits.join(', ')}</span></li>
                  })}
                  {sent.includes('inverter') && plan.parts.inverter.clears_serial && row(<>Inverter serial <span className="font-mono">{plan.parts.inverter.clears_serial}</span> cleared from the customer</>)}
                  {sent.includes('panels') && plan.parts.panels.photo_doc && row('The installation photo document (it is the site photo)')}
                  {cancelLinks && plan.links.length > 0 && row(`${plan.links.length} open link${plan.links.length === 1 ? '' : 's'} cancelled (${plan.links.join(', ')}); send a new one after`)}
                </ul>
                {!cancelLinks && <div className="text-xs text-gray-500 mt-1">Links stay open, so the worker can send this part again.</div>}
              </div>

              {steps.length > 0 && (
                <div>
                  <div className="font-medium mb-1">Untick these steps</div>
                  <div className="space-y-1">
                    {steps.map((s) => (
                      <label key={s.id} className="flex items-start gap-2 cursor-pointer">
                        <input type="checkbox" className="mt-0.5" checked={!!untick[s.id]} onChange={(e) => setUntick((u) => ({ ...u, [s.id]: e.target.checked }))} />
                        <span>
                          {s.label} <span className="text-gray-500">· done {day(s.date)}{s.by ? ` by ${s.by}` : ''}</span>
                          {!s.sure && <span className="block text-xs text-amber-700 dark:text-amber-400">Sent before this was recorded: check whether the site or the office ticked it.</span>}
                        </span>
                      </label>
                    ))}
                  </div>
                </div>
              )}
              {!steps.length && sent.length > 0 && <div className="text-gray-500">No steps to untick: the site ticked none, or the office ticked them itself.</div>}

              {plan.later_done.length > 0 && (
                <div className="rounded-lg bg-amber-50 text-amber-900 dark:bg-amber-500/10 dark:text-amber-300 px-3 py-2 flex gap-2">
                  <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>Already done further on: {plan.later_done.map((s) => s.label).join(', ')}. Those stay ticked; check them.</span>
                </div>
              )}
              <div className="text-xs text-gray-500">Kept: payments, documents, the DCR and anything the office entered. The Activity log keeps a record of what was deleted.</div>

              <label className="block">
                <span className="text-gray-600 dark:text-gray-400">Type <b>DELETE</b> to confirm</span>
                <input value={typed} onChange={(e) => setTyped(e.target.value)} autoFocus
                  onKeyDown={(e) => { if (e.key === 'Enter' && ready) go() }}
                  className="mt-1 w-full px-3 py-2 rounded-lg border dark:bg-transparent dark:border-white/20" />
              </label>
            </>
          )}
        </div>

        <div className="px-5 py-4 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={busy} className="px-4 py-2 rounded-lg border text-sm">Cancel</button>
          <button type="button" onClick={go} disabled={!ready}
            className="px-4 py-2 rounded-lg bg-red-600 text-white text-sm disabled:opacity-40 flex items-center gap-1.5">
            {busy && <Loader2 className="w-4 h-4 animate-spin" />} Delete
          </button>
        </div>
      </div>
    </div>
  )
}
