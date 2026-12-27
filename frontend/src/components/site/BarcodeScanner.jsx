import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X, Flashlight, Keyboard } from 'lucide-react'
import { getBarcodeReader } from '../../utils/barcodeScan'
import { useBackClose } from '../../utils/backClose'

// Full-screen live scanner. Reads a few frames a second; each code found goes
// to `onCode(text, format)`, which answers {ok, message, done}: ok = taken
// (beep + green), else the message says why it was refused (red). `done`
// closes the scanner (one-shot scans; the panels scan keeps going until every
// slot is filled). The same code is not offered again for 2.5 s.
//
// onCode's third argument, `snap()`, gives the picture of the label (a JPEG
// Blob of the label around the guide frame), so the office can check every
// scanned serial against it. That picture must be clear:
//   • it is the very frame the code was read from (the frame is copied first
//     and read from the copy; reading takes 100-300 ms on an iPhone, and the
//     live picture taken after it was often a blurred, moved one);
//   • after the first read the scanner keeps reading for BURST_MS and keeps
//     the sharpest frame that has the same code; if even that one is very
//     blurred it says "Hold steady" and keeps trying (for GIVE_UP_MS at most,
//     then takes the best it saw, so a worker is never stuck);
//   • on Android, where the browser can take a real still photo
//     (ImageCapture), it takes one at once and uses it instead when that
//     photo reads the same code and is at least as sharp.

const SCAN_EVERY_MS = 220
const BURST_EVERY_MS = 90
const BURST_MS = 600
const GIVE_UP_MS = 4000
const MIN_SHARPNESS = 60     // blur score below this = too blurred to read the label
const STILL_TIMEOUT_MS = 2000
const SNAP_MAX_PX = 1100
const SNAP_QUALITY = 0.72
const WHOLE_MAX_PX = 1600   // `whole`: the full camera picture is kept, not only the label
const GUIDE_PX = 160   // the guide frame's height on screen (h-40)

// The whole camera frame, copied (into `c`, reused) before it is read.
function copyFrame(video, c) {
  const vw = video.videoWidth, vh = video.videoHeight
  if (!vw || !vh) return null
  if (c.width !== vw) c.width = vw
  if (c.height !== vh) c.height = vh
  c.getContext('2d').drawImage(video, 0, 0, vw, vh)
  return c
}

// The label around the guide frame, as it is on screen, in the video's own
// pixels: the visible part of the video (object-cover), cut to a band 3x the
// guide's height.
function bandRect(video) {
  const vw = video.videoWidth, vh = video.videoHeight
  const r = video.getBoundingClientRect()
  const scale = Math.max(r.width / vw, r.height / vh)
  const sw = Math.min(vw, r.width / scale)
  const sh = Math.min(vh, (GUIDE_PX * 3) / scale, r.height / scale)
  return { sx: (vw - sw) / 2, sy: (vh - sh) / 2, sw, sh }
}

// Cut `rect` out of `source` (a frame or a still photo) into a picture at most
// SNAP_MAX_PX across.
function cut(source, { sx, sy, sw, sh }, maxPx = SNAP_MAX_PX) {
  const k = Math.min(1, maxPx / Math.max(sw, sh))
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.round(sw * k))
  c.height = Math.max(1, Math.round(sh * k))
  c.getContext('2d').drawImage(source, sx, sy, sw, sh, 0, 0, c.width, c.height)
  return c
}

// How sharp a picture is: the variance of its edges (Laplacian), measured at
// one fixed size so pictures compare fairly. Sharp label ~ thousands, slightly
// blurred ~ hundreds, too blurred to read < MIN_SHARPNESS.
function sharpness(source) {
  const k = Math.min(1, 480 / source.width)
  const w = Math.max(3, Math.round(source.width * k)), h = Math.max(3, Math.round(source.height * k))
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  const ctx = c.getContext('2d', { willReadFrequently: true })
  ctx.drawImage(source, 0, 0, w, h)
  const d = ctx.getImageData(0, 0, w, h).data
  const g = new Float32Array(w * h)
  for (let i = 0; i < w * h; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]
  let sum = 0, sum2 = 0, n = 0
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x
      const l = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - w] - g[i + w]
      sum += l
      sum2 += l * l
      n++
    }
  }
  const mean = sum / n
  return sum2 / n - mean * mean
}

const toJpeg = (canvas) => new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', SNAP_QUALITY))

// Android: a real still photo from the camera, cut to the same band. Used
// only when it reads the same code (the label is still the one scanned) and
// is at least as sharp as the best frame. Null when not possible.
async function stillBand(track, video, read, text, bestScore, whole) {
  if (typeof window === 'undefined' || !('ImageCapture' in window) || !track || track.readyState !== 'live') return null
  try {
    const blob = await Promise.race([
      new window.ImageCapture(track).takePhoto(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), STILL_TIMEOUT_MS)),
    ])
    const bmp = await createImageBitmap(blob)
    const vw = video.videoWidth, vh = video.videoHeight
    if (!vw || !vh || (bmp.width > bmp.height) !== (vw > vh)) return null   // turned differently: can't line it up
    // The video is the photo, scaled and with its edges cut (same centre).
    const s = Math.min(bmp.width / vw, bmp.height / vh)
    const ox = (bmp.width - vw * s) / 2, oy = (bmp.height - vh * s) / 2
    const r = bandRect(video)
    const band = cut(bmp, { sx: ox + r.sx * s, sy: oy + r.sy * s, sw: r.sw * s, sh: r.sh * s })
    const all = whole ? cut(bmp, { sx: 0, sy: 0, sw: bmp.width, sh: bmp.height }, WHOLE_MAX_PX) : band
    bmp.close?.()
    const codes = await read(band)
    if (!codes.some((c) => c.text === text)) return null
    return sharpness(band) >= bestScore ? all : null
  } catch {
    return null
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

// `whole`: snap() gives the whole camera picture (the inverter's sticker, which
// goes to the portal), so nothing beside the guide frame is lost.
export default function BarcodeScanner({ whole = false, title, hint, progress, onCode, onClose, onTypeInstead }) {
  useBackClose(true, onClose)   // the phone's Back closes the scanner, not the page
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
        // One code being confirmed: {text, format, first, until, best: {picture, score}}.
        let burst = null
        let stopped = false   // a one-shot scan is done: the scanner is closing
        const frameCanvas = document.createElement('canvas')
        // Sharpness is always judged on the label; `picture` is what is kept.
        const shotOf = (frame, video) => {
          const band = cut(frame, bandRect(video))
          return { score: sharpness(band),
            picture: whole ? cut(frame, { sx: 0, sy: 0, sw: frame.width, sh: frame.height }, WHOLE_MAX_PX) : band }
        }

        // The burst is over: hand the code over with its sharpest picture.
        async function finish(b, video) {
          const now = Date.now()
          if (b.best.score < MIN_SHARPNESS && now - b.first < GIVE_UP_MS) {
            setStatus('Hold steady — keep the label still')
            b.until = now + BURST_MS   // keep trying, keep the best so far
            return
          }
          burst = null
          setStatus('')
          lastRef.current = { text: b.text, at: now }
          // The picture is made only when the code is taken (onCode calls snap).
          let photo = null
          const snap = () => {
            if (!photo) {
              const frameJpeg = toJpeg(b.best.picture)
              photo = stillBand(streamRef.current?.getVideoTracks()[0], video, read, b.text, b.best.score, whole)
                .then((band) => (band ? toJpeg(band) : frameJpeg)).catch(() => frameJpeg)
            }
            return photo
          }
          const answer = (await onCodeRef.current(b.text, b.format, snap)) || {}
          beep(Boolean(answer.ok))
          setResult({ ok: Boolean(answer.ok), text: b.text.trim(), message: answer.message || '' })
          if (answer.done) { stopped = true; setTimeout(() => onCloseRef.current?.(), 600) }
        }

        async function tick() {
          const video = videoRef.current
          if (cancelled || stopped) return
          if (busy || !video || video.readyState < 2) { timer = setTimeout(tick, SCAN_EVERY_MS); return }
          busy = true
          try {
            // Copy the frame first and read the copy: the picture kept is
            // exactly the one the code was read from.
            const frame = copyFrame(video, frameCanvas)
            const codes = frame ? await read(frame) : []
            const now = Date.now()
            if (burst) {
              if (codes.some((c) => c.text === burst.text)) {
                const shot = shotOf(frame, video)
                if (shot.score > burst.best.score) burst.best = shot
              }
              if (now >= burst.until) await finish(burst, video)
            } else {
              for (const code of codes) {
                if (code.text === lastRef.current.text && now - lastRef.current.at < 2500) continue
                burst = { text: code.text, format: code.format, first: now, until: now + BURST_MS,
                  best: shotOf(frame, video) }
                setResult(null)
                setStatus('Hold steady…')
                break
              }
            }
          } catch (e) {
            console.warn('scan failed', e)
          } finally {
            busy = false
          }
          if (!cancelled && !stopped) timer = setTimeout(tick, burst ? BURST_EVERY_MS : SCAN_EVERY_MS)
        }
        tick()
      } catch (e) {
        console.warn('camera', e)
        setStatus('The camera could not start. Allow the camera for this site, or type the number.')
      }
    }
    start()
    return () => {
      cancelled = true
      clearTimeout(timer)
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
  }, [whole])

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
