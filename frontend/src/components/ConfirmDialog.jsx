import { useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ShieldCheck } from 'lucide-react'

// The app's one confirmation popup: a title, what is about to change, and
// Cancel / Confirm. `tone="danger"` (deletions, removals) is red, starts with
// Cancel focused so Enter never confirms it, and can ask the user to type a
// word first (`requireText`). Esc and clicking outside always cancel. Drawn on
// document.body, so it is always on top (even over the full-screen photo
// viewer opened from a drawer).
//
// Use it through `useConfirm()` (utils/useConfirm.jsx):
//   const [confirm, confirmDialog] = useConfirm()
//   if (!(await confirm({ title, body, confirmLabel, tone }))) return
//   ...render {confirmDialog} somewhere in the component.

export function ConfirmDialog({
  title, body, tone = 'default', confirmLabel = 'Confirm', cancelLabel = 'Cancel',
  requireText, onConfirm, onCancel,
}) {
  const danger = tone === 'danger'
  const [typed, setTyped] = useState('')
  const cancelRef = useRef(null)
  const confirmRef = useRef(null)
  const inputRef = useRef(null)
  const ready = !requireText || typed.trim().toUpperCase() === requireText.toUpperCase()

  useEffect(() => {
    (requireText ? inputRef : danger ? cancelRef : confirmRef).current?.focus()
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); onCancel() }
    }
    // Capture phase: the window underneath also closes on Esc; this popup goes first.
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [danger, requireText, onCancel])

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
      onClick={(e) => { e.stopPropagation(); onCancel() }}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        className="w-full max-w-md max-h-[90vh] flex flex-col bg-white dark:bg-[#16201b] rounded-2xl shadow-2xl ring-1 ring-black/10 dark:ring-white/10"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3 px-5 pt-5">
          <div className={`w-9 h-9 rounded-xl flex items-center justify-center flex-shrink-0 ${danger ? 'bg-red-50 text-red-600 dark:bg-red-500/15 dark:text-red-400' : 'bg-[#1a3a2a]/10 text-[#1a3a2a] dark:bg-emerald-500/15 dark:text-emerald-400'}`}>
            {danger ? <AlertTriangle className="w-4 h-4" /> : <ShieldCheck className="w-4 h-4" />}
          </div>
          <h2 id="confirm-title" className="pt-1.5 text-base font-bold text-gray-900 dark:text-gray-100">{title}</h2>
        </div>

        <div className="px-5 py-4 overflow-y-auto text-sm text-gray-700 dark:text-gray-300">
          {body}
          {requireText && (
            <label className="block mt-4">
              <span className="text-xs text-gray-500 dark:text-gray-400">Type <b className="text-gray-800 dark:text-gray-100">{requireText}</b> to confirm</span>
              <input
                ref={inputRef}
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && ready) onConfirm() }}
                className="mt-1 w-full px-3 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#0e1512] text-sm focus:outline-none focus:ring-2 focus:ring-red-500/30"
              />
            </label>
          )}
        </div>

        <div className="flex justify-end gap-2 px-5 py-4 border-t border-gray-100 dark:border-white/10">
          <button
            ref={cancelRef}
            onClick={onCancel}
            className="px-4 py-2 text-sm font-medium rounded-xl border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/10"
          >
            {cancelLabel}
          </button>
          <button
            ref={confirmRef}
            onClick={onConfirm}
            disabled={!ready}
            className={`px-4 py-2 text-sm font-semibold rounded-xl text-white disabled:opacity-40 disabled:cursor-not-allowed ${danger ? 'bg-red-600 hover:bg-red-700' : 'bg-[#1a3a2a] hover:bg-[#2d5a3d]'}`}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  )
}

// A small "old → new" line for confirmation bodies.
export function Change({ label, from, to }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-1.5 text-sm">
      <span className="text-gray-500 dark:text-gray-400">{label}:</span>
      <span className="line-through text-gray-400 dark:text-gray-500">{from || '—'}</span>
      <span className="text-gray-400">→</span>
      <span className="font-semibold text-gray-900 dark:text-gray-100">{to || '—'}</span>
    </div>
  )
}
