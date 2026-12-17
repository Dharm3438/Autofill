import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { X, RefreshCw, RotateCcw, Check, Flashlight, Zap } from 'lucide-react'

// Full-screen camera for the installation photo (rear camera first). What the
// screen shows is what is kept: the video fills the screen (edges cut) and the
// capture takes that same visible part. After the shot: Retake / Use photo.
// The photo comes back as a JPEG File, at most 1600 px and under ~280 KB; the
// server turns it into a one-page PDF under 300 KB.
//
// Where the browser has no live camera (or it is refused), the phone's own
// camera app opens through a file input instead, and its photo is used.
//
// Night work: where the phone lets the browser switch its light on (Android
// Chrome: the track's `torch`), a Light button keeps it on while aiming. Where
// it can't (iPhone, some phones), a Flash button opens the phone's own camera
// app instead, which has its flash.

const MAX_PX = 1600
const MAX_BYTES = 280 * 1024

function visiblePart(video) {
  const vw = video.videoWidth, vh = video.videoHeight
  const r = video.getBoundingClientRect()
  const scale = Math.max(r.width / vw, r.height / vh)
  const sw = Math.min(vw, r.width / scale), sh = Math.min(vh, r.height / scale)
  const sx = (vw - sw) / 2, sy = (vh - sh) / 2
  const k = Math.min(1, MAX_PX / Math.max(sw, sh))
  const c = document.createElement('canvas')
  c.width = Math.round(sw * k)
  c.height = Math.round(sh * k)
  c.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, c.width, c.height)
  return c
}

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
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const fallbackRef = useRef(null)
  const [facing, setFacing] = useState('environment')
  const [status, setStatus] = useState('Starting camera…')
  const [shot, setShot] = useState(null)   // { url, canvas }
  const [torch, setTorch] = useState(false)
  const [torchAvailable, setTorchAvailable] = useState(false)

  function stop() {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
  }

  useEffect(() => {
    let live = true
    async function start() {
      stop()
      setStatus('Starting camera…')
      setTorch(false)
      setTorchAvailable(false)
      if (!navigator.mediaDevices?.getUserMedia) {
        fallbackRef.current?.click()
        return
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1920 } }, audio: false,
        })
        if (!live) { stream.getTracks().forEach((t) => t.stop()); return }
        streamRef.current = stream
        const caps = stream.getVideoTracks()[0]?.getCapabilities?.() || {}
        setTorchAvailable(Boolean(caps.torch))
        videoRef.current.srcObject = stream
        await videoRef.current.play().catch(() => {})
        setStatus('')
      } catch {
        if (live) {
          setStatus('The camera could not be opened. Allow camera access, or pick a photo instead.')
          fallbackRef.current?.click()
        }
      }
    }
    start()
    return () => { live = false; stop() }
  }, [facing])

  useEffect(() => {
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => { document.body.style.overflow = prev; window.removeEventListener('keydown', onKey) }
  }, [onClose])

  function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    const next = !torch
    track.applyConstraints({ advanced: [{ torch: next }] }).then(() => setTorch(next)).catch(() => {})
  }

  function capture() {
    const video = videoRef.current
    if (!video?.videoWidth) return
    const canvas = visiblePart(video)
    setShot({ url: canvas.toDataURL('image/jpeg', 0.8), canvas })
  }

  async function use() {
    const file = await canvasToJpegFile(shot.canvas)
    stop()
    onCapture(file, { fallback: false })
  }

  return createPortal(
    <div className="fixed inset-0 z-[100] bg-black flex flex-col select-none" role="dialog" aria-label="Camera">
      <div className="relative flex-1 overflow-hidden">
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          className={`absolute inset-0 w-full h-full object-cover ${shot ? 'invisible' : ''}`}
        />
        {shot && <img src={shot.url} alt="Photo taken" className="absolute inset-0 w-full h-full object-contain bg-black" />}
        {status && !shot && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-gray-300">{status}</div>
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
          <button type="button" onClick={use} className="flex-1 max-w-[200px] inline-flex items-center justify-center gap-2 rounded-xl bg-white py-3 font-bold text-[#1a3a2a]">
            <Check className="w-4 h-4" /> Use photo
          </button>
        </div>
      ) : (
        <div className="flex items-center justify-around px-5 py-5 bg-black">
          <button
            type="button"
            title="Switch camera"
            onClick={() => setFacing((f) => (f === 'user' ? 'environment' : 'user'))}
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
