import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X, RefreshCw, RotateCcw, RotateCw, Check, Flashlight, Zap } from 'lucide-react'
import { useBackClose } from '../utils/backClose'
import { turnCanvas, uprightTurn } from '../utils/upright'

// Full-screen camera (rear camera first) for site photos, the installation
// photo and office uploads. **The whole picture**: the screen shows the whole
// camera frame (black bars where the screen's shape differs) and the whole
// frame is kept, so what the worker sees is what is saved and shown later.
// After the shot: Retake / Use photo. The photo comes back as a JPEG File, at
// most 1600 px and under ~280 KB.
//
// Zoom buttons (rear camera), like a phone's camera app: 1 · 2 · 3 · 4, and
// 0.5 only where the browser can reach the wide lens — an ultra-wide camera it
// lists by name (iPhone "Back Ultra Wide Camera"), or a camera whose own zoom
// goes below 1. Where the camera has its own zoom (most Android phones) that
// is used; elsewhere (iPhone) the picture is cut to the zoom (digital zoom: a
// smaller picture).
//
// Night work: where the phone lets the browser switch its light on (Android
// Chrome: the track's `torch`), a Light button keeps it on while aiming. Where
// it can't (iPhone, some phones), a Flash button opens the phone's own camera
// app instead, which has its flash. A "Too dark" note says so when the picture
// is very dark.
//
// **Upright**: with the phone's auto-rotate off, a phone held sideways gives a
// sideways picture. Where the phone tells which way is down (Android) the shot
// is turned upright by itself; the Turn button on the shot does it by hand.
//
// Where the browser has no live camera (or it is refused), the phone's own
// camera app opens through a file input instead, and its photo is used.

const MAX_PX = 1600
const MAX_BYTES = 280 * 1024
const ZOOMS = [1, 2, 3, 4]
const WIDE = 0.5
const ULTRA_WIDE_LABEL = /ultra[\s-]?wide/i
const DARK_LEVEL = 45          // average brightness (0-255) under which the picture is "too dark"
const DARK_CHECK_MS = 800

// What the screen shows of the frame: the whole frame, or with digital zoom
// `z` the part still on screen (the frame is shown whole — object-contain —
// then scaled by z around the middle), at most MAX_PX across.
function shownFrame(video, z = 1) {
  const vw = video.videoWidth, vh = video.videoHeight
  const r = video.parentElement.getBoundingClientRect()   // the parent: the video itself is scaled
  const fit = Math.min(r.width / vw, r.height / vh)
  const sw = Math.min(vw, r.width / (fit * z)), sh = Math.min(vh, r.height / (fit * z))
  const sx = (vw - sw) / 2, sy = (vh - sh) / 2
  const k = Math.min(1, MAX_PX / Math.max(sw, sh))
  const c = document.createElement('canvas')
  c.width = Math.round(sw * k)
  c.height = Math.round(sh * k)
  c.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height)
  return c
}

// Average brightness of the frame, 0-255 (a tiny copy is enough).
function brightness(video, c) {
  c.width = 24
  c.height = 24
  const ctx = c.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(video, 0, 0, 24, 24)
  const d = ctx.getImageData(0, 0, 24, 24).data
  let sum = 0
  for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]
  return sum / (d.length / 4)
}

// The camera's own zoom range, or null.
function zoomRange(track) {
  const z = track?.getCapabilities?.()?.zoom
  return z && Number.isFinite(z.min) && Number.isFinite(z.max) && z.max > z.min ? { min: z.min, max: z.max } : null
}

const nativeOk = (range, level) => !!range && level >= range.min - 0.01 && level <= range.max + 0.01

async function canvasToJpegFile(canvas) {
  let c = canvas
  let blob = null
  for (let round = 0; round < 6; round++) {
    for (const q of [0.82, 0.72, 0.62, 0.52]) {
      blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', q))
      if (blob && blob.size <= MAX_BYTES) return new File([blob], 'installation.jpg', { type: 'image/jpeg' })
    }
    const s = document.createElement('canvas')
    s.width = Math.round(c.width * 0.8)
    s.height = Math.round(c.height * 0.8)
    s.getContext('2d').drawImage(c, 0, 0, s.width, s.height)
    c = s
  }
  return new File([blob], 'installation.jpg', { type: 'image/jpeg' })
}

export default function FullScreenCamera({ title = 'Installation photo', onCapture, onClose }) {
  useBackClose(true, onClose)   // the phone's Back closes the camera, not the page
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const fallbackRef = useRef(null)
  const levelRef = useRef(1)
  const gravity = useRef(null)   // {x, y} along the screen, where the phone tells
  const [facing, setFacing] = useState('environment')
  const [lens, setLens] = useState('main')          // 'main' | 'ultra' (the wide lens, for 0.5)
  const [ultraId, setUltraId] = useState(null)      // the wide lens's deviceId, when the browser lists one
  const [range, setRange] = useState(null)          // the camera's own zoom range
  const [level, setLevel] = useState(1)             // the zoom button chosen
  const [status, setStatus] = useState('Starting camera…')
  const [shot, setShot] = useState(null)   // { url, canvas }
  const [torch, setTorch] = useState(false)
  const [torchAvailable, setTorchAvailable] = useState(false)
  const [dark, setDark] = useState(false)

  const rear = facing === 'environment'
  // Digital zoom = cutting the picture; used only where the camera can't zoom itself.
  const digital = lens === 'main' && level > 1 && !nativeOk(range, level) ? level : 1

  function stop() {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
  }

  useEffect(() => { levelRef.current = level }, [level])

  useEffect(() => {
    let live = true
    async function start() {
      stop()
      setStatus('Starting camera…')
      setTorch(false)
      setTorchAvailable(false)
      setDark(false)
      if (!navigator.mediaDevices?.getUserMedia) {
        fallbackRef.current?.click()
        return
      }
      const size = { width: { ideal: 1920 }, height: { ideal: 1920 } }
      const video = lens === 'ultra' && ultraId
        ? { deviceId: { exact: ultraId }, ...size }
        : { facingMode: facing, ...size }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ video, audio: false })
        if (!live) { stream.getTracks().forEach((t) => t.stop()); return }
        streamRef.current = stream
        const track = stream.getVideoTracks()[0]
        const caps = track?.getCapabilities?.() || {}
        setTorchAvailable(Boolean(caps.torch))
        const r = lens === 'main' ? zoomRange(track) : null
        setRange(r)
        // Keep the zoom chosen before the camera restarted.
        const want = lens === 'ultra' ? null : levelRef.current
        if (want != null && nativeOk(r, want) && want !== 1) {
          track.applyConstraints({ advanced: [{ zoom: want }] }).catch(() => {})
        }
        videoRef.current.srcObject = stream
        await videoRef.current.play().catch(() => {})
        setStatus('')
        // Labels are known only once the camera is allowed: look for the wide lens.
        if (facing === 'environment' && lens === 'main') {
          navigator.mediaDevices.enumerateDevices?.().then((list) => {
            const wide = list.find((d) => d.kind === 'videoinput' && ULTRA_WIDE_LABEL.test(d.label || ''))
            if (live && wide?.deviceId) setUltraId(wide.deviceId)
          }).catch(() => {})
        }
      } catch {
        if (!live) return
        if (lens === 'ultra') { setUltraId(null); setLens('main'); setLevel(1); return }   // wide lens refused: back to the main one
        setStatus('The camera could not be opened. Allow camera access, or pick a photo instead.')
        fallbackRef.current?.click()
      }
    }
    start()
    return () => { live = false; stop() }
  }, [facing, lens, ultraId])

  useEffect(() => {
    const onMotion = (e) => {
      const a = e.accelerationIncludingGravity
      gravity.current = a && a.x != null && a.y != null ? { x: a.x, y: a.y } : null
    }
    window.addEventListener('devicemotion', onMotion)
    return () => window.removeEventListener('devicemotion', onMotion)
  }, [])

  // "Too dark": a quick look at the picture now and then.
  useEffect(() => {
    if (shot || status) return undefined
    const c = document.createElement('canvas')
    const t = setInterval(() => {
      const v = videoRef.current
      if (!v?.videoWidth) return
      try { setDark(brightness(v, c) < DARK_LEVEL) } catch { /* not ready */ }
    }, DARK_CHECK_MS)
    return () => clearInterval(t)
  }, [shot, status])

  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => { document.body.style.overflow = prev; window.removeEventListener('keydown', onKey) }
  }, [onClose])

  // The zoom buttons this camera can offer (rear camera only).
  const wideOk = !!ultraId || (range && range.min <= WIDE + 0.05)
  const zooms = rear && !status ? [...(wideOk ? [WIDE] : []), ...ZOOMS] : []

  function pickZoom(z) {
    setLevel(z)
    levelRef.current = z
    if (z === WIDE && ultraId) { setLens('ultra'); return }
    if (lens === 'ultra') { setLens('main'); return }   // the main camera restarts at this zoom
    const track = streamRef.current?.getVideoTracks()[0]
    if (track && nativeOk(range, z)) track.applyConstraints({ advanced: [{ zoom: z }] }).catch(() => {})
    else if (track && range && range.min <= 1) track.applyConstraints({ advanced: [{ zoom: 1 }] }).catch(() => {})
  }

  function switchCamera() {
    setLevel(1)
    levelRef.current = 1
    setLens('main')
    setFacing((f) => (f === 'user' ? 'environment' : 'user'))
  }

  function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    const next = !torch
    track.applyConstraints({ advanced: [{ torch: next }] }).then(() => setTorch(next)).catch(() => {})
  }

  function capture() {
    const video = videoRef.current
    if (!video?.videoWidth) return
    const g = facing === 'environment' ? gravity.current : null
    const turn = g ? uprightTurn(g.x, g.y, window.screen?.orientation?.angle || 0) : 0
    const canvas = turnCanvas(shownFrame(video, digital), turn)
    setShot({ url: canvas.toDataURL('image/jpeg', 0.8), canvas })
  }

  function turnShot() {
    const canvas = turnCanvas(shot.canvas, 90)
    setShot({ url: canvas.toDataURL('image/jpeg', 0.8), canvas })
  }

  async function use() {
    const file = await canvasToJpegFile(shot.canvas)
    stop()
    onCapture(file, { fallback: false })
  }

  const darkNote = torchAvailable && !torch ? 'Too dark — turn on Light'
    : !torchAvailable && rear ? 'Too dark — tap Flash, or add light'
      : 'Too dark — add some light'
  const zoomLabel = (z) => (z === WIDE ? '.5' : String(z))

  return createPortal(
    <div className="fixed inset-0 z-[100] bg-black flex flex-col select-none" role="dialog" aria-label="Camera">
      <div className="relative flex-1 overflow-hidden">
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`absolute inset-0 w-full h-full object-contain ${shot ? 'invisible' : ''}`}
          style={digital > 1 ? { transform: `scale(${digital})` } : undefined}
        />
        {shot && <img src={shot.url} alt="Photo taken" className="absolute inset-0 w-full h-full object-contain bg-black" />}
        {status && !shot && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-gray-300">{status}</div>
        )}
        {dark && !shot && !status && (!torch || !torchAvailable) && (
          <div className="absolute bottom-16 inset-x-0 flex justify-center pointer-events-none">
            <span className="rounded-full bg-amber-400 text-black text-sm font-semibold px-3.5 py-1.5">{darkNote}</span>
          </div>
        )}
        {zooms.length > 1 && !shot && (
          <div className="absolute bottom-3 inset-x-0 flex justify-center">
            <div className="flex items-center gap-1.5 rounded-full bg-black/55 p-1">
              {zooms.map((z) => (
                <button key={z} type="button" onClick={() => pickZoom(z)} aria-pressed={level === z} title={`Zoom ${z}×`}
                  className={`min-w-[40px] h-10 px-2 rounded-full text-sm font-bold ${level === z ? 'bg-white text-black' : 'text-white'}`}>
                  {zoomLabel(z)}{level === z ? '×' : ''}
                </button>
              ))}
            </div>
          </div>
        )}
        <div className="absolute top-0 inset-x-0 flex items-center justify-between px-4 py-3 bg-gradient-to-b from-black/70 to-transparent text-white">
          <span className="text-sm font-semibold">{title}</span>
          <button type="button" onClick={onClose} className="inline-flex items-center gap-1 rounded-full bg-white/15 px-3 py-1.5 text-sm">
            <X className="w-4 h-4" /> Close
          </button>
        </div>
      </div>

      {shot ? (
        <div className="flex justify-center gap-3 px-5 py-5 bg-black">
          <button type="button" onClick={() => setShot(null)} className="flex-1 max-w-[200px] inline-flex items-center justify-center gap-2 rounded-xl bg-white/15 py-3 font-semibold text-white">
            <RotateCcw className="w-4 h-4" /> Retake
          </button>
          <button type="button" onClick={turnShot} className="inline-flex items-center justify-center gap-2 rounded-xl bg-white/15 px-4 py-3 font-semibold text-white">
            <RotateCw className="w-4 h-4" /> Turn
          </button>
          <button type="button" onClick={use} className="flex-1 max-w-[200px] inline-flex items-center justify-center gap-2 rounded-xl bg-white py-3 font-bold text-[#1a3a2a]">
            <Check className="w-4 h-4" /> Use photo
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-around px-5 py-5 bg-black">
          <button
            type="button"
            title="Switch camera"
            onClick={switchCamera}
            className="w-12 h-12 rounded-full bg-white/15 text-white flex items-center justify-center"
          >
            <RefreshCw className="w-5 h-5" />
          </button>
          <button
            type="button"
            title="Take photo"
            onClick={capture}
            disabled={!!status}
            className="w-[72px] h-[72px] rounded-full border-4 border-white bg-white/25 active:bg-white disabled:opacity-40"
          />
          {torchAvailable ? (
            <button
              type="button"
              title={torch ? 'Light off' : 'Light on'}
              aria-pressed={torch}
              onClick={toggleTorch}
              className={`w-12 h-12 rounded-full flex items-center justify-center ${torch ? 'bg-yellow-400 text-black' : 'bg-white/15 text-white'}`}
            >
              <Flashlight className="w-5 h-5" />
            </button>
          ) : facing === 'environment' && !status ? (
            <button
              type="button"
              title="Flash: use the phone's camera"
              onClick={() => { stop(); fallbackRef.current?.click() }}
              className="w-12 h-12 rounded-full bg-white/15 text-white flex flex-col items-center justify-center text-[10px] leading-none gap-0.5"
            >
              <Zap className="w-5 h-5" /> Flash
            </button>
          ) : <span className="w-12" />}
        </div>
      )}

      <input
        ref={fallbackRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0]
          // The phone's camera app (some let the user pick an old photo).
          if (file) onCapture(file, { fallback: true })
          else onClose()
        }}
      />
    </div>,
    document.body,
  )
}
