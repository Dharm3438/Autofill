import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  AlertTriangle, Camera, CheckCircle2, ChevronLeft, ChevronRight, CloudOff, Image as ImageIcon, Loader2, Lock,
  Construction, Copy, Layers, MapPin, Paintbrush, Phone, RotateCcw, ScanLine, Send, Share2, SolarPanel, Trash2, UploadCloud, Zap,
} from 'lucide-react'
import { openSite, sendSitePart, siteUploadUrls } from '../api/site'
import BarcodeScanner from '../components/site/BarcodeScanner'
import FullScreenCamera from '../components/FullScreenCamera'
import PhotoViewer from '../components/site/PhotoViewer'
import { cleanSerial, serialProblem, shapeWarning } from '../utils/barcodeScan'
import { readExifGps } from '../utils/exifGps'
import { makeGeoPhoto, placeOf, startLocating } from '../utils/geoStamp'
import { shrinkPhoto } from '../utils/shrinkImage'
import { openWhatsApp } from '../utils/share'
import { useBackClose } from '../utils/backClose'
import {
  canShareFiles, copyText, isIOS, loadSharePhotos, MAX_FILES_PER_SHARE, sentParts, shareMessage,
} from '../utils/siteShare'
import {
  clearDraft, deviceKey, loadDraft, saveDraft,
} from '../utils/siteStore'

// The worker's page for one customer: /site/<token>, no login (backend
// routers/site.py). The link is the worker's own (their name shows, fixed;
// old shared links no longer open), made when the office tapped Send on the
// Today page, and it shows only the jobs given to this worker (`info.scope`):
// Structure, Cement grouting, Colour (photos only, no geo-tag), Panels
// (serials + geo-tagged customer installation photo) and Wiring & inverter
// (the Inverter section, serial + photo, and the Wiring section, optional
// photos; only the sections that are theirs).
// Everything is kept on the phone first (utils/siteStore.js) and photos go
// straight to R2, so a weak signal or a sleeping server loses nothing: Send
// keeps retrying until the office has it.
//
// Speed: a photo is shrunk the moment it is taken and starts uploading in the
// background straight away (a few at a time), while the worker carries on.
// By the time they tap Send most photos are already in R2, so Send is mostly
// one small JSON request.

const PART_INFO = {
  structure: { title: 'Structure', sub: 'Two photos of the finished structure (whole structure, base / legs), plus up to 2 more' },
  grouting: { title: 'Cement grouting', sub: 'A photo of the grouting on the legs, plus up to 2 more' },
  painting: { title: 'Colour', sub: 'A photo of the painted structure, plus up to 2 more' },
  panels: { title: 'Panel installation', sub: 'Panel serial numbers + customer installation photo (with location)' },
  wiring: { title: 'Wiring', sub: 'Generation meter, ACDB + DCDB, earthing photos (optional)' },
  inverter: { title: 'Inverter', sub: 'Inverter serial number + inverter photo' },
}
const WI = 'wiring_inverter'   // the card / screen holding the Inverter and Wiring sections
const WIRING_SLOTS = [
  ['gen_meter', 'Generation meter'], ['acdb_dcdb', 'ACDB + DCDB (one photo)'], ['earthing', 'Earthing'],
  ['other_1', 'Other photo 1'], ['other_2', 'Other photo 2'],
]
const RETRY_MS = 15000
const BG_DELAY_MS = 1200    // background upload starts this long after the last change
const BG_RETRY_MS = 20000
const UPLOADS_AT_ONCE = 4
// Every part, in page order; a link shows only its worker's (`info.scope`).
const PARTS = ['structure', 'grouting', 'painting', 'panels', 'inverter', 'wiring']
const OLD_SCOPE = ['panels', 'inverter', 'wiring']   // a page cached before scopes
const PHOTO_PARTS = ['structure', 'grouting', 'painting']
// Photo-only parts: names of the required photos (photo_1 …) and the extras.
const PHOTO_SLOT_NAMES = {
  structure: ['Whole structure', 'Base / legs'],
  grouting: ['Grouting on the legs'],
  painting: ['Painted structure'],
}
const EXTRA_SLOTS = ['extra_1', 'extra_2']
const photoSlots = (part) => [...PHOTO_SLOT_NAMES[part].map((_, i) => `photo_${i + 1}`), ...EXTRA_SLOTS]
const cacheKey = (token) => `site.cache.${token}`

// ── look ─────────────────────────────────────────────────────────────────────
// The same look as the customer's signing page (public/signing.html): green
// header, serif titles, soft cards, pills. Always light, whatever night mode
// the admin app (or the phone) is in.

const CARD = 'bg-white rounded-xl border border-[#dddbd8] shadow-[0_2px_12px_rgba(0,0,0,0.07),0_1px_3px_rgba(0,0,0,0.05)]'
const BTN = 'flex items-center justify-center gap-2 rounded-xl font-semibold transition-colors active:scale-[0.99]'
const BTN_PRIMARY = `${BTN} bg-[#1a3a2a] hover:bg-[#2d6647] text-white shadow-[0_2px_8px_rgba(26,58,42,0.25)]`
const BTN_SECONDARY = `${BTN} bg-white border border-[#dddbd8] text-[#0f1117] hover:border-[#2d6647]`
const BTN_DANGER = `${BTN} text-[#c0392b] hover:bg-[#fde8e6]`
const EYEBROW = 'text-[0.7rem] font-semibold uppercase tracking-[0.12em] text-[#2d6647]'
const SERIF = { fontFamily: "'DM Serif Display', Georgia, serif" }
const FONTS_URL = 'https://fonts.googleapis.com/css2?family=DM+Serif+Display&family=DM+Sans:wght@400;500;600;700&display=swap'

function useSiteFonts() {
  useEffect(() => {
    if (document.querySelector(`link[href="${FONTS_URL}"]`)) return
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = FONTS_URL
    document.head.appendChild(link)
  }, [])
}

const PILL_TONES = {
  idle: 'bg-[#eeecea] text-[#5a5f72]',
  done: 'bg-[#e6f4ed] text-[#2d6647]',
  busy: 'bg-amber-100 text-amber-800',
  locked: 'bg-[#eeecea] text-[#5a5f72]',
  error: 'bg-[#fde8e6] text-[#c0392b]',
}

function Pill({ tone = 'idle', icon: Icon, children }) {
  return (
    <span className={`inline-flex items-center gap-1 shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-[0.68rem] font-semibold uppercase tracking-[0.06em] ${PILL_TONES[tone]}`}>
      {Icon && <Icon className={`w-3 h-3 ${tone === 'busy' ? 'animate-pulse' : ''}`} />}{children}
    </span>
  )
}

function IconTile({ icon, tone = 'dark', className = '' }) {
  const Glyph = icon
  const look = tone === 'dark' ? 'bg-[#1a3a2a] text-white' : 'bg-[#eeecea] text-[#5a5f72]'
  return (
    <div className={`w-10 h-10 rounded-[10px] flex items-center justify-center shrink-0 ${look} ${className}`}>
      <Glyph className="w-5 h-5" strokeWidth={2} />
    </div>
  )
}

function Heading({ eyebrow, title, sub }) {
  return (
    <div className="mb-5">
      {eyebrow && <div className={`${EYEBROW} mb-1.5`}>{eyebrow}</div>}
      <h1 style={SERIF} className="text-[1.75rem] leading-tight text-[#0f1117] break-words">{title}</h1>
      {sub && <p className="text-[0.92rem] text-[#5a5f72] leading-relaxed mt-1.5">{sub}</p>}
    </div>
  )
}

function Required() {
  return <span className="text-[#c0392b]">*</span>
}

// A photo as it is: always the whole picture (never cut to fill the box, so a
// worker never thinks the photo was cut and takes it again), on a dark
// background. A tap opens it full screen, with zoom.
function Thumb({ photo, className = '', label = 'Photo' }) {
  const blobUrl = useMemo(() => (photo?.blob ? URL.createObjectURL(photo.blob) : null), [photo])
  useEffect(() => () => { if (blobUrl) URL.revokeObjectURL(blobUrl) }, [blobUrl])
  const [big, setBig] = useState(false)
  const url = blobUrl || photo?.url || null
  if (!url) return null
  return (
    <>
      <button type="button" onClick={(e) => { e.stopPropagation(); setBig(true) }} aria-label={`Open ${label}`}
        className={`block overflow-hidden rounded-lg bg-[#1f2420] ${className}`}>
        <img src={url} alt="" className="w-full h-full object-contain" />
      </button>
      {big && <PhotoViewer items={[{ key: 'photo', url, label }]} onClose={() => setBig(false)} simple />}
    </>
  )
}

function PhotoButtons({ onPhoto, camera = true, title, again = false }) {
  const fileRef = useRef(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className="flex gap-2">
        {camera && (
          <button type="button" onClick={() => setOpen(true)} className={`${BTN_PRIMARY} flex-1 py-2.5 text-sm`}>
            {again ? <RotateCcw className="w-4 h-4" /> : <Camera className="w-4 h-4" />} {again ? 'Retake' : 'Camera'}
          </button>
        )}
        <button type="button" onClick={() => fileRef.current?.click()} className={`${BTN_SECONDARY} flex-1 py-2.5 text-sm`}>
          <ImageIcon className="w-4 h-4" /> Gallery
        </button>
        <input ref={fileRef} type="file" accept="image/*" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onPhoto(f, 'gallery') }} />
      </div>
      {open && (
        <FullScreenCamera title={title} onClose={() => setOpen(false)}
          onCapture={(file) => { setOpen(false); onPhoto(file, 'camera') }} />
      )}
    </>
  )
}

// A dashed "add a photo" area, like the signing page's upload boxes.
function EmptyPhoto({ text, children }) {
  return (
    <div className="rounded-xl border-2 border-dashed border-[#dddbd8] bg-[#fbfbfa] px-4 py-5 text-center">
      <div className="w-11 h-11 rounded-xl bg-[#eeecea] flex items-center justify-center mx-auto mb-2">
        <Camera className="w-5 h-5 text-[#5a5f72]" />
      </div>
      <div className="text-xs text-[#9399aa] mb-3">{text}</div>
      {children}
    </div>
  )
}

function PhotoSlot({ label, hint, required, photo, onPhoto, onRemove, readOnly, compact = false, children }) {
  return (
    <div className={`${CARD} p-4`}>
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="font-semibold text-[0.95rem] text-[#0f1117]">{label} {required && <Required />}</div>
        {photo && <UploadMark photo={photo} />}
      </div>
      {hint && <div className="text-xs text-[#5a5f72] mb-3">{hint}</div>}
      {!hint && <div className="mb-2" />}
      {children}
      {photo ? (
        <>
          <Thumb photo={photo} label={label} className="w-full h-64 mb-3" />
          {!readOnly && (
            <div className="flex gap-2">
              <div className="flex-1"><PhotoButtons onPhoto={onPhoto} title={label} again /></div>
              <button type="button" onClick={onRemove} className={`${BTN_DANGER} px-3 text-sm`} aria-label="Remove photo">
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          )}
        </>
      ) : readOnly ? (
        <div className="text-sm text-[#9399aa]">No photo</div>
      ) : compact ? (
        <PhotoButtons onPhoto={onPhoto} title={label} />
      ) : (
        <EmptyPhoto text="Take it with the camera, or pick one from the gallery">
          <PhotoButtons onPhoto={onPhoto} title={label} />
        </EmptyPhoto>
      )}
    </div>
  )
}

// Photos uploading right now (by their `at`), for the marks.
const InFlight = createContext(new Set())

function UploadMark({ photo }) {
  const inFlight = useContext(InFlight)
  if (photo.uploaded) return <Pill tone="done" icon={CheckCircle2}>Uploaded</Pill>
  if (inFlight.has(photo.at)) return <Pill tone="busy" icon={UploadCloud}>Uploading</Pill>
  return <Pill tone="busy" icon={UploadCloud}>On phone</Pill>
}

// Run fn over items, n at a time.
async function pool(items, n, fn) {
  const queue = [...items]
  await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift())
  }))
}

// ── drafts ───────────────────────────────────────────────────────────────────

function emptyDraft(part) {
  if (PHOTO_PARTS.includes(part)) return { photos: {} }
  if (part === 'panels') return { serials: [], count: null, photos: {} }
  if (part === 'wiring') return { photos: {}, labels: {} }
  return { serial: null, photos: {} }
}

// A part this phone sent before, as a draft to change and send again (its
// photos are already in R2: kept as uploaded, shown from their links).
function draftFromServer(part, sent) {
  const photos = Object.fromEntries(Object.entries(sent.photos || {}).map(([slot, url]) => [slot, { url, uploaded: true }]))
  if (part === 'panels') {
    return {
      serials: (sent.serials || []).map((s) => (s.how === 'photo' ? { how: 'photo', value: s.value || null } : { how: 'scan', value: s.value, format: s.format })),
      count: sent.panel_count || null,
      photos,
    }
  }
  if (part === 'wiring') return { photos, labels: sent.labels || {} }
  if (PHOTO_PARTS.includes(part)) return { photos }
  const s = sent.serial || null
  return { serial: s && (s.how === 'photo' ? { how: 'photo' } : { how: 'scan', value: s.value, format: s.format }), photos }
}

// When a photo was taken: the server ticks the part's steps on that day
// (the day the work was done, not the day it was sent).
//   camera  taken here (or a code scanned here): now
//   exif    from the gallery: the date inside the photo
//   file    from the gallery without one: the file's date (a guess)
async function takenOf(file, how) {
  if (how !== 'gallery') return { taken_at: new Date().toISOString(), taken_how: 'camera' }
  const exif = await readExifGps(file)   // before shrinking: that drops EXIF
  if (exif.taken_at) return { taken_at: exif.taken_at, taken_how: 'exif' }
  return { taken_at: new Date(file.lastModified || Date.now()).toISOString(), taken_how: 'file' }
}

async function prepPhoto(file, slot, how = 'camera') {
  const taken = await takenOf(file, how)
  // The installation photo keeps more detail (it becomes a document).
  const big = slot === 'installation'
  let out = await shrinkPhoto(file, big ? 1600 : 1280, big ? 0.8 : 0.72)
  if (out.size > (big ? 280 : 200) * 1024) out = await shrinkPhoto(out, big ? 1280 : 1024, 0.6)
  return { blob: out, uploaded: false, at: Date.now(), ...taken }
}

// What Send needs before it can go.
function missing(part, draft, slots) {
  if (PHOTO_PARTS.includes(part)) {
    return PHOTO_SLOT_NAMES[part].filter((_, i) => !draft.photos[`photo_${i + 1}`])
  }
  if (part === 'panels') {
    const empty = []
    for (let i = 0; i < slots; i++) if (!draft.serials[i]) empty.push(i + 1)
    const out = []
    if (empty.length) out.push(`Panel ${empty.slice(0, 5).join(', ')}${empty.length > 5 ? '…' : ''} not scanned`)
    if (!draft.photos.installation) out.push('Customer installation photo')
    return out
  }
  if (part === 'inverter') {
    // Serial and inverter photo are optional for now: either one is enough.
    if (draft.serial?.how === 'photo' && !draft.photos.label) return ['Photo of the inverter label']
    if (!draft.serial && !draft.photos.inverter) return ['Inverter serial or inverter photo']
    return []
  }
  return []
}

// {slot: {at, how}} for the photos this send carries that were taken on this
// phone (+ "serial": when the inverter code was scanned). Photos sent before
// keep the time the server stored for them.
function takenPayload(part, draft, slots) {
  const out = {}
  for (const slot of Object.keys(partPayload(part, draft, slots).photos || {})) {
    const p = draft.photos[slot]
    if (p?.taken_at) out[slot] = { at: p.taken_at, how: p.taken_how || 'file' }
  }
  if (part === 'inverter' && draft.serial?.how === 'scan' && draft.serial.at) {
    out.serial = { at: draft.serial.at, how: 'camera' }
  }
  return out
}

function payload(part, draft, slots) {
  return { ...partPayload(part, draft, slots), taken: takenPayload(part, draft, slots) }
}

function partPayload(part, draft, slots) {
  const photos = Object.fromEntries(Object.keys(draft.photos).map((s) => [s, true]))
  if (part === 'panels') {
    // Every panel's label picture goes: the photo of a label that wouldn't
    // scan, and the frame a scanned serial was read from (office cross-check).
    const panelPhotos = { installation: true }
    const serials = draft.serials.slice(0, slots).map((s, i) => {
      const slot = `label_${i + 1}`
      if (draft.photos[slot]) panelPhotos[slot] = true
      if (s.how === 'photo') { panelPhotos[slot] = true; return { how: 'photo' } }
      return { how: 'scan', value: s.value, format: s.format || null }
    })
    return { serials, photos: panelPhotos, panel_count: draft.count || null, geo: geoPayload(draft.photos.installation) }
  }
  if (PHOTO_PARTS.includes(part)) {
    const known = new Set(photoSlots(part))
    return { photos: Object.fromEntries(Object.keys(photos).filter((k) => known.has(k)).map((k) => [k, true])) }
  }
  if (part === 'wiring') {
    const known = new Set(WIRING_SLOTS.map(([slot]) => slot))
    for (const slot of Object.keys(photos)) if (!known.has(slot)) delete photos[slot]
    const labels = Object.fromEntries(Object.entries(draft.labels || {}).filter(([k, v]) => photos[k] && v))
    return { photos, labels }
  }
  // The label picture goes for a scanned serial too (the frame the code was read from), so the office can cross-check it.
  const p = { ...(draft.photos.label ? { label: true } : {}),
    ...(draft.photos.inverter ? { inverter: true } : {}) }
  return { serial: draft.serial?.how === 'photo' ? { how: 'photo' } : draft.serial, photos: p }
}

// Where the installation photo was taken, for the office (only for a photo
// taken here; a resend with the photo already sent keeps the stored one).
function geoPayload(photo) {
  const g = photo?.geo
  if (!g) return undefined
  const { pending, error, ...rest } = g   // eslint-disable-line no-unused-vars
  return g.lat != null ? rest : { ...rest, lat: null, lng: null, reason: error || 'No location' }
}

// The photos a send uses (unused ones, e.g. a label photo for a slot scanned
// later, are not uploaded).
function photosToSend(part, draft, slots) {
  return Object.keys(partPayload(part, draft, slots).photos || {})
}

// The Wiring & inverter screen has one Send for both sections: it sends each
// section that has something new on this phone and is complete. An inverter
// with only its serial or only its photo stays on the phone (and says what it
// still needs) while the wiring photos go.
const WI_PARTS = ['inverter', 'wiring']

function hasContent(part, draft) {
  if (!draft) return false
  if (part === 'inverter') return !!draft.serial || Object.keys(draft.photos || {}).length > 0
  return Object.keys(partPayload(part, draft, 0).photos).length > 0
}

function wiPlan(info, drafts) {
  const ready = []
  const waiting = []
  for (const p of WI_PARTS) {
    const sent = info.parts[p]
    if (info.locked?.[p]) continue                          // done / someone else's: look only
    if (sent && !sent.mine && !sent.owner_cleared) continue   // someone else's: read-only
    const d = drafts[p]
    if (!d?.changed || !hasContent(p, d)) continue
    const need = missing(p, d, 0)
    if (need.length) waiting.push(...need)
    else ready.push(p)
  }
  return { ready, waiting }
}

// ── page ─────────────────────────────────────────────────────────────────────

export default function SitePage() {
  const { token } = useParams()
  const device = useMemo(() => deviceKey(), [])
  const [info, setInfo] = useState(null)
  const [loadError, setLoadError] = useState(null)   // {status, message}
  const [offline, setOffline] = useState(false)
  const [part, setPart] = useState(null)
  const [drafts, setDrafts] = useState({})            // part -> draft
  const [sending, setSending] = useState({})          // part -> {state, message}
  const [inFlight, setInFlight] = useState(() => new Set())   // photo `at`s uploading now
  const [bgTick, setBgTick] = useState(0)             // bumps to retry background uploads
  const retryRef = useRef({})
  // The phone's Back from a part goes to the list of parts, not out of the link.
  useBackClose(!!part, () => setPart(null))
  // The drafts as of now (state lags a render): every change goes through
  // commit(), so uploads finishing in the background never undo each other.
  const draftsRef = useRef({})
  const urlCache = useRef({})                         // "part/slot" -> R2 upload link
  const uploads = useRef({})                          // "part/slot" -> {at, promise}
  const restamping = useRef(false)

  const load = useCallback(async () => {
    try {
      const { data } = await openSite(token, device)
      setInfo(data.data)
      setOffline(false)
      setLoadError(null)
      localStorage.setItem(cacheKey(token), JSON.stringify(data.data))
      return data.data
    } catch (e) {
      const status = e.response?.status
      if (status && status < 500) {
        setLoadError({ status, message: e.response?.data?.detail || 'This link is not valid' })
        return null
      }
      // No signal / server waking: work from the last copy on this phone.
      const cached = localStorage.getItem(cacheKey(token))
      if (cached) { setInfo(JSON.parse(cached)); setOffline(true) } else setLoadError({ status: 0, message: "Can't reach the server. Check the signal and try again." })
      return null
    }
  }, [token, device])

  useEffect(() => { load() }, [load])
  useEffect(() => { window.scrollTo(0, 0) }, [part])

  // Drafts saved on this phone (by customer, so a new link from the office
  // carries on with the same work).
  const customerId = info?.customer_id
  useEffect(() => {
    if (!customerId) return
    let cancelled = false
    ;(async () => {
      const out = {}
      for (const p of info.scope || OLD_SCOPE) {
        const saved = await loadDraft(customerId, p)
        const sent = info.parts[p]
        // A draft kept on the phone is unsent work (a sent one is cleared).
        if (saved) out[p] = { changed: true, ...saved }
        else if (sent?.mine) out[p] = draftFromServer(p, sent)
        else out[p] = emptyDraft(p)
      }
      if (!cancelled) { draftsRef.current = out; setDrafts(out) }
    })()
    return () => { cancelled = true }
    // only when the customer changes (not on every reload of `info`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId])

  // The link is one worker's: their name comes with it.
  const worker = info?.worker || null

  const commit = useCallback((p, next, save = true) => {
    draftsRef.current = { ...draftsRef.current, [p]: next }
    setDrafts(draftsRef.current)
    if (save && customerId) saveDraft(customerId, p, next)
  }, [customerId])

  const updateDraft = useCallback((p, fn) => {
    const next = fn(draftsRef.current[p] || emptyDraft(p))
    next.pending = false
    next.changed = true
    commit(p, next)
    setSending((s) => ({ ...s, [p]: null }))
  }, [commit])

  const slots = (draft) => draft?.count || info?.customer?.panels || Math.max(draft?.serials?.length || 0, 1)

  // ── photos to R2 (background and Send share this) ──
  const putPhoto = useCallback((p, slot) => {
    const photo = draftsRef.current[p]?.photos?.[slot]
    if (!photo?.blob || photo.uploaded) return Promise.resolve()
    const key = `${p}/${slot}`
    const running = uploads.current[key]
    if (running && running.at === photo.at) return running.promise
    const at = photo.at
    const promise = (async () => {
      setInFlight((f) => new Set(f).add(at))
      try {
        const res = await fetch(urlCache.current[key], {
          method: 'PUT', body: photo.blob, headers: { 'Content-Type': 'image/jpeg' },
        })
        if (!res.ok) {
          if (res.status === 403) delete urlCache.current[key]   // link expired: ask for a new one
          throw new Error(`upload ${res.status}`)
        }
        // Still the same photo (not retaken meanwhile)? Then it is in R2.
        const d = draftsRef.current[p]
        const now = d?.photos?.[slot]
        if (now && now.at === at && !now.uploaded) {
          commit(p, { ...d, photos: { ...d.photos, [slot]: { ...now, uploaded: true } } })
        }
      } finally {
        if (uploads.current[key]?.at === at) delete uploads.current[key]
        setInFlight((f) => { const n = new Set(f); n.delete(at); return n })
      }
    })()
    uploads.current[key] = { at, promise }
    return promise
  }, [commit])

  const uploadSlots = useCallback(async (p, list, onDone) => {
    const todo = list.filter((slot) => {
      const ph = draftsRef.current[p]?.photos?.[slot]
      return ph?.blob && !ph.uploaded
    })
    if (!todo.length) return
    const noLink = todo.filter((slot) => !urlCache.current[`${p}/${slot}`])
    if (noLink.length) {
      // One request for all the links (valid as long as the worker's link).
      const { data } = await siteUploadUrls(token, { device_key: device, part: p, slots: noLink })
      for (const [slot, url] of Object.entries(data.data.urls)) urlCache.current[`${p}/${slot}`] = url
    }
    let done = 0
    await pool(todo, UPLOADS_AT_ONCE, async (slot) => {
      await putPhoto(p, slot)
      done += 1
      onDone?.(done)
    })
  }, [token, device, putPhoto])

  // Installation photo taken without signal: add the address and map now.
  const restamp = useCallback(async () => {
    const d = draftsRef.current.panels
    const inst = d?.photos?.installation
    if (restamping.current || !inst || inst.uploaded || !inst.geo?.pending || !inst.raw) return
    restamping.current = true
    try {
      const again = await makeGeoPhoto(inst.raw, inst.geo, info?.customer?.name).catch(() => null)
      const now = draftsRef.current.panels
      if (again && !again.geo.pending && now?.photos?.installation?.at === inst.at) {
        commit('panels', { ...now, photos: { ...now.photos, installation: { ...inst, blob: again.blob, geo: again.geo, at: Date.now() } } })
      }
    } finally {
      restamping.current = false
    }
  }, [commit, info])

  // Background: a new photo starts uploading a moment after it is taken.
  useEffect(() => {
    if (!customerId || !info || !worker) return undefined
    const timer = setTimeout(async () => {
      let failed = false
      for (const p of info.scope || OLD_SCOPE) {
        const sent = info.parts[p]
        if (info.locked?.[p]) continue                             // look only
        if (sent && !sent.mine && !sent.owner_cleared) continue   // someone else's
        const d = draftsRef.current[p]
        if (!d?.changed || d.pending) continue                     // Send is on it
        if (p === 'panels') await restamp()
        const list = Object.entries(draftsRef.current[p]?.photos || {})
          .filter(([slot, ph]) => ph.blob && !ph.uploaded && !(slot === 'installation' && ph.geo?.pending))
          .map(([slot]) => slot)
        try {
          await uploadSlots(p, list)
        } catch {
          failed = true   // no signal / server asleep: Send (or the next try) does it
        }
      }
      if (failed) setTimeout(() => setBgTick((n) => n + 1), BG_RETRY_MS)
    }, BG_DELAY_MS)
    return () => clearTimeout(timer)
  }, [drafts, customerId, info, worker, bgTick, restamp, uploadSlots])

  // ── Send: whatever is not uploaded yet, then the part (retried until it goes) ──
  const trySend = useCallback(async (p) => {
    if (!draftsRef.current[p] || !customerId) return
    const set = (state, message = '') => setSending((s) => ({ ...s, [p]: { state, message } }))
    commit(p, { ...draftsRef.current[p], pending: true })
    try {
      if (p === 'panels') await restamp()
      let d = draftsRef.current[p]
      const n = p === 'panels' ? slots(d) : 0
      const need = photosToSend(p, d, n).filter((slot) => d.photos[slot] && !d.photos[slot].uploaded)
      if (need.length) {
        set('uploading', `Uploading photos 0/${need.length}`)
        await uploadSlots(p, need, (done) => set('uploading', `Uploading photos ${done}/${need.length}`))
        d = draftsRef.current[p]
        const left = photosToSend(p, d, n).filter((slot) => d.photos[slot] && !d.photos[slot].uploaded)
        if (left.length) throw new Error('photo retaken while uploading')
      }
      set('sending', 'Sending to office…')
      const { data } = await sendSitePart(token, p, { device_key: device, ...payload(p, d, n) })
      await clearDraft(customerId, p)
      const sent = data.data.part
      setInfo((i) => ({ ...i, parts: { ...i.parts, [p]: sent } }))
      commit(p, draftFromServer(p, sent), false)
      set('sent', 'Sent to office ✓')
      clearTimeout(retryRef.current[p])
    } catch (e) {
      const status = e.response?.status
      if (status && status < 500 && status !== 429 && status !== 408) {
        // Refused: the worker has to change something. Nothing is retried.
        commit(p, { ...draftsRef.current[p], pending: false })
        set('error', e.response?.data?.detail || 'Could not send')
        return
      }
      set('waiting', 'No signal or server busy. Saved on this phone, will try again by itself. Keep this page open.')
      clearTimeout(retryRef.current[p])
      retryRef.current[p] = setTimeout(() => trySendRef.current(p), RETRY_MS)
    }
  }, [customerId, token, device, info, commit, restamp, uploadSlots]) // eslint-disable-line react-hooks/exhaustive-deps
  const trySendRef = useRef(trySend)
  useEffect(() => { trySendRef.current = trySend }, [trySend])

  // A send left pending (page closed, no signal) carries on by itself.
  const resumed = useRef(false)
  useEffect(() => {
    if (resumed.current || !customerId || !worker || !Object.keys(drafts).length) return
    resumed.current = true
    for (const p of Object.keys(drafts)) if (drafts[p]?.pending) trySendRef.current(p)
  }, [drafts, customerId, worker])
  useEffect(() => {
    const again = () => {
      for (const [p, s] of Object.entries(sending)) if (s?.state === 'waiting') trySendRef.current(p)
      setBgTick((n) => n + 1)
    }
    window.addEventListener('online', again)
    return () => window.removeEventListener('online', again)
  }, [sending])

  // ── screens ──
  if (loadError) {
    return (
      <Shell>
        <div className={`${CARD} p-7 text-center mt-6`}>
          <div className="w-14 h-14 rounded-2xl bg-[#eeecea] flex items-center justify-center mx-auto mb-4">
            {loadError.status === 410 ? <Lock className="w-6 h-6 text-[#5a5f72]" /> : <CloudOff className="w-6 h-6 text-[#5a5f72]" />}
          </div>
          <div style={SERIF} className="text-2xl text-[#0f1117] mb-1.5">{loadError.status === 410 ? 'Link closed' : 'Cannot open this link'}</div>
          <div className="text-sm text-[#5a5f72] mb-5 leading-relaxed">{loadError.message}</div>
          {!loadError.status && <button type="button" className={`${BTN_PRIMARY} w-full py-3`} onClick={load}><RotateCcw className="w-4 h-4" /> Try again</button>}
        </div>
      </Shell>
    )
  }
  if (!info) {
    return (
      <Shell>
        <div className={`${CARD} p-7 text-center mt-6`}>
          <Loader2 className="w-8 h-8 animate-spin text-[#2d6647] mx-auto mb-4" />
          <div style={SERIF} className="text-2xl text-[#0f1117] mb-1.5">Opening your job…</div>
          <div className="text-sm text-[#5a5f72]">The server may take up to a minute to wake up.</div>
        </div>
      </Shell>
    )
  }

  const c = info.customer
  const scope = PARTS.filter((p) => (info.scope || OLD_SCOPE).includes(p))
  const has = (p) => scope.includes(p)
  const STEP_LABEL = { structure: 'Structure', grouting: 'Grouting', painting: 'Colour', panels: 'Panels', inverter: 'Inverter', wiring: 'Wiring' }
  const steps = scope.map((p) => ({ key: p, label: STEP_LABEL[p], sent: !!info.parts[p] || info.locked?.[p]?.why === 'done' }))
  const wiParts = WI_PARTS.filter(has)

  const locked = info.locked || {}
  const stateOf = (p) => partState(info.parts[p], drafts[p], sending[p], locked[p], worker)
  const section = (p, bar = true) => {
    const sent = info.parts[p]
    if (locked[p]) return <LockedPart part={p} sent={sent} lock={locked[p]} worker={worker} />
    if (sent && !sent.mine && !sent.owner_cleared) return <ReadOnlyPart part={p} sent={sent} />
    return (
      <PartEditor part={p} info={info} draft={drafts[p] || emptyDraft(p)} slots={slots(drafts[p])} bar={bar}
        update={(fn) => updateDraft(p, fn)} status={sending[p]} onSend={() => trySend(p)} />
    )
  }

  if (part) {
    const back = () => setPart(null)
    if (part === WI) {
      const both = wiParts.length === 2
      return (
        <InFlight.Provider value={inFlight}>
        <Shell offline={offline} onBack={back} steps={steps} active={wiParts}>
          <Heading eyebrow={both ? 'Wiring & inverter' : PART_INFO[wiParts[0]].title} title={c.name}
            sub={both ? 'Fill in whatever is done and tap Send once: the inverter when it is up, the wiring photos you have.'
              : has('inverter') ? 'Fill this when the inverter is installed. Serial and photo are optional: send what you have.'
                : 'Add the wiring photos you have. Sending them marks the wiring work done.'} />
          {has('inverter') && (
            <>
              {both && <SectionTitle n={1} title="Inverter" sub={locked.inverter ? null : 'Fill this when the inverter is installed. Serial and photo are optional: send what you have.'} state={stateOf('inverter')} />}
              {section('inverter', false)}
            </>
          )}
          {both && <div className="h-8" />}
          {has('wiring') && (
            <>
              {both && <SectionTitle n={2} title="Wiring" sub={locked.wiring ? null : 'Add the wiring photos you have. Sending them marks the wiring work done.'} state={stateOf('wiring')} />}
              {section('wiring', false)}
            </>
          )}
          {wiParts.some((p) => !locked[p]) && <WiSendBar plan={wiPlan(info, drafts)} open={wiParts.filter((p) => !locked[p])} drafts={drafts} statuses={sending}
            onSend={() => Promise.all(wiPlan(info, drafts).ready.map((p) => trySend(p)))} />}
        </Shell>
        </InFlight.Provider>
      )
    }
    return (
      <InFlight.Provider value={inFlight}>
        <Shell offline={offline} onBack={back} steps={steps} active={[part]}>
          <Heading eyebrow={PART_INFO[part].title} title={c.name} sub={PART_INFO[part].sub} />
          {section(part)}
        </Shell>
      </InFlight.Provider>
    )
  }

  const place = [c.address, c.city].filter(Boolean).join(', ')
  const doneCount = steps.filter((s) => s.sent).length
  return (
    <Shell offline={offline} steps={steps}>
      <Heading eyebrow={scope.length ? `Site work · ${doneCount} of ${scope.length} sent` : 'Site work'} title={c.name}
        sub="Send the photos of your work from here. Everything stays on this phone until the office has it." />

      <div className={`${CARD} p-4 mb-4`}>
        <div className="grid grid-cols-2 gap-2.5">
          <InfoField label="Site address" wide>
            {place || '—'}
          </InfoField>
          <InfoField label="Phone">
            {c.phone ? <a href={`tel:${c.phone}`} className="inline-flex items-center gap-1.5 text-[#2d6647]"><Phone className="w-3.5 h-3.5" />{c.phone}</a> : '—'}
          </InfoField>
          <InfoField label="System">{c.kw ? `${c.kw} kW` : '—'}</InfoField>
          <InfoField label="Panels">
            {[c.panels && `${c.panels} ×`, c.panel_company, c.panel_watt && `${c.panel_watt} W`].filter(Boolean).join(' ') || '—'}
          </InfoField>
          <InfoField label="Inverter">
            {[c.inverter_make, c.inverter_capacity && `${c.inverter_capacity} kW`].filter(Boolean).join(' · ') || '—'}
          </InfoField>
        </div>
      </div>

      <div className={`${CARD} px-4 py-3 mb-6 flex items-center gap-3`}>
        <Avatar name={worker} />
        <div className="flex-1 min-w-0">
          <div className="text-[0.68rem] font-semibold uppercase tracking-[0.08em] text-[#9399aa]">Working as</div>
          <div className="font-semibold text-[#0f1117] truncate">{worker}</div>
        </div>
      </div>

      <div className={`${EYEBROW} mb-2.5`}>Your work for this customer</div>
      {!scope.length ? (
        <div className={`${CARD} p-5 text-center`}>
          <div className="font-semibold text-[#0f1117] mb-1">Nothing to send here right now</div>
          <div className="text-sm text-[#5a5f72]">This job is done or was given to someone else. Ask the office.</div>
        </div>
      ) : (
        <div className="space-y-3">
          {PHOTO_PARTS.filter(has).map((p) => (
            <PartCard key={p} icon={p === 'structure' ? Construction : p === 'grouting' ? Layers : Paintbrush} title={PART_INFO[p].title} sub={PART_INFO[p].sub}
              onOpen={() => setPart(p)} rows={[[null, stateOf(p)]]} />
          ))}
          {has('panels') && (
            <PartCard icon={SolarPanel} title={PART_INFO.panels.title} sub={PART_INFO.panels.sub} onOpen={() => setPart('panels')}
              rows={[[null, stateOf('panels')]]} />
          )}
          {wiParts.length === 2 && (
            <PartCard icon={Zap} title="Wiring & inverter" sub="Inverter serial + photo when installed, and the wiring photos" onOpen={() => setPart(WI)}
              rows={[['Inverter', stateOf('inverter')],
                ['Wiring', stateOf('wiring')]]} />
          )}
          {wiParts.length === 1 && (
            <PartCard icon={Zap} title={PART_INFO[wiParts[0]].title}
              sub={wiParts[0] === 'inverter' ? 'Inverter serial + photo when installed' : 'Generation meter, ACDB + DCDB, earthing photos'}
              onOpen={() => setPart(WI)} rows={[[null, stateOf(wiParts[0])]]} />
          )}
        </div>
      )}

      {sentParts(info).length > 0 && (
        // Keyed on what was sent, so a new send starts it afresh (photos fetched again).
        <ShareCard key={sentParts(info).map((p) => `${p}:${info.parts[p].sent_at}`).join('|')} info={info} />
      )}

      <div className="text-xs text-[#9399aa] text-center mt-8 flex items-center justify-center gap-1.5">
        <Lock className="w-3.5 h-3.5" />
        Your own link · open until {new Date(info.expires_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}
      </div>
    </Shell>
  )
}

// "Share on WhatsApp": every photo sent from this link + the customer's
// details and serials (utils/siteShare.js). The worker picks the group or
// chat in the phone's share menu. Photos are fetched on the tap (no data used
// until then); if that took too long for the browser to still allow the share
// menu, the button turns into "Share now" for a second tap. More than 10
// photos go in batches of 10 (Chrome's limit), the message with the first.
// On iPhone the photos go alone and "Send the message" follows.
function ShareCard({ info }) {
  const [state, setState] = useState({ step: 'idle' })   // idle | loading | ready | more | message | done | error
  const files = useRef(null)
  const next = useRef(0)   // index of the next photo to share
  const ios = isIOS()

  const text = shareMessage(info)
  const shareBatch = async () => {
    const all = files.current
    const from = next.current
    const batch = all.slice(from, from + MAX_FILES_PER_SHARE)
    const withText = from === 0 && !ios
    copyText(text)   // in case WhatsApp drops the caption: long-press → Paste
    try {
      await navigator.share(withText ? { files: batch, text } : { files: batch })
      next.current = from + batch.length
      if (next.current < all.length) setState({ step: 'more', from: next.current, total: all.length })
      else setState({ step: ios ? 'message' : 'done' })
    } catch (e) {
      const again = { step: from ? 'more' : 'ready', from, total: all.length }
      if (e?.name === 'AbortError') setState(again)
      else if (e?.name === 'NotAllowedError') setState({ ...again, note: 'Photos are ready. Tap the button again.' })
      else setState({ step: 'error', note: `Could not open the share menu (${e?.message || e?.name || 'error'}). Try again.` })
    }
  }
  const onShare = async () => {
    if (files.current) return shareBatch()
    setState({ step: 'loading' })
    const { files: got, failed, reason } = await loadSharePhotos(info)
    if (!got.length) {
      setState({ step: 'error', note: `Could not get the photos (${reason || 'no signal?'}). Reload the page and try again, or use Copy message only.` })
      return
    }
    if (!canShareFiles(got.slice(0, MAX_FILES_PER_SHARE))) {
      setState({ step: 'error', note: "This browser can't share photos. Open this link in Chrome on the phone, or use Copy message only." })
      return
    }
    files.current = got
    next.current = 0
    if (failed) setState({ step: 'loading', note: `${failed} photo${failed > 1 ? 's' : ''} could not be loaded and will be left out (${reason}).` })
    await shareBatch()
  }

  const busy = state.step === 'loading'
  const label = busy ? 'Getting photos…'
    : state.step === 'ready' ? 'Share now'
      : state.step === 'more' ? `Share next photos (${state.from + 1}–${Math.min(state.from + MAX_FILES_PER_SHARE, state.total)} of ${state.total})`
        : 'Share photos + details'
  return (
    <div className={`${CARD} p-4 mt-6`}>
      <div className="flex items-start gap-3 mb-3">
        <IconTile icon={Share2} tone="light" />
        <div className="min-w-0">
          <div className="font-semibold text-[#0f1117]">Share on WhatsApp</div>
          <div className="text-sm text-[#5a5f72] leading-snug">
            All photos sent from here, with the customer's details and serial numbers. Pick the group or chat in the next screen.
          </div>
        </div>
      </div>
      {state.step === 'message' ? (
        <button type="button" onClick={() => { openWhatsApp('', text); setState({ step: 'done' }) }} className={`${BTN_PRIMARY} w-full py-3`}>
          <Send className="w-4 h-4" /> Now send the message (pick the same chat)
        </button>
      ) : (
        <button type="button" disabled={busy} onClick={onShare} className={`${BTN_PRIMARY} w-full py-3 disabled:opacity-60`}>
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Share2 className="w-4 h-4" />} {label}
        </button>
      )}
      <button type="button" className={`${BTN_SECONDARY} w-full py-2.5 mt-2 text-sm`}
        onClick={async () => {
          const ok = await copyText(text)
          setState((s) => ({ ...s, note: ok ? 'Message copied. Paste it in any chat.' : 'Could not copy on this phone.' }))
        }}>
        <Copy className="w-4 h-4" /> Copy message only
      </button>
      {state.note && <div className={`text-xs mt-2 ${state.step === 'error' ? 'text-[#c0392b]' : 'text-[#5a5f72]'}`}>{state.note}</div>}
      {state.step === 'more' && <div className="text-xs mt-2 text-[#5a5f72]">WhatsApp takes 10 photos at a time. Tap again for the rest and pick the same chat.</div>}
      {state.step === 'done' && <div className="text-xs mt-2 text-[#2d6647]">Shared. If the message didn't come with the photos, long-press in the chat and Paste: it is copied.</div>}
    </div>
  )
}

function Shell({ children, offline, onBack, steps, active = [] }) {
  useSiteFonts()
  return (
    <div className="min-h-screen bg-[#f7f7f5] text-[#0f1117] [color-scheme:light]" style={{ fontFamily: "'DM Sans', system-ui, sans-serif" }}>
      <header className="sticky top-0 z-30 bg-[#1a3a2a] shadow-[0_2px_16px_rgba(0,0,0,0.18)]">
        <div className="max-w-xl mx-auto px-4 h-14 flex items-center justify-between gap-3">
          {onBack ? (
            <button type="button" onClick={onBack} className="flex items-center gap-1 -ml-1.5 pl-1 pr-2.5 py-1.5 rounded-lg text-white/90 hover:bg-white/10 text-sm font-medium">
              <ChevronLeft className="w-5 h-5" /> Back
            </button>
          ) : (
            <div style={SERIF} className="text-white text-xl tracking-[0.01em]">Rajlaxmi Agency</div>
          )}
          <span className="rounded-full border border-white/20 bg-white/15 px-3 py-1 text-[0.7rem] font-medium uppercase tracking-[0.08em] text-white/85">
            Site work
          </span>
        </div>
        {steps && <Steps steps={steps} active={active} />}
      </header>
      <div className="max-w-xl mx-auto px-4 pt-6 pb-48">
        {offline && (
          <div className="mb-4 rounded-xl border border-amber-200 bg-amber-50 text-amber-900 text-sm px-3.5 py-2.5 flex items-start gap-2">
            <CloudOff className="w-4 h-4 mt-0.5 shrink-0" />
            <span>No signal — working from this phone. Everything is saved and will be sent.</span>
          </div>
        )}
        {children}
      </div>
    </div>
  )
}

// The signing page's progress dots: green = sent, white = the screen you are on.
function Steps({ steps, active }) {
  return (
    <div className="max-w-xl mx-auto px-6 pb-4">
      <div className="flex items-start">
        {steps.map((s, i) => {
          const on = active.includes(s.key)
          const dot = s.sent
            ? 'bg-[#4CAF7D] border-[#4CAF7D] text-white'
            : on ? 'bg-white border-white text-[#1a3a2a]' : 'bg-white/15 border-white/30 text-white/60'
          return (
            <div key={s.key} className="flex-1 flex flex-col items-center relative">
              {i < steps.length - 1 && (
                <div className={`absolute top-[13px] left-1/2 w-full h-0.5 ${s.sent ? 'bg-[#4CAF7D]' : 'bg-white/20'}`} />
              )}
              <div className={`relative z-[1] w-7 h-7 rounded-full border-2 flex items-center justify-center text-[0.7rem] font-semibold ${dot}`}>
                {s.sent ? <CheckCircle2 className="w-4 h-4" /> : i + 1}
              </div>
              <div className={`mt-1.5 text-[0.65rem] font-medium uppercase tracking-[0.05em] ${s.sent || on ? 'text-white/90' : 'text-white/50'}`}>{s.label}</div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

function Avatar({ name, small = false }) {
  const letter = (name || '?').trim().charAt(0).toUpperCase()
  return (
    <div className={`${small ? 'w-7 h-7 text-xs' : 'w-10 h-10 text-base'} rounded-full bg-[#1a3a2a] text-white font-semibold flex items-center justify-center shrink-0`}>
      {letter}
    </div>
  )
}

function InfoField({ label, wide = false, children }) {
  return (
    <div className={`rounded-lg border border-[#dddbd8] bg-[#f7f7f5] px-3 py-2.5 ${wide ? 'col-span-2' : ''}`}>
      <div className="text-[0.66rem] font-semibold uppercase tracking-[0.08em] text-[#9399aa] mb-0.5">{label}</div>
      <div className="text-[0.88rem] font-medium text-[#0f1117] break-words">{children}</div>
    </div>
  )
}

function SectionTitle({ n, title, sub, state }) {
  return (
    <div className="flex items-start gap-3 mb-3">
      <div className="w-7 h-7 rounded-full bg-[#1a3a2a] text-white text-xs font-semibold flex items-center justify-center shrink-0 mt-0.5">{n}</div>
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <h2 style={SERIF} className="text-xl text-[#0f1117]">{title}</h2>
          {state}
        </div>
        {sub && <div className="text-sm text-[#5a5f72]">{sub}</div>}
      </div>
    </div>
  )
}

const shortDay = (iso) => new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })

function partState(sent, draft, status, lock, worker) {
  if (status?.state === 'waiting' || status?.state === 'uploading' || status?.state === 'sending' || draft?.pending) {
    return <Pill tone="busy" icon={UploadCloud}>Sending</Pill>
  }
  if (lock?.why === 'given') return <Pill tone="locked" icon={Lock}>Given to {lock.to}</Pill>
  if (lock?.why === 'done') return <Pill tone="done" icon={CheckCircle2}>Done</Pill>
  if (lock && sent) {
    return <Pill tone="done" icon={CheckCircle2}>{sent.worker && sent.worker !== worker ? `Sent by ${sent.worker}` : `Sent ${shortDay(sent.sent_at)}`}</Pill>
  }
  if (sent && !sent.mine && !sent.owner_cleared) {
    return <Pill tone="locked" icon={Lock}>Sent by {sent.worker}</Pill>
  }
  if (sent) {
    return <Pill tone="done" icon={CheckCircle2}>Sent {new Date(sent.sent_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}</Pill>
  }
  return <Pill>Not sent</Pill>
}

// rows: [[label or null, state]]; a single unlabeled row sits beside the title.
function PartCard({ icon, title, sub, rows, onOpen }) {
  const single = rows.length === 1 && !rows[0][0]
  return (
    <button type="button" onClick={onOpen}
      className={`${CARD} w-full text-left p-4 flex items-start gap-3.5 transition-colors hover:border-[#2d6647] active:bg-[#fbfbfa]`}>
      <IconTile icon={icon} />
      <div className="flex-1 min-w-0">
        <div className="flex items-center justify-between gap-2">
          <div className="font-semibold text-[#0f1117]">{title}</div>
          {single && rows[0][1]}
        </div>
        <div className="text-[0.82rem] text-[#5a5f72] mt-0.5 leading-snug">{sub}</div>
        {!single && (
          <div className="mt-3 rounded-lg bg-[#f7f7f5] border border-[#eeecea] divide-y divide-[#eeecea]">
            {rows.map(([label, state]) => (
              <div key={label} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
                <span className="font-medium text-[#0f1117]">{label}</span>{state}
              </div>
            ))}
          </div>
        )}
      </div>
      <ChevronRight className="w-5 h-5 text-[#9399aa] shrink-0 self-center" />
    </button>
  )
}

// A part this link may only look at (server `locked`): sent already, done in
// the office, or given to someone else.
function LockedPart({ part, sent, lock, worker }) {
  if (lock.why === 'sent' && sent) {
    const own = !sent.worker || sent.worker === worker
    return <ReadOnlyPart part={part} sent={sent}
      note={own ? 'You sent this and the office has it. Ask the office if something needs changing.'
        : `Already done: sent by ${sent.worker}. Only the office can change it.`} />
  }
  const text = lock.why === 'given'
    ? `This was given to ${lock.to}. Ask the office if you should do it.`
    : `Already done${lock.date ? ` on ${fmtDay(lock.date)}` : ''}${lock.by ? ` by ${lock.by}` : ''}. Nothing to send here.`
  return (
    <div className="rounded-xl border border-[#dddbd8] bg-[#eeecea] text-[#0f1117] text-sm px-3.5 py-2.5 flex items-center gap-2">
      {lock.why === 'given' ? <Lock className="w-4 h-4 text-[#5a5f72] shrink-0" /> : <CheckCircle2 className="w-4 h-4 text-[#2d6647] shrink-0" />}
      {text}
    </div>
  )
}

const fmtDay = (ymd) => ymd.split('-').reverse().join('-')

function ReadOnlyPart({ part, sent, note }) {
  return (
    <div className="space-y-3">
      <div className="rounded-xl border border-[#dddbd8] bg-[#eeecea] text-[#0f1117] text-sm px-3.5 py-2.5 flex items-center gap-2">
        <Lock className="w-4 h-4 text-[#5a5f72] shrink-0" /> {note || `Sent by ${sent.worker}. Only they (or the office) can change it.`}
      </div>
      {part === 'panels' && (
        <ol className={`${CARD} divide-y divide-[#eeecea]`}>
          {(sent.serials || []).map((s, i) => (
            <li key={i} className="px-4 py-2.5 text-sm flex items-center gap-3">
              <SlotNumber n={i + 1} done />
              <span className="font-mono">{s.value || 'label photo'}</span>
            </li>
          ))}
        </ol>
      )}
      {part === 'inverter' && <div className={`${CARD} px-4 py-3 font-mono text-lg font-semibold`}>{sent.serial?.value || 'label photo'}</div>}
      <div className="grid grid-cols-3 gap-2">
        {Object.entries(sent.photos || {}).map(([slot, url]) => <Thumb key={slot} photo={{ url }} className="w-full aspect-square" />)}
      </div>
    </div>
  )
}

function SlotNumber({ n, done }) {
  return (
    <span className={`w-7 h-7 rounded-full text-xs font-semibold flex items-center justify-center shrink-0 ${done ? 'bg-[#e6f4ed] text-[#2d6647]' : 'bg-[#eeecea] text-[#9399aa]'}`}>
      {n}
    </span>
  )
}

// ── editing one part ─────────────────────────────────────────────────────────

const BOTTOM_BAR = 'fixed bottom-0 inset-x-0 z-20 bg-white/95 backdrop-blur border-t border-[#dddbd8] shadow-[0_-4px_20px_rgba(0,0,0,0.06)] px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]'

function statusTone(state) {
  return state === 'error' ? 'text-[#c0392b] bg-[#fde8e6]' : state === 'sent' ? 'text-[#2d6647] bg-[#e6f4ed]' : 'text-amber-900 bg-amber-50'
}

function isBusy(draft, status) {
  return ['uploading', 'sending'].includes(status?.state) || (!!draft?.pending && status?.state !== 'error')
}

function SendBar({ part, draft, slots, status, onSend }) {
  const need = missing(part, draft, slots)
  const busy = isBusy(draft, status)
  const label = 'Send to office'
  const blocked = need.length > 0 || busy
  const tone = statusTone(status?.state)
  return (
    <div className={BOTTOM_BAR}>
      <div className="max-w-xl mx-auto">
        {status?.message && <div className={`text-sm mb-2.5 rounded-lg px-3 py-2 ${tone}`}>{status.message}</div>}
        {!status?.message && need.length > 0 && (
          <div className="text-[0.8rem] text-[#5a5f72] mb-2.5 flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-600" />
            <span><span className="font-semibold text-[#0f1117]">Still needed:</span> {need.join(' · ')}</span>
          </div>
        )}
        <button type="button" disabled={blocked} onClick={onSend}
          className={blocked && !busy
            ? `${BTN} w-full py-3.5 bg-[#eeecea] text-[#9399aa] cursor-not-allowed`
            : `${BTN_PRIMARY} w-full py-3.5 disabled:cursor-wait`}>
          {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />} {label}
        </button>
      </div>
    </div>
  )
}

// One Send for the Inverter and Wiring sections (see wiPlan).
function WiSendBar({ plan, open = WI_PARTS, drafts, statuses, onSend }) {
  const busy = WI_PARTS.some((p) => isBusy(drafts[p], statuses[p]))
  const titles = { inverter: 'Inverter', wiring: 'Wiring' }
  const messages = WI_PARTS.filter((p) => statuses[p]?.message)
  const what = plan.ready.map((p) => (p === 'wiring' ? 'wiring photos' : 'inverter')).join(' + ')
  const blocked = !plan.ready.length || busy
  return (
    <div className={BOTTOM_BAR}>
      <div className="max-w-xl mx-auto">
        {messages.map((p) => (
          <div key={p} className={`text-sm mb-2.5 rounded-lg px-3 py-2 ${statusTone(statuses[p].state)}`}>
            <span className="font-semibold">{titles[p]}:</span> {statuses[p].message}
          </div>
        ))}
        {!busy && plan.waiting.length > 0 && (
          <div className="text-[0.8rem] text-[#5a5f72] mb-2.5 flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0 text-amber-600" />
            <span>
              <span className="font-semibold text-[#0f1117]">Inverter still needs:</span> {plan.waiting.join(' · ')}
              {plan.ready.length ? '. It stays on this phone; the rest goes now.' : ''}
            </span>
          </div>
        )}
        {!busy && !messages.length && !plan.ready.length && !plan.waiting.length && (
          <div className="text-[0.8rem] text-[#5a5f72] mb-2.5">Nothing new to send. Add {open.length === 1 ? (open[0] === 'inverter' ? 'the inverter details' : 'the wiring photos') : 'the inverter details or wiring photos'}.</div>
        )}
        <button type="button" disabled={blocked} onClick={onSend}
          className={blocked && !busy
            ? `${BTN} w-full py-3.5 bg-[#eeecea] text-[#9399aa] cursor-not-allowed`
            : `${BTN_PRIMARY} w-full py-3.5 disabled:cursor-wait`}>
          {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />}
          {what ? ` Send ${what} to office` : ' Send to office'}
        </button>
      </div>
    </div>
  )
}

function PartEditor({ part, info, draft, slots, update, status, onSend, bar = true }) {
  const editor = PHOTO_PARTS.includes(part)
    ? <PhotoPartEditor part={part} draft={draft} update={update} />
    : part === 'panels'
    ? <PanelsEditor info={info} draft={draft} slots={slots} update={update} />
    : part === 'wiring'
      ? <WiringEditor draft={draft} update={update} />
      : <InverterEditor info={info} draft={draft} update={update} />
  return (
    <>
      {editor}
      {bar && <SendBar part={part} draft={draft} slots={slots} status={status} onSend={onSend} />}
    </>
  )
}

function setPhoto(update, slot) {
  return async (file, how) => {
    const photo = await prepPhoto(file, slot, how)
    update((d) => ({ ...d, photos: { ...d.photos, [slot]: photo } }))
  }
}

function removePhoto(update, slot) {
  return () => update((d) => {
    const photos = { ...d.photos }
    delete photos[slot]
    return { ...d, photos }
  })
}

// The customer installation photo: taken with the camera here and stamped
// with where and when + "Note : <customer name>" (utils/geoStamp.js), like a
// GPS camera app. Or a photo already stamped by a GPS camera app, picked from
// the gallery (kept as it is; its EXIF GPS / date are read when present, and
// the office is told it came from the gallery).
function GeoPhotoSlot({ photo, update, note }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const locator = useRef(null)
  const galleryRef = useRef(null)

  useEffect(() => () => locator.current?.stop(), [])

  function start() {
    locator.current?.stop()
    locator.current = startLocating()   // GPS warms up while the camera is open
    setOpen(true)
  }

  function close() {
    setOpen(false)
    locator.current?.stop()
    locator.current = null
  }

  async function onCapture(file, meta) {
    setOpen(false)
    setBusy(true)
    try {
      const fix = locator.current ? await locator.current.fix() : { error: 'Location not available (turn on GPS)' }
      locator.current?.stop()
      locator.current = null
      const raw = await shrinkPhoto(file, 1600, 0.85)
      const base = {
        ...(fix.error ? { error: fix.error } : { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy }),
        taken_at: new Date().toISOString(),
        source: meta?.fallback ? 'camera_app' : 'camera',
        // The phone's camera app may hand back an older photo.
        fresh: !meta?.fallback || Date.now() - (file.lastModified || 0) < 10 * 60 * 1000,
      }
      const { blob, geo } = await makeGeoPhoto(raw, base, note)
      update((d) => ({ ...d, photos: { ...d.photos, installation: {
        blob, raw, geo, uploaded: false, at: Date.now(), taken_at: base.taken_at, taken_how: 'camera' } } }))
    } finally {
      setBusy(false)
    }
  }

  async function onGallery(file) {
    setBusy(true)
    try {
      const exif = await readExifGps(file)   // before shrinking: that drops EXIF
      const prepared = await prepPhoto(file, 'installation')
      const takenMs = exif.taken_at ? Date.parse(exif.taken_at) : (file.lastModified || Date.now())
      const place = exif.lat != null ? await placeOf(exif.lat, exif.lng) : null
      const geo = {
        ...(exif.lat != null ? { lat: exif.lat, lng: exif.lng, ...(place || {}) } : { error: 'No GPS data in the picked photo' }),
        taken_at: new Date(takenMs).toISOString(),
        source: 'gallery',
        fresh: Date.now() - takenMs < 24 * 3600 * 1000,
      }
      update((d) => ({ ...d, photos: { ...d.photos, installation: {
        ...prepared, geo, taken_at: geo.taken_at, taken_how: exif.taken_at ? 'exif' : 'file' } } }))
    } finally {
      setBusy(false)
    }
  }

  const geo = photo?.geo
  const noLocation = geo && geo.lat == null && geo.source !== 'gallery'
  const gallery = (
    <>
      <button type="button" onClick={() => galleryRef.current?.click()} className={`${BTN_SECONDARY} w-full py-2.5 text-sm`}>
        <ImageIcon className="w-4 h-4" /> Pick geo-tagged photo from gallery
      </button>
      <input ref={galleryRef} type="file" accept="image/*" className="hidden"
        onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onGallery(f) }} />
    </>
  )
  return (
    <div className={`${CARD} p-4`}>
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="font-semibold text-[0.95rem] text-[#0f1117]">Customer installation photo <Required /></div>
        {photo && <UploadMark photo={photo} />}
      </div>
      <div className="text-xs text-[#5a5f72] mb-3 leading-relaxed">
        One clear photo showing all the panels. Take it here with Location (GPS) on: the place, date, time and the
        customer&apos;s name are printed on it. Already took one with a GPS camera app? Pick it from the gallery.
      </div>
      {busy ? (
        <div className="rounded-xl bg-[#f7f7f5] border border-[#eeecea] flex items-center justify-center gap-2 text-sm text-[#5a5f72] py-8">
          <Loader2 className="w-4 h-4 animate-spin text-[#2d6647]" /> Adding the location…
        </div>
      ) : (
        <>
          {photo && <div className="rounded-xl bg-[#0f1117] p-1.5 mb-3"><Thumb photo={photo} label="Installation photo" className="w-full h-96 bg-transparent" /></div>}
          {geo && geo.lat != null && (
            <div className="text-xs text-[#2d6647] bg-[#e6f4ed] rounded-lg px-2.5 py-2 flex items-start gap-1.5 mb-3">
              <MapPin className="w-3.5 h-3.5 mt-px shrink-0" />
              <span>
                {geo.place || `${geo.lat.toFixed(5)}, ${geo.lng.toFixed(5)}`}{geo.accuracy ? ` · ±${Math.round(geo.accuracy)} m` : ''}
                {geo.pending ? ' · address will be added when there is signal' : ''}
                {geo.source === 'gallery' ? ' · picked from the gallery (GPS camera photo)' : ''}
              </span>
            </div>
          )}
          {geo && geo.lat == null && (
            <div className="text-xs text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 flex items-start gap-1.5 mb-3">
              <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" />
              {geo.source === 'gallery'
                ? 'This gallery photo has no GPS data. The office will check the stamp on it.'
                : `No location on this photo (${geo.error || 'GPS off'}). Turn on Location and take it again, or take it with a GPS camera app (like GPS Map Camera) and pick it from the gallery.`}
            </div>
          )}
          {photo ? (
            <div className="space-y-2">
              <div className="flex gap-2">
                <button type="button" onClick={start} className={`${noLocation ? BTN_SECONDARY : BTN_PRIMARY} flex-1 py-2.5 text-sm`}>
                  <RotateCcw className="w-4 h-4" /> Take again
                </button>
                <button type="button" onClick={removePhoto(update, 'installation')} className={`${BTN_DANGER} px-3 text-sm`} aria-label="Remove photo">
                  <Trash2 className="w-4 h-4" />
                </button>
              </div>
              {gallery}
            </div>
          ) : (
            <EmptyPhoto text="Stand back so every panel is in the photo">
              <div className="space-y-2">
                <button type="button" onClick={start} className={`${BTN_PRIMARY} w-full py-3 text-sm`}>
                  <Camera className="w-4 h-4" /> Take photo
                </button>
                {gallery}
              </div>
            </EmptyPhoto>
          )}
        </>
      )}
      {open && <FullScreenCamera title="Customer installation photo" onClose={close} onCapture={onCapture} />}
    </div>
  )
}

function PanelsEditor({ info, draft, slots, update }) {
  const [scan, setScan] = useState(null)          // null | {slot?: number}  (slot = one panel only)
  const [labelFor, setLabelFor] = useState(null)  // slot number taking a label photo
  const shape = info.shapes?.panels
  const serials = draft.serials
  const filled = serials.slice(0, slots).filter(Boolean).length
  const draftRef = useRef(draft)
  useEffect(() => { draftRef.current = draft }, [draft])

  const onCode = useCallback((text, format, snap) => {
    const value = cleanSerial(text)
    const problem = serialProblem(value)
    if (problem) return { ok: false, message: `${problem}. Scan the panel's serial code.` }
    const current = draftRef.current.serials
    const dup = current.findIndex((s) => s?.value === value)
    if (dup >= 0) return { ok: false, message: `Already scanned as panel ${dup + 1}` }
    let target = scan?.slot != null ? scan.slot - 1 : -1
    if (target < 0) {
      for (let i = 0; i < slots; i++) if (!current[i]) { target = i; break }
    }
    if (target < 0) return { ok: false, message: 'All panels are filled', done: true }
    const next = [...current]
    next[target] = { how: 'scan', value, format }
    draftRef.current = { ...draftRef.current, serials: next }
    const slot = `label_${target + 1}`
    update((d) => {
      const photos = { ...d.photos }
      delete photos[slot]   // a label photo from before belongs to the old entry
      return { ...d, serials: next, photos }
    })
    // The picture the code was read from goes with it (office cross-check).
    snap?.().then((blob) => {
      if (!blob) return
      update((d) => (d.serials[target]?.value === value
        ? { ...d, photos: { ...d.photos, [slot]: { blob, uploaded: false, at: Date.now(),
          taken_at: new Date().toISOString(), taken_how: 'camera' } } }
        : d))
    }).catch(() => {})
    const left = next.slice(0, slots).filter((s) => !s).length
    const warn = shapeWarning(value, shape)
    return {
      ok: true,
      message: `Panel ${target + 1} saved${warn ? ` — check: ${warn}` : ''}${left ? ` · ${left} left` : ' · all done'}`,
      done: scan?.slot != null || !left,
    }
  }, [scan, slots, shape, update])

  function changeCount() {
    const answer = window.prompt(`How many panels are really on site? (record says ${info.customer.panels || '—'})`, String(slots))
    if (answer == null) return
    const n = parseInt(answer, 10)
    if (!(n >= 1 && n <= 60)) return
    update((d) => ({ ...d, count: n === info.customer.panels ? null : n, serials: d.serials.slice(0, n) }))
  }

  function clearSlot(i) {
    update((d) => {
      const next = [...d.serials]
      next[i] = null
      const photos = { ...d.photos }
      delete photos[`label_${i + 1}`]
      return { ...d, serials: next, photos }
    })
  }

  const pct = slots ? Math.round((filled / slots) * 100) : 0
  return (
    <div className="space-y-4">
      <div className={`${CARD} p-4`}>
        <div className="flex items-center justify-between mb-1">
          <div className="font-semibold text-[0.95rem] text-[#0f1117]">Panel serial numbers <Required /></div>
          <div className={`text-sm font-semibold ${filled === slots ? 'text-[#2d6647]' : 'text-[#5a5f72]'}`}>{filled}/{slots}</div>
        </div>
        <div className="h-1.5 rounded-full bg-[#eeecea] overflow-hidden mb-4">
          <div className="h-full rounded-full bg-[#4CAF7D] transition-all duration-300" style={{ width: `${pct}%` }} />
        </div>
        <button type="button" onClick={() => setScan({})} className={`${BTN_PRIMARY} w-full py-3.5 mb-3`}>
          <ScanLine className="w-5 h-5" /> {filled ? 'Scan the rest' : 'Scan panels'}
        </button>
        <ol className="rounded-xl border border-[#eeecea] divide-y divide-[#eeecea]">
          {Array.from({ length: slots }, (_, i) => {
            const s = serials[i]
            const labelPhoto = draft.photos[`label_${i + 1}`]
            const warn = s?.how === 'scan' && shapeWarning(s.value, shape)
            return (
              <li key={i} className="pl-3 pr-1.5 py-2 flex items-center gap-3 text-sm">
                <SlotNumber n={i + 1} done={!!s} />
                <div className="flex-1 min-w-0">
                  {s?.how === 'scan' && (
                    <span className="flex items-center gap-2">
                      {labelPhoto && <Thumb photo={labelPhoto} label={`Panel ${i + 1} label`} className="w-10 h-10 shrink-0" />}
                      <span className="font-mono font-medium text-[#0f1117] break-all">{s.value}</span>
                    </span>
                  )}
                  {s?.how === 'photo' && (
                    <span className="flex items-center gap-2">
                      <Thumb photo={labelPhoto} label={`Panel ${i + 1} label`} className="w-10 h-10" />
                      <span className="text-[#5a5f72]">Label photo{labelPhoto && !labelPhoto.uploaded ? ' · on phone' : ''}</span>
                    </span>
                  )}
                  {!s && <span className="text-[#9399aa]">Not scanned</span>}
                  {warn && <div className="text-xs text-amber-700">Check: {warn}</div>}
                </div>
                {s ? (
                  <button type="button" onClick={() => clearSlot(i)} className="p-2.5 rounded-lg text-[#c0392b] hover:bg-[#fde8e6]" aria-label="Clear"><Trash2 className="w-4 h-4" /></button>
                ) : (
                  <div className="flex gap-1">
                    <button type="button" onClick={() => setScan({ slot: i + 1 })} className="p-2.5 rounded-lg text-[#1a3a2a] bg-[#e6f4ed] hover:bg-[#d4ecdf]" aria-label="Scan this panel"><ScanLine className="w-4 h-4" /></button>
                    <button type="button" onClick={() => setLabelFor(i + 1)} className="p-2.5 rounded-lg text-[#5a5f72] bg-[#eeecea] hover:bg-[#e3e1de]" aria-label="Photo of label"><Camera className="w-4 h-4" /></button>
                  </div>
                )}
              </li>
            )
          })}
        </ol>
        <div className="text-xs text-[#5a5f72] mt-3 leading-relaxed">
          Each scan keeps a picture of the label, so the office can check it. Label won&apos;t scan? Tap <Camera className="w-3.5 h-3.5 inline -mt-0.5" /> on that panel and take a clear photo of its label; the office will read it.
        </div>
        <button type="button" onClick={changeCount} className="text-sm font-medium text-[#2d6647] underline underline-offset-2 mt-2">
          Panel count is different?{draft.count ? ` (site: ${draft.count}, record: ${info.customer.panels || '—'})` : ''}
        </button>
      </div>

      <GeoPhotoSlot photo={draft.photos.installation} update={update} note={info.customer.name} />

      {scan && (
        <BarcodeScanner
          title={scan.slot ? `Scan panel ${scan.slot}` : 'Scan panels'}
          hint="Point at the QR code or barcode on the panel label"
          progress={`${serials.slice(0, slots).filter(Boolean).length}/${slots} scanned`}
          onCode={onCode}
          onClose={() => setScan(null)}
          onTypeInstead={() => {
            const next = scan.slot || (Array.from({ length: slots }, (_, i) => i).find((i) => !serials[i]) ?? -1) + 1
            setScan(null)
            if (next > 0) setLabelFor(next)
          }}
        />
      )}
      {labelFor && (
        <FullScreenCamera title={`Panel ${labelFor} label`} onClose={() => setLabelFor(null)}
          onCapture={async (file) => {
            const slot = labelFor
            setLabelFor(null)
            const photo = await prepPhoto(file, `label_${slot}`)
            update((d) => {
              const next = [...d.serials]
              next[slot - 1] = { how: 'photo' }
              return { ...d, serials: next, photos: { ...d.photos, [`label_${slot}`]: photo } }
            })
          }} />
      )}
    </div>
  )
}

// Structure, grouting, colour: the required photos, then up to 2 more. Camera
// or gallery; nothing is stamped on them.
function PhotoPartEditor({ part, draft, update }) {
  const names = PHOTO_SLOT_NAMES[part]
  return (
    <div className="space-y-3">
      {names.map((label, i) => {
        const slot = `photo_${i + 1}`
        return (
          <PhotoSlot key={slot} label={label} required photo={draft.photos[slot]}
            onPhoto={setPhoto(update, slot)} onRemove={removePhoto(update, slot)} />
        )
      })}
      {EXTRA_SLOTS.map((slot, i) => (
        <PhotoSlot key={slot} label={`More photo ${i + 1} (optional)`} photo={draft.photos[slot]} compact
          onPhoto={setPhoto(update, slot)} onRemove={removePhoto(update, slot)} />
      ))}
    </div>
  )
}

function WiringEditor({ draft, update }) {
  return (
    <div className="space-y-3">
      {WIRING_SLOTS.map(([slot, label]) => (
        <PhotoSlot key={slot} label={label} photo={draft.photos[slot]} compact
          onPhoto={setPhoto(update, slot)} onRemove={removePhoto(update, slot)}>
          {slot.startsWith('other_') && (
            <input type="text" maxLength={40} placeholder="What is it? (e.g. Earthing pit 2)"
              value={draft.labels?.[slot] || ''}
              onChange={(e) => { const v = e.target.value; update((d) => ({ ...d, labels: { ...d.labels, [slot]: v } })) }}
              className="w-full mb-3 px-3 py-2.5 border border-[#dddbd8] rounded-lg text-sm bg-white focus:outline-none focus:border-[#2d6647] focus:ring-[3px] focus:ring-[#2d6647]/15" />
          )}
        </PhotoSlot>
      ))}
    </div>
  )
}

function InverterEditor({ info, draft, update }) {
  const [scanning, setScanning] = useState(false)
  const [labelPhoto, setLabelPhoto] = useState(false)
  const shape = info.shapes?.inverter
  const s = draft.serial

  const onCode = useCallback((text, format, snap) => {
    const value = cleanSerial(text)
    const problem = serialProblem(value)
    if (problem) return { ok: false, message: `${problem}. That may be the WiFi code: scan the barcode under MODEL.` }
    const warn = shapeWarning(value, shape)
    // Inverter QR codes are usually the WiFi serial / password (UTL), not the
    // inverter serial: a QR is taken only when it fits the serials this make
    // already has. Otherwise: the barcode under MODEL, or a label photo.
    if (/qr/i.test(format || '') && (!shape || warn)) {
      return { ok: false, message: 'That is a QR code (usually the WiFi code). Scan the barcode under MODEL, or tap “Can\'t scan”.' }
    }
    update((d) => {
      const photos = { ...d.photos }
      delete photos.label   // a label photo from before belongs to the old entry
      return { ...d, serial: { how: 'scan', value, format, at: new Date().toISOString() }, photos }
    })
    // The picture the code was read from goes with it (office cross-check), like the panels.
    snap?.().then((blob) => {
      if (!blob) return
      update((d) => (d.serial?.value === value
        ? { ...d, photos: { ...d.photos, label: { blob, uploaded: false, at: Date.now(),
          taken_at: new Date().toISOString(), taken_how: 'camera' } } }
        : d))
    }).catch(() => {})
    return { ok: true, message: warn ? `Saved — check: ${warn}` : 'Saved', done: true }
  }, [shape, update])

  return (
    <div className="space-y-3">
      <div className={`${CARD} p-4`}>
        <div className="flex items-center justify-between gap-2 mb-3">
          <div className="font-semibold text-[0.95rem] text-[#0f1117]">Inverter serial number</div>
          {s && <Pill tone="done" icon={CheckCircle2}>{s.how === 'scan' ? 'Scanned' : 'Label photo'}</Pill>}
        </div>
        {s?.how === 'scan' && (
          <div className="flex items-center gap-2 mb-3 rounded-xl bg-[#f7f7f5] border border-[#eeecea] pl-3.5 pr-1.5 py-2">
            {draft.photos.label && <Thumb photo={draft.photos.label} label="Inverter label" className="w-12 h-12 shrink-0" />}
            <div className="flex-1 font-mono text-lg font-bold break-all">{s.value}</div>
            <button type="button" onClick={() => update((d) => { const photos = { ...d.photos }; delete photos.label; return { ...d, serial: null, photos } })} className="p-2.5 rounded-lg text-[#c0392b] hover:bg-[#fde8e6]" aria-label="Clear"><Trash2 className="w-4 h-4" /></button>
          </div>
        )}
        {s?.how === 'scan' && shapeWarning(s.value, shape) && <div className="text-xs text-amber-700 mb-3">Check: {shapeWarning(s.value, shape)}</div>}
        {s?.how === 'photo' && (
          <div className="flex items-center gap-3 mb-3 rounded-xl bg-[#f7f7f5] border border-[#eeecea] p-2">
            <Thumb photo={draft.photos.label} label="Inverter label" className="w-16 h-16" />
            <div className="flex-1 text-sm text-[#5a5f72]">Label photo — the office will read it</div>
            <button type="button" onClick={() => update((d) => { const photos = { ...d.photos }; delete photos.label; return { ...d, serial: null, photos } })} className="p-2.5 rounded-lg text-[#c0392b] hover:bg-[#fde8e6]" aria-label="Clear"><Trash2 className="w-4 h-4" /></button>
          </div>
        )}
        <button type="button" onClick={() => setScanning(true)} className={`${s ? BTN_SECONDARY : BTN_PRIMARY} w-full py-3.5`}>
          <ScanLine className="w-5 h-5" /> {s ? 'Scan again' : 'Scan serial'}
        </button>
        <div className="text-xs text-[#5a5f72] mt-3 leading-relaxed">Scan the barcode under MODEL (not the WiFi QR codes). Won&apos;t scan? Tap “Can&apos;t scan” for a photo of the label.</div>
      </div>
      <PhotoSlot label="Inverter photo" hint="The whole inverter, with its brand and model." photo={draft.photos.inverter}
        onPhoto={setPhoto(update, 'inverter')} onRemove={removePhoto(update, 'inverter')} />
      {scanning && (
        <BarcodeScanner title="Scan inverter serial" hint="Hold close and straight to the barcode under MODEL"
          onCode={onCode} onClose={() => setScanning(false)}
          onTypeInstead={() => { setScanning(false); setLabelPhoto(true) }} />
      )}
      {labelPhoto && (
        <FullScreenCamera title="Inverter label" onClose={() => setLabelPhoto(false)}
          onCapture={async (file) => {
            setLabelPhoto(false)
            const photo = await prepPhoto(file, 'label')
            update((d) => ({ ...d, serial: { how: 'photo' }, photos: { ...d.photos, label: photo } }))
          }} />
      )}
    </div>
  )
}
