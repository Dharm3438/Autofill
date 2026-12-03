import { useState, useRef, useCallback } from 'react'
import { ConfirmDialog } from '../components/ConfirmDialog'

// [confirm, dialog]: `confirm(options)` opens the popup and resolves true
// (confirmed) or false (cancelled). Render `dialog` in the component.
export function useConfirm() {
  const [opts, setOpts] = useState(null)
  const resolveRef = useRef(null)

  const confirm = useCallback((options) => new Promise((resolve) => {
    resolveRef.current?.(false)  // a popup still open counts as cancelled
    resolveRef.current = resolve
    setOpts(options)
  }), [])

  const finish = useCallback((answer) => {
    resolveRef.current?.(answer)
    resolveRef.current = null
    setOpts(null)
  }, [])

  const onConfirm = useCallback(() => finish(true), [finish])
  const onCancel = useCallback(() => finish(false), [finish])

  const dialog = opts ? <ConfirmDialog {...opts} onConfirm={onConfirm} onCancel={onCancel} /> : null
  return [confirm, dialog]
}
