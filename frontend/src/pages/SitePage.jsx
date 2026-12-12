import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import {
  AlertTriangle, Camera, CheckCircle2, ChevronLeft, CloudOff, Image as ImageIcon, Loader2, Lock, MapPin, Phone,
  ScanLine, Send, Trash2, UploadCloud, User,
} from 'lucide-react'
import { openSite, sendSitePart, siteUploadUrls } from '../api/site'
import BarcodeScanner from '../components/site/BarcodeScanner'
import FullScreenCamera from '../components/FullScreenCamera'
import { cleanSerial, serialProblem, shapeWarning } from '../utils/barcodeScan'
import { readExifGps } from '../utils/exifGps'
import { makeGeoPhoto, placeOf, startLocating } from '../utils/geoStamp'
import { shrinkPhoto } from '../utils/shrinkImage'
import {
  clearDraft, deviceKey, loadDraft, rememberWorker, rememberedWorker, saveDraft,
} from '../utils/siteStore'

// The worker's page for one customer: /site/<token>, no login (backend
// routers/site.py). The link is the worker's own (their name shows, fixed);
// links made before per-worker links let them pick a name. Two cards:
// Panels (serials + geo-tagged customer installation photo) and Wiring &
// inverter: the Inverter section (serial + photo, sent when the inverter is
// up) and the Wiring section (optional photos), each sent on its own.
// Everything is kept on the phone first (utils/siteStore.js) and photos go
// straight to R2, so a weak signal or a sleeping server loses nothing: Send
// keeps retrying until the office has it.

const PART_INFO = {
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
const cacheKey = (token) => `site.cache.${token}`

// ── small pieces ─────────────────────────────────────────────────────────────

function Thumb({ photo, className = '', whole = false }) {
  const blobUrl = useMemo(() => (photo?.blob ? URL.createObjectURL(photo.blob) : null), [photo])
  useEffect(() => () => { if (blobUrl) URL.revokeObjectURL(blobUrl) }, [blobUrl])
  const url = blobUrl || photo?.url || null
  if (!url) return null
  return <img src={url} alt="" className={`${whole ? 'object-contain' : 'object-cover'} rounded-lg bg-gray-100 ${className}`} />
}

function PhotoButtons({ onPhoto, camera = true, title }) {
  const fileRef = useRef(null)
  const [open, setOpen] = useState(false)
  return (
    <>
      <div className="flex gap-2">
        {camera && (
          <button type="button" onClick={() => setOpen(true)}
            className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-lg bg-[#1a3a2a] text-white text-sm font-medium">
            <Camera className="w-4 h-4" /> Camera
          </button>
        )}
        <button type="button" onClick={() => fileRef.current?.click()}
          className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-lg border border-gray-300 text-sm font-medium">
          <ImageIcon className="w-4 h-4" /> Gallery
        </button>
        <input ref={fileRef} type="file" accept="image/*" className="hidden"
          onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onPhoto(f) }} />
      </div>
      {open && (
        <FullScreenCamera title={title} onClose={() => setOpen(false)}
          onCapture={(file) => { setOpen(false); onPhoto(file) }} />
      )}
    </>
  )
}

function PhotoSlot({ label, required, photo, onPhoto, onRemove, readOnly, children }) {
  return (
    <div className="border border-gray-200 rounded-xl p-3 bg-white">
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="font-medium text-sm">
          {label} {required && <span className="text-red-600">*</span>}
        </div>
        {photo && <UploadMark photo={photo} />}
      </div>
      {children}
      {photo ? (
        <div className="flex items-end gap-2">
          <Thumb photo={photo} className="w-28 h-28" />
          {!readOnly && (
            <div className="flex flex-col gap-2 flex-1">
              <PhotoButtons onPhoto={onPhoto} title={label} />
              <button type="button" onClick={onRemove}
                className="flex items-center justify-center gap-1 py-2 text-sm text-red-700">
                <Trash2 className="w-4 h-4" /> Remove
              </button>
            </div>
          )}
        </div>
      ) : readOnly ? (
        <div className="text-sm text-gray-400">No photo</div>
      ) : (
        <PhotoButtons onPhoto={onPhoto} title={label} />
      )}
    </div>
  )
}

function UploadMark({ photo }) {
  if (photo.uploaded) return <span className="text-xs text-green-700 flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> Uploaded</span>
  return <span className="text-xs text-amber-700 flex items-center gap-1"><UploadCloud className="w-3.5 h-3.5" /> Waiting to upload</span>
}

// ── drafts ───────────────────────────────────────────────────────────────────

function emptyDraft(part) {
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
  const s = sent.serial || null
  return { serial: s && (s.how === 'photo' ? { how: 'photo' } : { how: 'scan', value: s.value, format: s.format }), photos }
}

async function prepPhoto(file, slot) {
  // The installation photo keeps more detail (it becomes a document).
  const big = slot === 'installation'
  let out = await shrinkPhoto(file, big ? 1600 : 1280, big ? 0.8 : 0.72)
  if (out.size > (big ? 280 : 200) * 1024) out = await shrinkPhoto(out, big ? 1280 : 1024, 0.6)
  return { blob: out, uploaded: false, at: Date.now() }
}

// What Send needs before it can go.
function missing(part, draft, slots) {
  if (part === 'panels') {
    const empty = []
    for (let i = 0; i < slots; i++) if (!draft.serials[i]) empty.push(i + 1)
    const out = []
    if (empty.length) out.push(`Panel ${empty.slice(0, 5).join(', ')}${empty.length > 5 ? '…' : ''} not scanned`)
    if (!draft.photos.installation) out.push('Customer installation photo')
    return out
  }
  if (part === 'inverter') {
    const out = []
    if (!draft.serial) out.push('Inverter serial (scan it, or a photo of the label)')
    else if (draft.serial.how === 'photo' && !draft.photos.label) out.push('Photo of the inverter label')
    if (!draft.photos.inverter) out.push('Inverter photo')
    return out
  }
  return []
}

function payload(part, draft, slots) {
  const photos = Object.fromEntries(Object.keys(draft.photos).map((s) => [s, true]))
  if (part === 'panels') {
    const panelPhotos = { installation: true }
    const serials = draft.serials.slice(0, slots).map((s, i) => {
      if (s.how === 'photo') { panelPhotos[`label_${i + 1}`] = true; return { how: 'photo' } }
      return { how: 'scan', value: s.value, format: s.format || null }
    })
    return { serials, photos: panelPhotos, panel_count: draft.count || null, geo: geoPayload(draft.photos.installation) }
  }
  if (part === 'wiring') {
    const known = new Set(WIRING_SLOTS.map(([slot]) => slot))
    for (const slot of Object.keys(photos)) if (!known.has(slot)) delete photos[slot]
    const labels = Object.fromEntries(Object.entries(draft.labels || {}).filter(([k, v]) => photos[k] && v))
    return { photos, labels }
  }
  const p = { ...(draft.serial?.how === 'photo' && draft.photos.label ? { label: true } : {}),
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
  return Object.keys(payload(part, draft, slots).photos || {})
}

// ── page ─────────────────────────────────────────────────────────────────────

export default function SitePage() {
  const { token } = useParams()
  const device = useMemo(() => deviceKey(), [])
  const [info, setInfo] = useState(null)
  const [loadError, setLoadError] = useState(null)   // {status, message}
  const [offline, setOffline] = useState(false)
  const [picked, setPicked] = useState(rememberedWorker())   // old shared links only
  const [part, setPart] = useState(null)
  const [drafts, setDrafts] = useState({})            // part -> draft
  const [sending, setSending] = useState({})          // part -> {state, message}
  const retryRef = useRef({})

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

  // Drafts saved on this phone (by customer, so a new link from the office
  // carries on with the same work).
  const customerId = info?.customer_id
  useEffect(() => {
    if (!customerId) return
    let cancelled = false
    ;(async () => {
      const out = {}
      for (const p of ['panels', 'wiring', 'inverter']) {
        const saved = await loadDraft(customerId, p)
        const sent = info.parts[p]
        if (saved) out[p] = saved
        else if (sent?.mine) out[p] = draftFromServer(p, sent)
        else out[p] = emptyDraft(p)
      }
      if (!cancelled) setDrafts(out)
    })()
    return () => { cancelled = true }
    // only when the customer changes (not on every reload of `info`)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customerId])

  // The worker's own link carries their name; an old shared link: picked here.
  const worker = info?.worker || picked
  useEffect(() => {
    if (info && !info.worker && !picked && info.assigned) {
      const a = info.assigned.panels || info.assigned.wiring || info.assigned.inverter
      if (a && info.workers.includes(a)) setPicked(a)
    }
  }, [info, picked])

  const updateDraft = useCallback((p, fn) => {
    setDrafts((all) => {
      const next = fn(all[p] || emptyDraft(p))
      next.pending = false
      if (customerId) saveDraft(customerId, p, next)
      return { ...all, [p]: next }
    })
    setSending((s) => ({ ...s, [p]: null }))
  }, [customerId])

  const slots = (draft) => draft?.count || info?.customer?.panels || Math.max(draft?.serials?.length || 0, 1)

  // ── upload + send, retried until it goes ──
  const trySend = useCallback(async (p) => {
    const draft = drafts[p]
    if (!draft || !customerId) return
    const n = p === 'panels' ? slots(draft) : 0
    const set = (state, message = '') => setSending((s) => ({ ...s, [p]: { state, message } }))
    const persist = (d) => { saveDraft(customerId, p, d); setDrafts((all) => ({ ...all, [p]: d })) }
    let d = { ...draft, pending: true, photos: { ...draft.photos } }
    persist(d)
    try {
      // Installation photo taken without signal: add the address and map now.
      const inst = d.photos.installation
      if (p === 'panels' && inst && !inst.uploaded && inst.geo?.pending && inst.raw) {
        const again = await makeGeoPhoto(inst.raw, inst.geo, info?.customer?.name).catch(() => null)
        if (again && !again.geo.pending) {
          d = { ...d, photos: { ...d.photos, installation: { ...inst, blob: again.blob, geo: again.geo } } }
          persist(d)
        }
      }
      const need = photosToSend(p, d, n).filter((slot) => d.photos[slot] && !d.photos[slot].uploaded)
      if (need.length) {
        set('uploading', `Uploading photos 0/${need.length}`)
        const { data } = await siteUploadUrls(token, { device_key: device, worker, part: p, slots: need })
        let done = 0
        for (const slot of need) {
          const res = await fetch(data.data.urls[slot], {
            method: 'PUT', body: d.photos[slot].blob, headers: { 'Content-Type': data.data.content_type },
          })
          if (!res.ok) throw new Error(`upload ${res.status}`)
          d = { ...d, photos: { ...d.photos, [slot]: { ...d.photos[slot], uploaded: true } } }
          persist(d)
          done += 1
          set('uploading', `Uploading photos ${done}/${need.length}`)
        }
      }
      set('sending', 'Sending to office…')
      const { data } = await sendSitePart(token, p, { device_key: device, worker, ...payload(p, d, n) })
      if (!info?.worker) rememberWorker(worker)
      await clearDraft(customerId, p)
      const sent = data.data.part
      setInfo((i) => ({ ...i, parts: { ...i.parts, [p]: sent } }))
      setDrafts((all) => ({ ...all, [p]: draftFromServer(p, sent) }))
      set('sent', 'Sent to office ✓')
      clearTimeout(retryRef.current[p])
    } catch (e) {
      const status = e.response?.status
      if (status && status < 500 && status !== 429 && status !== 408) {
        // Refused: the worker has to change something. Nothing is retried.
        persist({ ...d, pending: false })
        set('error', e.response?.data?.detail || 'Could not send')
        return
      }
      set('waiting', 'No signal or server busy. Saved on this phone, will try again by itself. Keep this page open.')
      clearTimeout(retryRef.current[p])
      retryRef.current[p] = setTimeout(() => trySendRef.current(p), RETRY_MS)
    }
  }, [drafts, customerId, token, device, worker, info]) // eslint-disable-line react-hooks/exhaustive-deps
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
    }
    window.addEventListener('online', again)
    return () => window.removeEventListener('online', again)
  }, [sending])

  // ── screens ──
  if (loadError) {
    return (
      <Shell>
        <div className="bg-white rounded-xl p-6 text-center mt-10 border">
          <CloudOff className="w-10 h-10 mx-auto text-gray-400 mb-3" />
          <div className="font-semibold mb-1">{loadError.status === 410 ? 'Link closed' : 'Cannot open this link'}</div>
          <div className="text-sm text-gray-600 mb-4">{loadError.message}</div>
          {!loadError.status && <button className="px-4 py-2 rounded-lg bg-[#1a3a2a] text-white" onClick={load}>Try again</button>}
        </div>
      </Shell>
    )
  }
  if (!info) {
    return <Shell><div className="flex items-center justify-center gap-2 mt-16 text-gray-600"><Loader2 className="w-5 h-5 animate-spin" /> Opening… (the server may take up to a minute to wake)</div></Shell>
  }

  const c = info.customer
  const head = (
    <div className="bg-[#1a3a2a] text-white rounded-xl p-4">
      <div className="text-lg font-semibold">{c.name}</div>
      <div className="text-sm text-white/80 flex items-start gap-1 mt-1"><MapPin className="w-4 h-4 mt-0.5 shrink-0" />{[c.address, c.city].filter(Boolean).join(', ') || '—'}</div>
      {c.phone && <a href={`tel:${c.phone}`} className="text-sm text-white/90 flex items-center gap-1 mt-1"><Phone className="w-4 h-4" />{c.phone}</a>}
      <div className="text-sm text-white/80 mt-2">
        {[c.kw && `${c.kw} kW`, c.panels && `${c.panels} panels`, c.panel_company, c.panel_watt && `${c.panel_watt} W`].filter(Boolean).join(' · ')}
      </div>
      <div className="text-sm text-white/80">{[c.inverter_make, c.inverter_capacity && `${c.inverter_capacity} kW inverter`].filter(Boolean).join(' · ')}</div>
    </div>
  )

  if (!worker) {
    return (
      <Shell offline={offline}>
        {head}
        <div className="bg-white rounded-xl p-4 border mt-3">
          <div className="font-semibold mb-2 flex items-center gap-2"><User className="w-4 h-4" /> Who are you?</div>
          <div className="grid grid-cols-2 gap-2">
            {info.workers.map((w) => (
              <button key={w} type="button" onClick={() => { setPicked(w); rememberWorker(w) }}
                className="py-3 rounded-lg border border-gray-300 font-medium">{w}</button>
            ))}
          </div>
          {!info.workers.length && <div className="text-sm text-gray-500">No workers in the list yet. Ask the office.</div>}
        </div>
      </Shell>
    )
  }

  const section = (p, inline) => {
    const sent = info.parts[p]
    if (sent && !sent.mine && !sent.owner_cleared) return <ReadOnlyPart part={p} sent={sent} />
    return (
      <PartEditor part={p} info={info} draft={drafts[p] || emptyDraft(p)} slots={slots(drafts[p])} inline={inline}
        update={(fn) => updateDraft(p, fn)} status={sending[p]} onSend={() => trySend(p)} />
    )
  }

  if (part) {
    const back = (
      <button type="button" onClick={() => setPart(null)} className="flex items-center gap-1 text-sm text-gray-700 mb-2">
        <ChevronLeft className="w-4 h-4" /> Back
      </button>
    )
    if (part === WI) {
      return (
        <Shell offline={offline}>
          {back}
          <div className="font-semibold text-lg">Wiring &amp; inverter</div>
          <div className="text-sm text-gray-600 mb-3">{c.name}</div>
          <h2 className="font-semibold mt-2 mb-1">1 · Inverter</h2>
          <div className="text-sm text-gray-600 mb-2">Fill this when the inverter is installed. Sent on its own.</div>
          {section('inverter', true)}
          <h2 className="font-semibold mt-6 mb-1">2 · Wiring</h2>
          {section('wiring', true)}
        </Shell>
      )
    }
    return (
      <Shell offline={offline}>
        {back}
        <div className="font-semibold text-lg">{PART_INFO[part].title}</div>
        <div className="text-sm text-gray-600 mb-3">{c.name}</div>
        {section(part, false)}
      </Shell>
    )
  }

  return (
    <Shell offline={offline}>
      {head}
      <div className="flex items-center justify-between mt-3 mb-2 text-sm">
        <div className="flex items-center gap-1.5"><User className="w-4 h-4" /> You: <b>{worker}</b></div>
        {!info.worker && <button type="button" className="text-[#1a3a2a] underline" onClick={() => setPicked('')}>Change</button>}
      </div>
      <div className="space-y-2">
        <PartCard title={PART_INFO.panels.title} sub={PART_INFO.panels.sub} onOpen={() => setPart('panels')}
          rows={[[null, partState(info.parts.panels, drafts.panels, sending.panels)]]} />
        <PartCard title="Wiring & inverter" sub="Inverter serial + photo when installed, and the wiring photos" onOpen={() => setPart(WI)}
          rows={[['Inverter', partState(info.parts.inverter, drafts.inverter, sending.inverter)],
            ['Wiring', partState(info.parts.wiring, drafts.wiring, sending.wiring)]]} />
      </div>
      <div className="text-xs text-gray-500 text-center mt-4">
        Link open until {new Date(info.expires_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}
      </div>
    </Shell>
  )
}

function Shell({ children, offline }) {
  return (
    <div className="min-h-screen bg-gray-50 text-gray-900">
      <div className="max-w-lg mx-auto p-3 pb-44">
        <div className="text-xs font-semibold text-[#1a3a2a] tracking-wide mb-2">RAJLAXMI AGENCY · SITE WORK</div>
        {offline && <div className="mb-2 rounded-lg bg-amber-100 text-amber-900 text-sm px-3 py-2">No signal — working from this phone. Everything is saved and will be sent.</div>}
        {children}
      </div>
    </div>
  )
}

function partState(sent, draft, status) {
  if (status?.state === 'waiting' || status?.state === 'uploading' || status?.state === 'sending' || draft?.pending) {
    return <span className="text-amber-700 text-xs flex items-center gap-1"><UploadCloud className="w-3.5 h-3.5" /> Sending…</span>
  }
  if (sent && !sent.mine && !sent.owner_cleared) {
    return <span className="text-gray-600 text-xs flex items-center gap-1"><Lock className="w-3.5 h-3.5" /> Sent by {sent.worker}</span>
  }
  if (sent) {
    return <span className="text-green-700 text-xs flex items-center gap-1"><CheckCircle2 className="w-3.5 h-3.5" /> Sent {new Date(sent.sent_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}</span>
  }
  return <span className="text-gray-500 text-xs">Not sent</span>
}

// rows: [[label or null, state]]; a single unlabeled row sits beside the title.
function PartCard({ title, sub, rows, onOpen }) {
  const single = rows.length === 1 && !rows[0][0]
  return (
    <button type="button" onClick={onOpen} className="w-full text-left bg-white border border-gray-200 rounded-xl p-4 active:bg-gray-50">
      <div className="flex items-center justify-between gap-2">
        <div className="font-semibold">{title}</div>
        {single && rows[0][1]}
      </div>
      <div className="text-sm text-gray-600 mt-0.5">{sub}</div>
      {!single && (
        <div className="mt-2 space-y-1">
          {rows.map(([label, state]) => (
            <div key={label} className="flex items-center justify-between gap-2 text-sm"><span className="text-gray-700">{label}</span>{state}</div>
          ))}
        </div>
      )}
    </button>
  )
}

function ReadOnlyPart({ part, sent }) {
  return (
    <div className="space-y-3">
      <div className="rounded-lg bg-gray-100 text-gray-800 text-sm px-3 py-2 flex items-center gap-2">
        <Lock className="w-4 h-4" /> Sent by {sent.worker}. Only they (or the office) can change it.
      </div>
      {part === 'panels' && (
        <ol className="bg-white rounded-xl border divide-y">
          {(sent.serials || []).map((s, i) => (
            <li key={i} className="px-3 py-2 text-sm flex gap-2"><span className="text-gray-500 w-6">{i + 1}.</span><span className="font-mono">{s.value || 'label photo'}</span></li>
          ))}
        </ol>
      )}
      {part === 'inverter' && <div className="bg-white rounded-xl border px-3 py-2 font-mono">{sent.serial?.value || 'label photo'}</div>}
      <div className="grid grid-cols-3 gap-2">
        {Object.entries(sent.photos || {}).map(([slot, url]) => <Thumb key={slot} photo={{ url }} className="w-full aspect-square" />)}
      </div>
    </div>
  )
}

// ── editing one part ─────────────────────────────────────────────────────────

function SendBar({ part, draft, slots, status, onSend, inline }) {
  const need = missing(part, draft, slots)
  const busy = ['uploading', 'sending'].includes(status?.state) || (draft.pending && status?.state !== 'error')
  const label = inline ? `Send ${PART_INFO[part].title.toLowerCase()} to office` : 'Send to office'
  return (
    <div className={inline ? 'mt-3' : 'fixed bottom-0 inset-x-0 bg-white border-t p-3'}>
      <div className="max-w-lg mx-auto">
        {status?.message && (
          <div className={`text-sm mb-2 ${status.state === 'error' ? 'text-red-700' : status.state === 'sent' ? 'text-green-700' : 'text-amber-800'}`}>{status.message}</div>
        )}
        {!status?.message && need.length > 0 && <div className="text-sm text-gray-600 mb-2">Still needed: {need.join(' · ')}</div>}
        <button type="button" disabled={need.length > 0 || busy} onClick={onSend}
          className="w-full py-3 rounded-xl bg-[#1a3a2a] text-white font-semibold flex items-center justify-center gap-2 disabled:opacity-40">
          {busy ? <Loader2 className="w-5 h-5 animate-spin" /> : <Send className="w-5 h-5" />} {label}
        </button>
      </div>
    </div>
  )
}

function PartEditor({ part, info, draft, slots, update, status, onSend, inline }) {
  const editor = part === 'panels'
    ? <PanelsEditor info={info} draft={draft} slots={slots} update={update} />
    : part === 'wiring'
      ? <WiringEditor draft={draft} update={update} />
      : <InverterEditor info={info} draft={draft} update={update} />
  return (
    <>
      {editor}
      <SendBar part={part} draft={draft} slots={slots} status={status} onSend={onSend} inline={inline} />
    </>
  )
}

function setPhoto(update, slot) {
  return async (file) => {
    const photo = await prepPhoto(file, slot)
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
// with where and when (utils/geoStamp.js), like a GPS camera app. Only when the
// phone gives no location may the worker pick a photo already stamped by a GPS
// camera app from the gallery (kept as it is; its EXIF GPS / date are read
// when present, and the office is told it came from the gallery).
function GeoPhotoSlot({ photo, customerName, update }) {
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
      const { blob, geo } = await makeGeoPhoto(raw, base, customerName)
      update((d) => ({ ...d, photos: { ...d.photos, installation: { blob, raw, geo, uploaded: false, at: Date.now() } } }))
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
      update((d) => ({ ...d, photos: { ...d.photos, installation: { ...prepared, geo } } }))
    } finally {
      setBusy(false)
    }
  }

  const geo = photo?.geo
  // The gallery is offered only once the phone gave no location.
  const noLocation = geo && geo.lat == null && geo.source !== 'gallery'
  return (
    <div className="border border-gray-200 rounded-xl p-3 bg-white">
      <div className="flex items-center justify-between gap-2 mb-1">
        <div className="font-medium text-sm">Customer installation photo <span className="text-red-600">*</span></div>
        {photo && <UploadMark photo={photo} />}
      </div>
      <div className="text-xs text-gray-500 mb-2">
        One clear photo showing all the panels, taken here with the camera. Turn on Location (GPS): the place, date
        and time are printed on the photo.
      </div>
      {busy ? (
        <div className="flex items-center gap-2 text-sm text-gray-600 py-4"><Loader2 className="w-4 h-4 animate-spin" /> Adding the location…</div>
      ) : (
        <>
          {photo && <Thumb photo={photo} whole className="w-full max-h-80 mb-2" />}
          {geo && geo.lat != null && (
            <div className="text-xs text-green-800 flex items-start gap-1 mb-2">
              <MapPin className="w-3.5 h-3.5 mt-px shrink-0" />
              {geo.place || `${geo.lat.toFixed(5)}, ${geo.lng.toFixed(5)}`}{geo.accuracy ? ` · ±${Math.round(geo.accuracy)} m` : ''}
              {geo.pending ? ' · address will be added when there is signal' : ''}
            </div>
          )}
          {geo && geo.lat == null && (
            <div className="text-xs text-amber-800 bg-amber-50 rounded-lg px-2 py-1.5 flex items-start gap-1 mb-2">
              <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" />
              {geo.source === 'gallery'
                ? 'This gallery photo has no GPS data. The office will check the stamp on it.'
                : `No location on this photo (${geo.error || 'GPS off'}). Turn on Location and take it again.`}
            </div>
          )}
          {geo?.source === 'gallery' && geo.lat != null && (
            <div className="text-xs text-gray-600 mb-2">Picked from the gallery (GPS camera photo).</div>
          )}
          {noLocation && (
            <div className="rounded-lg border border-dashed border-gray-300 p-2 mb-2">
              <div className="text-xs text-gray-700 mb-1.5">
                Location still not working? Take the photo with a GPS camera app (like GPS Map Camera) and pick it here.
              </div>
              <button type="button" onClick={() => galleryRef.current?.click()}
                className="w-full flex items-center justify-center gap-2 py-2 rounded-lg border border-gray-300 text-sm font-medium">
                <ImageIcon className="w-4 h-4" /> Pick geo-tagged photo from gallery
              </button>
              <input ref={galleryRef} type="file" accept="image/*" className="hidden"
                onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onGallery(f) }} />
            </div>
          )}
          <div className="flex gap-2">
            <button type="button" onClick={start}
              className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-lg bg-[#1a3a2a] text-white text-sm font-medium">
              <Camera className="w-4 h-4" /> {photo ? 'Take again' : 'Take photo'}
            </button>
            {photo && (
              <button type="button" onClick={removePhoto(update, 'installation')}
                className="flex items-center justify-center gap-1 px-3 py-2 text-sm text-red-700">
                <Trash2 className="w-4 h-4" /> Remove
              </button>
            )}
          </div>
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

  const onCode = useCallback((text, format) => {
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
    update((d) => ({ ...d, serials: next }))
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

  return (
    <div className="space-y-3">
      <div className="bg-white rounded-xl border p-3">
        <div className="flex items-center justify-between mb-2">
          <div className="font-medium text-sm">Panel serial numbers <span className="text-red-600">*</span></div>
          <div className="text-sm text-gray-600">{filled}/{slots}</div>
        </div>
        <button type="button" onClick={() => setScan({})}
          className="w-full py-3 mb-2 rounded-xl bg-[#1a3a2a] text-white font-semibold flex items-center justify-center gap-2">
          <ScanLine className="w-5 h-5" /> Scan panels
        </button>
        <ol className="divide-y">
          {Array.from({ length: slots }, (_, i) => {
            const s = serials[i]
            const labelPhoto = draft.photos[`label_${i + 1}`]
            return (
              <li key={i} className="py-2 flex items-center gap-2 text-sm">
                <span className="w-7 text-gray-500">{i + 1}.</span>
                <div className="flex-1 min-w-0">
                  {s?.how === 'scan' && <span className="font-mono break-all">{s.value}</span>}
                  {s?.how === 'photo' && (
                    <span className="flex items-center gap-2">
                      <Thumb photo={labelPhoto} className="w-10 h-10" />
                      <span className="text-gray-600">Label photo{labelPhoto && !labelPhoto.uploaded ? ' (waiting to upload)' : ''}</span>
                    </span>
                  )}
                  {!s && <span className="text-gray-400">not scanned</span>}
                  {s?.how === 'scan' && shapeWarning(s.value, shape) && <div className="text-xs text-amber-700">Check: {shapeWarning(s.value, shape)}</div>}
                </div>
                {s ? (
                  <button type="button" onClick={() => clearSlot(i)} className="p-2 text-red-700" aria-label="Clear"><Trash2 className="w-4 h-4" /></button>
                ) : (
                  <>
                    <button type="button" onClick={() => setScan({ slot: i + 1 })} className="p-2 text-[#1a3a2a]" aria-label="Scan this panel"><ScanLine className="w-5 h-5" /></button>
                    <button type="button" onClick={() => setLabelFor(i + 1)} className="p-2 text-gray-700" aria-label="Photo of label"><Camera className="w-5 h-5" /></button>
                  </>
                )}
              </li>
            )
          })}
        </ol>
        <div className="text-xs text-gray-500 mt-2">
          Label won't scan? Tap <Camera className="w-3.5 h-3.5 inline" /> on that panel and take a clear photo of its label; the office will read it.
        </div>
        <button type="button" onClick={changeCount} className="text-sm text-[#1a3a2a] underline mt-2">
          Panel count is different?{draft.count ? ` (site: ${draft.count}, record: ${info.customer.panels || '—'})` : ''}
        </button>
      </div>

      <GeoPhotoSlot photo={draft.photos.installation} customerName={info.customer.name} update={update} />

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

function WiringEditor({ draft, update }) {
  return (
    <div className="space-y-3">
      <div className="text-sm text-gray-600">All photos are optional for now. Sending marks the wiring work done.</div>
      {WIRING_SLOTS.map(([slot, label]) => (
        <PhotoSlot key={slot} label={label} photo={draft.photos[slot]}
          onPhoto={setPhoto(update, slot)} onRemove={removePhoto(update, slot)}>
          {slot.startsWith('other_') && (
            <input type="text" maxLength={40} placeholder="What is it? (e.g. Earthing pit 2)"
              value={draft.labels?.[slot] || ''}
              onChange={(e) => { const v = e.target.value; update((d) => ({ ...d, labels: { ...d.labels, [slot]: v } })) }}
              className="w-full mb-2 px-3 py-2 border rounded-lg text-sm" />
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

  const onCode = useCallback((text, format) => {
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
    update((d) => ({ ...d, serial: { how: 'scan', value, format } }))
    return { ok: true, message: warn ? `Saved — check: ${warn}` : 'Saved', done: true }
  }, [shape, update])

  return (
    <div className="space-y-3">
      <div className="bg-white rounded-xl border p-3">
        <div className="font-medium text-sm mb-2">Inverter serial number <span className="text-red-600">*</span></div>
        {s?.how === 'scan' && (
          <div className="flex items-center gap-2 mb-2">
            <div className="flex-1 font-mono text-lg font-bold break-all">{s.value}</div>
            <button type="button" onClick={() => update((d) => ({ ...d, serial: null }))} className="p-2 text-red-700"><Trash2 className="w-4 h-4" /></button>
          </div>
        )}
        {s?.how === 'scan' && shapeWarning(s.value, shape) && <div className="text-xs text-amber-700 mb-2">Check: {shapeWarning(s.value, shape)}</div>}
        {s?.how === 'photo' && (
          <div className="flex items-center gap-2 mb-2">
            <Thumb photo={draft.photos.label} className="w-16 h-16" />
            <div className="flex-1 text-sm text-gray-600">Label photo — the office will read it</div>
            <button type="button" onClick={() => update((d) => { const photos = { ...d.photos }; delete photos.label; return { ...d, serial: null, photos } })} className="p-2 text-red-700"><Trash2 className="w-4 h-4" /></button>
          </div>
        )}
        <button type="button" onClick={() => setScanning(true)}
          className="w-full py-3 rounded-xl bg-[#1a3a2a] text-white font-semibold flex items-center justify-center gap-2">
          <ScanLine className="w-5 h-5" /> {s ? 'Scan again' : 'Scan serial'}
        </button>
        <div className="text-xs text-gray-500 mt-2">Scan the barcode under MODEL (not the WiFi QR codes). Won't scan? Tap “Can't scan” for a photo of the label.</div>
      </div>
      <PhotoSlot label="Inverter photo" required photo={draft.photos.inverter}
        onPhoto={setPhoto(update, 'inverter')} onRemove={removePhoto(update, 'inverter')}>
        <div className="text-xs text-gray-500 mb-2">The whole inverter, with its brand and model.</div>
      </PhotoSlot>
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
