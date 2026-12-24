import { useCallback, useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { WorkerPayContext } from '../../utils/useWorkerPay'
import { useConfirm } from '../../utils/useConfirm'
import WorkerPayPanel from './WorkerPayPanel'

// Around the app layout: lets anything inside it open the Worker payments
// window (utils/useWorkerPay.js) over the page, or over Manage.
export default function WorkerPayProvider({ children }) {
  const [initial, setInitial] = useState(null)
  const open = useCallback((where) => setInitial(where || {}), [])
  return (
    <WorkerPayContext.Provider value={open}>
      {children}
      {initial && <WorkerPayWindow initial={initial} onClose={() => setInitial(null)} />}
    </WorkerPayContext.Provider>
  )
}

function WorkerPayWindow({ initial, onClose }) {
  const [dirty, setDirty] = useState(false)
  const [confirm, dialog] = useConfirm()

  const close = useCallback(async () => {
    if (dirty && !(await confirm({
      title: 'Close without saving?', tone: 'danger', confirmLabel: 'Close', cancelLabel: 'Keep editing',
      body: <p>What you typed isn’t saved yet.</p>,
    }))) return
    onClose()
  }, [dirty, confirm, onClose])

  useEffect(() => {
    // Not captured: a popup on top (ConfirmDialog) takes Esc first.
    const onKey = (e) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close])

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 sm:p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) close() }}>
      <div role="dialog" aria-modal="true" aria-label="Worker payments"
        className="w-full max-w-4xl h-full sm:h-[min(88vh,760px)] grid overflow-hidden bg-white dark:bg-[#16201b] sm:rounded-2xl shadow-2xl">
        <WorkerPayPanel initial={initial} onDirtyChange={setDirty} headerExtra={(
          <button type="button" onClick={close} aria-label="Close" className="p-2 -mr-2 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10"><X className="w-5 h-5" /></button>
        )} />
      </div>
      {dialog}
    </div>
  )
}
