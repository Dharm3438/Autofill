import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Loader2, Maximize, RotateCw, ZoomIn, ZoomOut } from 'lucide-react'
import { cleanSignature, cropPhoto, rotatePicture } from '../utils/signatureImage'

const outlineBtn =
  'inline-flex items-center justify-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-white/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors'
const iconBtn = `${outlineBtn} !px-2`

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
const MIN_W = 40, MIN_H = 24
// Frame handles: which edges each one moves (-1 = left / top, 1 = right / bottom).
const HANDLES = [
  [-1, -1, 'nwse-resize'], [0, -1, 'ns-resize'], [1, -1, 'nesw-resize'], [-1, 0, 'ew-resize'],
  [1, 0, 'ew-resize'], [-1, 1, 'nesw-resize'], [0, 1, 'ns-resize'], [1, 1, 'nwse-resize'],
]

// What is being picked: how the part inside the frame is used, and the wording.
const SIGNATURE = {
  crop: cleanSignature, alt: 'Signature', preview: 'Will print as', use: 'Use this signature',
  empty: 'No signature found in the frame. Move the photo or try a clearer one.',
  help: <>Whole page in the photo? <b>Double-click the signature</b> to zoom to it. Then drag the photo to move it, and pull the green frame close to the signature.</>,
}
export const AADHAAR = {
  crop: cropPhoto, alt: 'Aadhaar', preview: 'Will be used', use: 'Use this photo',
  empty: 'Nothing in the frame. Move the photo.',
  help: <>Pull the green frame close to the card. <b>Double-click the card</b> to zoom in, drag the photo to move it, and turn it upright with Rotate.</>,
}

/**
 * The signature out of a photo that may show a whole page (Aadhaar copy, paper,
 * table): zoom and move the photo until the signature is in the frame, and pull
 * the frame's edges close to it. Everything inside the frame is used; "Will
 * print as" shows the result. A photo of only the signature needs nothing.
 * `kind` = AADHAAR crops a card photo the same way.
 *
 * `view` = { s, x, y }: a photo pixel p is drawn at p * s + (x, y) in the box.
 * `frame` is in box pixels; null = untouched (the whole photo, or a wide frame
 * in the middle once zoomed in).
 */
export default function SignaturePicker({ picture, onPicture, onUse, onCancel, saving, kind = SIGNATURE }) {
  const boxRef = useRef(null)
  const canvasRef = useRef(null)
  const pointers = useRef(new Map())
  const drag = useRef(null)      // { handle, moved }
  const lastTap = useRef(null)
  const [size, setSize] = useState(null)
  const [view, setView] = useState(null)
  const [frame, setFrame] = useState(null)
  const [result, setResult] = useState(null)

  const fit = useCallback((box) => {
    const s = Math.min(box.w / picture.width, box.h / picture.height)
    return { s, x: (box.w - picture.width * s) / 2, y: (box.h - picture.height * s) / 2 }
  }, [picture])

  useLayoutEffect(() => {
    const el = canvasRef.current
    el.width = picture.width
    el.height = picture.height
    el.getContext('2d').drawImage(picture, 0, 0)
    const measure = () => {
      const box = { w: boxRef.current.clientWidth, h: boxRef.current.clientHeight }
      setSize(box)
      setView(fit(box))
      setFrame(null)
    }
    measure()
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [picture, fit])

  const minS = size ? fit(size).s : 1
  const maxS = size ? Math.max(minS * 4, size.w / (picture.width * 0.08)) : 1
  const zoomed = view && view.s > minS * 1.01

  let shown = frame
  if (!shown && view) {
    shown = zoomed
      ? { x: size.w * 0.15, y: size.h * 0.28, w: size.w * 0.7, h: size.h * 0.44 }
      : { x: view.x, y: view.y, w: picture.width * view.s, h: picture.height * view.s }
  }

  // Any point of the photo can be brought to the middle, never lost out of sight.
  const settle = useCallback((v) => ({
    s: v.s,
    x: clamp(v.x, size.w / 2 - picture.width * v.s, size.w / 2),
    y: clamp(v.y, size.h / 2 - picture.height * v.s, size.h / 2),
  }), [size, picture])

  const zoomAt = useCallback((px, py, factor) => setView((v) => {
    const s = clamp(v.s * factor, minS, maxS)
    if (s <= minS * 1.001) return fit(size)
    return settle({ s, x: px - ((px - v.x) * s) / v.s, y: py - ((py - v.y) * s) / v.s })
  }), [minS, maxS, fit, size, settle])

  // Not React's onWheel: that one can't stop the window behind from scrolling.
  useEffect(() => {
    const el = boxRef.current
    if (!size) return undefined
    const onWheel = (e) => {
      if (e.deltaY > 0 && !zoomed) return   // already the whole photo: scroll on
      e.preventDefault()
      const r = el.getBoundingClientRect()
      zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-clamp(e.deltaY, -120, 120) * 0.003))
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [size, zoomed, zoomAt])

  const cropBox = () => {
    const x0 = clamp((shown.x - view.x) / view.s, 0, picture.width)
    const y0 = clamp((shown.y - view.y) / view.s, 0, picture.height)
    return {
      x: x0, y: y0,
      w: clamp((shown.x + shown.w - view.x) / view.s, 0, picture.width) - x0,
      h: clamp((shown.y + shown.h - view.y) / view.s, 0, picture.height) - y0,
    }
  }
  useEffect(() => {
    if (!view) return undefined
    const t = setTimeout(() => setResult(kind.crop(picture, cropBox())), 120)
    return () => clearTimeout(t)
    // cropBox reads only these
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [picture, view, frame, size])

  const at = (e) => {
    const r = boxRef.current.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  function down(e) {
    if (e.button) return
    try { boxRef.current.setPointerCapture(e.pointerId) } catch { /* pointer already gone */ }
    pointers.current.set(e.pointerId, at(e))
    const h = e.target.dataset?.handle
    drag.current = pointers.current.size > 1 ? { moved: true } : { handle: h === undefined ? null : HANDLES[h], moved: false }
  }

  function move(e) {
    const prev = pointers.current.get(e.pointerId)
    if (!prev) return
    const now = at(e)
    if (pointers.current.size === 2) {
      const other = [...pointers.current.entries()].find(([id]) => id !== e.pointerId)[1]
      const gap = (p) => Math.hypot(p.x - other.x, p.y - other.y) || 1
      zoomAt((now.x + other.x) / 2, (now.y + other.y) / 2, gap(now) / gap(prev))
      setView((v) => settle({ ...v, x: v.x + (now.x - prev.x) / 2, y: v.y + (now.y - prev.y) / 2 }))
    } else if (!drag.current.moved && Math.hypot(now.x - prev.x, now.y - prev.y) < 4) {
      return   // still a tap
    } else if (drag.current.handle) {
      const [hx, hy] = drag.current.handle
      const f = shown
      let x0 = f.x, y0 = f.y, x1 = f.x + f.w, y1 = f.y + f.h
      if (hx < 0) x0 = clamp(now.x, 0, x1 - MIN_W)
      if (hx > 0) x1 = clamp(now.x, x0 + MIN_W, size.w)
      if (hy < 0) y0 = clamp(now.y, 0, y1 - MIN_H)
      if (hy > 0) y1 = clamp(now.y, y0 + MIN_H, size.h)
      setFrame({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
    } else {
      setView((v) => settle({ ...v, x: v.x + now.x - prev.x, y: v.y + now.y - prev.y }))
    }
    drag.current.moved = true
    pointers.current.set(e.pointerId, now)
  }

  function up(e) {
    if (!pointers.current.delete(e.pointerId)) return
    if (e.type === 'pointercancel' || drag.current?.moved || drag.current?.handle) { lastTap.current = null; return }
    const p = at(e), last = lastTap.current
    lastTap.current = { ...p, t: e.timeStamp }
    if (last && e.timeStamp - last.t < 400 && Math.hypot(p.x - last.x, p.y - last.y) < 30) {
      lastTap.current = null
      jumpTo(p)
    }
  }

  // Double tap: that spot goes to the middle of the frame, big enough to read.
  function jumpTo(p) {
    const s = clamp(Math.max(view.s * 2, size.w / (picture.width * 0.35)), minS, maxS)
    const f = frame || { x: 0, y: 0, w: size.w, h: size.h }
    setView(settle({
      s,
      x: f.x + f.w / 2 - ((p.x - view.x) / view.s) * s,
      y: f.y + f.h / 2 - ((p.y - view.y) / view.s) * s,
    }))
  }

  const zoomButton = (factor) => zoomAt(shown.x + shown.w / 2, shown.y + shown.h / 2, factor)

  return (
    <div className="rounded-xl border border-gray-200 dark:border-white/10 p-3">
      <p className="mb-2 text-xs text-gray-600 dark:text-gray-300">
        {kind.help}
      </p>
      <div
        ref={boxRef}
        className="relative h-72 sm:h-80 overflow-hidden rounded-lg bg-gray-100 dark:bg-black/30 touch-none select-none cursor-grab active:cursor-grabbing"
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}
      >
        <canvas
          ref={canvasRef} aria-label={`${kind.alt} photo`} className="absolute left-0 top-0 max-w-none origin-top-left pointer-events-none"
          style={view ? { transform: `translate(${view.x}px, ${view.y}px) scale(${view.s})` } : { visibility: 'hidden' }}
        />
        {shown && (
          <div
            data-testid="signature-frame"
            className="absolute border-2 border-emerald-500 pointer-events-none"
            style={{ left: shown.x, top: shown.y, width: shown.w, height: shown.h, boxShadow: '0 0 0 2000px rgba(0,0,0,.45)' }}
          >
            {HANDLES.map(([hx, hy, cursor], i) => (
              <span
                key={i} data-handle={i}
                className="absolute w-7 h-7 -translate-x-1/2 -translate-y-1/2 flex items-center justify-center pointer-events-auto"
                style={{ left: `${(hx + 1) * 50}%`, top: `${(hy + 1) * 50}%`, cursor }}
              >
                <span className="w-3 h-3 rounded-sm bg-white border-2 border-emerald-500 pointer-events-none" />
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button type="button" onClick={() => zoomButton(1 / 1.5)} disabled={!zoomed} aria-label="Zoom out" title="Zoom out" className={iconBtn}><ZoomOut className="w-4 h-4" /></button>
        <button type="button" onClick={() => zoomButton(1.5)} disabled={!view || view.s >= maxS * 0.999} aria-label="Zoom in" title="Zoom in" className={iconBtn}><ZoomIn className="w-4 h-4" /></button>
        <button type="button" onClick={() => { setView(fit(size)); setFrame(null) }} disabled={!zoomed && !frame} className={outlineBtn}>
          <Maximize className="w-4 h-4" /> Whole photo
        </button>
        <button type="button" onClick={() => onPicture(rotatePicture(picture))} className={outlineBtn}>
          <RotateCw className="w-4 h-4" /> Rotate
        </button>
      </div>
      <div className="mt-3 flex items-center gap-3 min-h-14">
        <span className="text-xs text-gray-500 dark:text-gray-400 flex-shrink-0">{kind.preview}</span>
        {result
          ? <img src={result} alt={`${kind.alt}: ${kind.preview.toLowerCase()}`} className="h-14 max-w-[220px] object-contain rounded border border-gray-200 bg-white px-2" />
          : <span className="text-xs text-red-600 dark:text-red-300">{kind.empty}</span>}
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={outlineBtn}>Cancel</button>
        <button
          type="button" onClick={() => { const now = kind.crop(picture, cropBox()); setResult(now); if (now) onUse(now) }}
          disabled={!result || saving}
          className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {saving && <Loader2 className="w-4 h-4 animate-spin" />} {kind.use}
        </button>
      </div>
    </div>
  )
}
