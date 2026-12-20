import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight, ExternalLink, RotateCw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { useBackClose } from '../../utils/backClose'

// A photo from site, big, on the same page (Site work review): zoom (wheel,
// pinch, buttons, double-click), drag to move, rotate, ← / → through the
// photos. `field(item, {next})` puts a box under the photo — the panel or
// inverter serial read from that label — so the office types it while looking
// at it. `footer` is shown under that (e.g. Save serials). Rotation is the
// photo's own (`item.rotate`, saved by the page through `onRotate(item, deg)`),
// so a photo opens the way the office last turned it. `simple` (the worker's
// site page): look and zoom only — no rotate, no Open original.

const MAX_ZOOM = 8
const START = { s: 1, x: 0, y: 0 }
const photoId = (item) => `${item.part || ''}/${item.key}`

export default function PhotoViewer({ items, index = 0, onClose, field, footer, onRotate, simple = false }) {
  useBackClose(true, onClose)   // the phone's Back closes the photo, not the page
  const [i, setI] = useState(Math.min(Math.max(index, 0), items.length - 1))
  const [view, setView] = useState(START)
  const [turned, setTurned] = useState({})   // photoId -> degrees, turned while open
  const pointers = useRef(new Map())
  const pinch = useRef(null)
  const item = items[i]
  const r = item ? (turned[photoId(item)] ?? item.rotate ?? 0) : 0

  function rotate() {
    const deg = (r + 90) % 360
    setTurned((t) => ({ ...t, [photoId(item)]: deg }))
    onRotate?.(item, deg)
  }

  // A new photo starts unzoomed.
  const go = useCallback((step) => {
    setI((n) => Math.min(Math.max(n + step, 0), items.length - 1))
    setView(START)
  }, [items.length])

  useEffect(() => {
    const onKey = (e) => {
      if (document.querySelector('[role="alertdialog"]')) return   // a confirm popup on top handles it
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); return }
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || '')
      if (typing) return
      if (e.key === 'ArrowRight') go(1)
      if (e.key === 'ArrowLeft') go(-1)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [go, onClose])

  const zoom = (f) => setView((v) => {
    const s = Math.min(MAX_ZOOM, Math.max(1, v.s * f))
    return s === 1 ? { ...v, s, x: 0, y: 0 } : { ...v, s }
  })

  function down(e) {
    e.currentTarget.setPointerCapture(e.pointerId)
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()]
      pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), s: view.s }
    }
  }

  function move(e) {
    const prev = pointers.current.get(e.pointerId)
    if (!prev) return
    const now = { x: e.clientX, y: e.clientY }
    pointers.current.set(e.pointerId, now)
    if (pointers.current.size === 2 && pinch.current) {
      const [a, b] = [...pointers.current.values()]
      const s = Math.min(MAX_ZOOM, Math.max(1, pinch.current.s * (Math.hypot(a.x - b.x, a.y - b.y) / pinch.current.d)))
      setView((v) => ({ ...v, s }))
    } else if (pointers.current.size === 1) {
      setView((v) => (v.s > 1 ? { ...v, x: v.x + now.x - prev.x, y: v.y + now.y - prev.y } : v))
    }
  }

  function up(e) {
    pointers.current.delete(e.pointerId)
    if (pointers.current.size < 2) pinch.current = null
  }

  if (!item) return null
  const btn = 'p-2 rounded-lg bg-white/10 hover:bg-white/20 text-white disabled:opacity-30'

  return createPortal(
    <div className="fixed inset-0 z-[60] bg-black/90 flex flex-col" role="dialog" aria-modal="true" aria-label="Photo">
      <div className="flex items-center gap-2 px-3 py-2 text-white">
        <div className="flex-1 min-w-0">
          <div className="text-sm font-semibold truncate">{item.label}</div>
          {items.length > 1 && <div className="text-xs text-white/60">{i + 1} of {items.length}</div>}
        </div>
        <button type="button" className={btn} onClick={() => zoom(1 / 1.5)} title="Zoom out"><ZoomOut className="w-4 h-4" /></button>
        <button type="button" className={btn} onClick={() => zoom(1.5)} title="Zoom in"><ZoomIn className="w-4 h-4" /></button>
        {!simple && <button type="button" className={btn} onClick={rotate} title="Rotate (saved)"><RotateCw className="w-4 h-4" /></button>}
        {item.url && !simple && <a href={item.url} target="_blank" rel="noreferrer" className={btn} title="Open original"><ExternalLink className="w-4 h-4" /></a>}
        <button type="button" className={btn} onClick={onClose} title="Close (Esc)"><X className="w-5 h-5" /></button>
      </div>

      <div className="relative flex-1 overflow-hidden">
      <div className="absolute inset-0 touch-none select-none"
        onWheel={(e) => zoom(e.deltaY < 0 ? 1.2 : 1 / 1.2)}
        onDoubleClick={() => setView((v) => (v.s > 1 ? { ...v, s: 1, x: 0, y: 0 } : { ...v, s: 2.5 }))}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        {item.url ? (
          <img src={item.url} alt={item.label} draggable={false}
            className="absolute inset-0 m-auto max-w-full max-h-full object-contain"
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.s}) rotate(${r}deg)`, cursor: view.s > 1 ? 'grab' : 'zoom-in' }} />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center text-white/60 text-sm">Photo not available</div>
        )}
      </div>
        {items.length > 1 && (
          <>
            <button type="button" disabled={i === 0} onClick={() => go(-1)} className={`absolute left-2 top-1/2 -translate-y-1/2 ${btn}`} title="Previous (←)"><ChevronLeft className="w-6 h-6" /></button>
            <button type="button" disabled={i === items.length - 1} onClick={() => go(1)} className={`absolute right-2 top-1/2 -translate-y-1/2 ${btn}`} title="Next (→)"><ChevronRight className="w-6 h-6" /></button>
          </>
        )}
      </div>

      {(field || footer) && (
        <div className="bg-white dark:bg-[#16201b] px-4 py-3 space-y-2">
          {field && field(item, { next: () => go(1), last: i === items.length - 1 })}
          {footer}
        </div>
      )}
    </div>,
    document.body,
  )
}
