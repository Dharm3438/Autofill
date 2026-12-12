import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X, Flashlight, Keyboard } from 'lucide-react'
import { getBarcodeReader } from '../../utils/barcodeScan'

// Full-screen live scanner. Reads a few frames a second; each code found goes
// to `onCode(text, format)`, which answers {ok, message, done}: ok = taken
// (beep + green), else the message says why it was refused (red). `done`
// closes the scanner (one-shot scans; the panels scan keeps going until every
// slot is filled). The same code is not offered again for 2.5 s.
//
// onCode's third argument, `snap()`, gives the picture the code was read from
// (a JPEG Blob of the label around the guide frame, ~50-120 KB), so the office
// can check every scanned serial against its label.

const SCAN_EVERY_MS = 220
const SNAP_MAX_PX = 1100
const SNAP_QUALITY = 0.72
const GUIDE_PX = 160   // the guide frame's height on screen (h-40)

// The label around the guide frame, as it is on screen: the visible part of
// the video (object-cover), cut to a band 3x the guide's height.
function grabFrame(video) {
  const vw = video.videoWidth, vh = video.videoHeight
  if (!vw || !vh) return null
  const r = video.getBoundingClientRect()
  const scale = Math.max(r.width / vw, r.height / vh)
  const sw = Math.min(vw, r.width / scale)
  const sh = Math.min(vh, (GUIDE_PX * 3) / scale, r.height / scale)
  const sx = (vw - sw) / 2, sy = (vh - sh) / 2
  const k = Math.min(1, SNAP_MAX_PX / Math.max(sw, sh))
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(sw * k))
  c.height = Math.max(1, Math.round(sh * k))
  c.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height)
  return c
}

function snapper(canvas) {
  let blob = null
  return () => {
    if (!canvas) return Promise.resolve(null)
    blob ||= new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', SNAP_QUALITY))
    return blob
  }
}

function beep(ok) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)()
    const o = ctx.createOscillator()
    const g = ctx.createGain()
    o.frequency.value = ok ? 1200 : 300
    g.gain.value = 0.15
    o.connect(g)
    g.connect(ctx.destination)
    o.start()
    o.stop(ctx.currentTime + (ok ? 0.12 : 0.3))
    o.onended = () => ctx.close()
  } catch { /* no sound */ }
  try { navigator.vibrate?.(ok ? 80 : [60, 60, 60]) } catch { /* no vibration */ }
}

export default function BarcodeScanner({ title, hint, progress, onCode, onClose, onTypeInstead }) {
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const lastRef = useRef({ text: '', at: 0 })
  const onCodeRef = useRef(onCode)
  const onCloseRef = useRef(onClose)
  const [status, setStatus] = useState('Starting camera…')
  const [result, setResult] = useState(null)   // {ok, text, message}
  const [torch, setTorch] = useState(false)
  const [torchAvailable, setTorchAvailable] = useState(false)

  useEffect(() => { onCodeRef.current = onCode; onCloseRef.current = onClose }, [onCode, onClose])

  useEffect(() => {
    let cancelled = false
    let timer = null
    let busy = false

    async function start() {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: false,
        })
        if (cancelled) { stream.getTracks().forEach((t) => t.stop()); return }
        streamRef.current = stream
        const track = stream.getVideoTracks()[0]
        const caps = track.getCapabilities?.() || {}
        setTorchAvailable(Boolean(caps.torch))
        // Labels are close: ask for continuous focus where the phone allows it.
        if (caps.focusMode?.includes?.('continuous')) {
          track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {})
        }
        videoRef.current.srcObject = stream
        await videoRef.current.play().catch(() => {})
        setStatus('Loading scanner…')
        const read = await getBarcodeReader()
        if (cancelled) return
        setStatus('')
        timer = setInterval(async () => {
          const video = videoRef.current
          if (busy || !video || video.readyState < 2) return
          busy = true
          try {
            const codes = await read(video)
            // The frame the code came from, taken before anything moves on.
            const frame = codes.length ? grabFrame(video) : null
            for (const code of codes) {
              const now = Date.now()
              if (code.text === lastRef.current.text && now - lastRef.current.at < 2500) continue
              lastRef.current = { text: code.text, at: now }
              const answer = (await onCodeRef.current(code.text, code.format, snapper(frame))) || {}
              beep(Boolean(answer.ok))
              setResult({ ok: Boolean(answer.ok), text: code.text.trim(), message: answer.message || '' })
              if (answer.done) { setTimeout(() => onCloseRef.current?.(), 600); return }
              break
            }
          } catch (e) {
            console.warn('scan failed', e)
          } finally {
            busy = false
          }
        }, SCAN_EVERY_MS)
      } catch (e) {
        console.warn('camera', e)
        setStatus('The camera could not start. Allow the camera for this site, or type the number.')
      }
    }
    start()
    return () => {
      cancelled = true
      clearInterval(timer)
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
  }, [])

  function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    const next = !torch
    track.applyConstraints({ advanced: [{ torch: next }] }).then(() => setTorch(next)).catch(() => {})
  }

  return createPortal(
    <div className="fixed inset-0 z-[60] bg-black flex flex-col text-white">
      <div className="flex items-center justify-between px-4 py-3 bg-black/70">
        <div className="min-w-0">
          <div className="font-semibold truncate">{title}</div>
          {progress && <div className="text-sm text-white/70">{progress}</div>}
        </div>
        <button type="button" onClick={onClose} className="p-2 rounded-full bg-white/10" aria-label="Close">
          <X className="w-6 h-6" />
        </button>
      </div>
      <div className="relative flex-1 overflow-hidden">
        <video ref={videoRef} playsInline muted className="absolute inset-0 w-full h-full object-cover" />
        <div className="absolute inset-x-8 top-1/2 -translate-y-1/2 h-40 border-2 border-white/80 rounded-xl pointer-events-none" />
        {hint && (
          <div className="absolute top-3 inset-x-3 text-center text-sm bg-black/60 rounded-lg px-3 py-2">{hint}</div>
        )}
        {status && (
          <div className="absolute inset-x-6 bottom-28 text-center bg-black/70 rounded-lg px-3 py-2">{status}</div>
        )}
        {result && (
          <div className={`absolute inset-x-4 bottom-4 rounded-xl px-4 py-3 ${result.ok ? 'bg-green-600' : 'bg-red-600'}`}>
            <div className="font-mono text-lg font-bold break-all">{result.text}</div>
            {result.message && <div className="text-sm mt-0.5">{result.message}</div>}
          </div>
        )}
      </div>
      <div className="flex items-center justify-center gap-3 px-4 py-3 bg-black/70">
        {torchAvailable && (
          <button type="button" onClick={toggleTorch}
            className={`flex items-center gap-2 px-4 py-2 rounded-full ${torch ? 'bg-yellow-400 text-black' : 'bg-white/10'}`}>
            <Flashlight className="w-5 h-5" /> Light
          </button>
        )}
        {onTypeInstead && (
          <button type="button" onClick={onTypeInstead} className="flex items-center gap-2 px-4 py-2 rounded-full bg-white/10">
            <Keyboard className="w-5 h-5" /> Can't scan
          </button>
        )}
        <button type="button" onClick={onClose} className="px-5 py-2 rounded-full bg-white text-black font-semibold">Done</button>
      </div>
    </div>,
    document.body,
  )
}
