import { useState } from 'react'
import { PauseCircle, PlayCircle, Loader2, Lock } from 'lucide-react'
import toast from 'react-hot-toast'
import { updateInstallationHold } from '../api/installations'
import { fmtDate } from '../utils/format'

// Last section of Manage, admin only. On hold = left out of the New / Old lists
// and of inventory demand; nothing else about the customer changes.
// Only a customer whose work hasn't started (no step done) can be put on hold,
// so a job in progress can't be parked by mistake (the server checks it too).
// Putting on hold takes two clicks: the button opens the reason + Confirm.
export default function HoldSection({ customerId, hold, onHold, doneCount, onSaved }) {
  const [confirming, setConfirming] = useState(false)
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const started = doneCount > 0

  async function save(putOnHold) {
    setSaving(true)
    try {
      const res = await updateInstallationHold(customerId, { on_hold: putOnHold, reason: putOnHold ? reason : null })
      toast.success(putOnHold ? 'Customer put on hold' : 'Customer taken off hold')
      setConfirming(false)
      setReason('')
      onSaved(res.data.data)
    } catch (err) {
      toast.error(err?.response?.data?.detail || 'Could not save — try again')
    } finally {
      setSaving(false)
    }
  }

  const since = hold?.since ? fmtDate(hold.since.slice(0, 10)) : ''

  return (
    <div className="px-6 pb-6">
      <div className={`rounded-xl border p-4 ${onHold
        ? 'border-sky-200 bg-sky-50/70 dark:border-sky-500/20 dark:bg-sky-500/10'
        : 'border-gray-200 bg-gray-50/60 dark:border-white/10 dark:bg-white/5'}`}
      >
        <div className="flex items-center gap-2 mb-1">
          <PauseCircle className="w-4 h-4 text-sky-600 dark:text-sky-400" />
          <p className="text-sm font-semibold text-gray-800 dark:text-gray-100">On Hold</p>
          <span className="text-[10px] font-semibold uppercase tracking-wide px-1.5 py-px rounded bg-gray-200 text-gray-600 dark:bg-white/10 dark:text-gray-300">Admin</span>
        </div>

        {onHold ? (
          <>
            <div className="text-xs text-gray-600 dark:text-gray-300 space-y-0.5 mb-3">
              <p>
                This customer is <span className="font-semibold text-sky-700 dark:text-sky-300">on hold</span>
                {since && ` since ${since}`}{hold?.by_name && ` (by ${hold.by_name})`}.
              </p>
              {hold?.reason && <p>Reason: <span className="font-medium">{hold.reason}</span></p>}
              <p className="text-gray-500 dark:text-gray-400">Taking them off hold puts them back in the New or Old list.</p>
            </div>
            <div className="flex justify-end">
              <button
                onClick={() => save(false)}
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 transition-colors"
              >
                {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PlayCircle className="w-3.5 h-3.5" />}
                Take off hold
              </button>
            </div>
          </>
        ) : started ? (
          <p className="flex items-start gap-1.5 text-xs text-gray-500 dark:text-gray-400">
            <Lock className="w-3.5 h-3.5 mt-px flex-shrink-0" />
            Work has started ({doneCount} {doneCount === 1 ? 'step' : 'steps'} done), so this customer can't be put on hold.
          </p>
        ) : (
          <>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
              For a customer who isn't replying or following up. They leave the New / Old lists
              and stop counting toward inventory; find them under “On hold” or by searching.
              Only possible before any work has started.
            </p>
            {confirming ? (
              <div className="space-y-2">
                <input
                  autoFocus
                  maxLength={200}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !saving) save(true) }}
                  placeholder="Reason (optional) — not answering calls, waiting for loan…"
                  className="w-full px-2.5 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-sm text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/30"
                />
                <div className="flex justify-end gap-2">
                  <button
                    onClick={() => { setConfirming(false); setReason('') }}
                    disabled={saving}
                    className="px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-white dark:hover:bg-white/10"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => save(true)}
                    disabled={saving}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-sky-700 text-white hover:bg-sky-800 disabled:opacity-50 transition-colors"
                  >
                    {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PauseCircle className="w-3.5 h-3.5" />}
                    Confirm: put on hold
                  </button>
                </div>
              </div>
            ) : (
              <div className="flex justify-end">
                <button
                  onClick={() => setConfirming(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg border border-sky-300 text-sky-700 hover:bg-sky-50 dark:border-sky-500/40 dark:text-sky-300 dark:hover:bg-sky-500/10 transition-colors"
                >
                  <PauseCircle className="w-3.5 h-3.5" />
                  Put on hold…
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
