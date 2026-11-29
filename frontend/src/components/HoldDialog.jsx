import { useState, useEffect } from 'react'
import { PauseCircle, PlayCircle, Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { updateInstallationHold } from '../api/installations'
import { fmtDate } from '../utils/format'

// Admin only: put a customer on hold (with an optional reason) or take them off
// it. On hold = left out of the New / Old lists and of inventory demand; nothing
// else about the customer changes.
export default function HoldDialog({ customer: c, onClose, onChanged }) {
  const putting = !c.on_hold
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !saving) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, saving])

  async function save() {
    setSaving(true)
    try {
      await updateInstallationHold(c.id, { on_hold: putting, reason: putting ? reason : null })
      toast.success(putting ? `${c.CONSUMER_NAME || 'Customer'} is on hold` : `${c.CONSUMER_NAME || 'Customer'} is off hold`)
      onChanged()
      onClose()
    } catch (err) {
      toast.error(err?.response?.data?.detail || 'Could not save — try again')
      setSaving(false)
    }
  }

  const since = c.hold?.since ? fmtDate(c.hold.since.slice(0, 10)) : ''

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" onMouseDown={() => !saving && onClose()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="hold-title"
        onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-md bg-white dark:bg-[#16201b] rounded-2xl border border-gray-200 dark:border-white/10 shadow-xl p-6"
      >
        <h2 id="hold-title" className="text-base font-semibold text-gray-900 dark:text-gray-100">
          {putting ? 'Put on hold' : 'Take off hold'}: {c.CONSUMER_NAME || 'Unnamed'}
        </h2>
        {putting ? (
          <>
            <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
              They leave the New / Old lists and stop counting toward inventory. Find them under
              “On hold” or by searching. Steps, payments and documents stay as they are.
            </p>
            <label className="block mt-4 text-xs font-medium text-gray-600 dark:text-gray-300" htmlFor="hold-reason">
              Reason (optional)
            </label>
            <input
              id="hold-reason"
              autoFocus
              maxLength={200}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !saving) save() }}
              placeholder="Not answering calls, waiting for loan…"
              className="mt-1 w-full px-3 py-2.5 bg-white dark:bg-[#0e1512] border border-gray-200 dark:border-white/10 rounded-xl text-sm text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25"
            />
          </>
        ) : (
          <div className="mt-2 text-sm text-gray-500 dark:text-gray-400 space-y-1">
            {(since || c.hold?.by_name) && (
              <p>On hold{since && ` since ${since}`}{c.hold?.by_name && ` (by ${c.hold.by_name})`}.</p>
            )}
            {c.hold?.reason && <p>Reason: <span className="text-gray-700 dark:text-gray-200">{c.hold.reason}</span></p>}
            <p>They go back to the New or Old list, depending on their steps.</p>
          </div>
        )}
        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="px-4 py-2 text-sm font-medium rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={save}
            disabled={saving}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-60"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : putting ? <PauseCircle className="w-4 h-4" /> : <PlayCircle className="w-4 h-4" />}
            {putting ? 'Put on hold' : 'Take off hold'}
          </button>
        </div>
      </div>
    </div>
  )
}
