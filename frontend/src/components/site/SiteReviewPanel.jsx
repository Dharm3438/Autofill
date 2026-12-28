import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle, Camera, Check, CheckCircle2, ClipboardCopy, Download, EyeOff, FileUp, Link2, Loader2, MapPin, ScanText, Trash2, Unlock, Wrench, X,
} from 'lucide-react'
import toast from 'react-hot-toast'
import {
  applySitePhoto, cancelSiteLink, clearSiteOwner, editSiteInverter, editSitePanels, getSiteWork, markPanelsLooked,
  markSiteNotOpened, markSiteOpened, rotateSitePhoto,
} from '../../api/site'
import InstallationModal from '../InstallationModal'
import UploadsModal from '../UploadsModal'
import { useAuth } from '../../context/AuthContext'
import { PERM } from '../../utils/access'
import PhotoViewer from './PhotoViewer'
import ResetSiteModal from './ResetSiteModal'
import { inverterFile } from '../../utils/inverterPhoto'
import { downloadFile } from '../../utils/share'
import { shownPhotos } from '../../utils/siteShare'
import { RESET_SCOPES } from '../../utils/siteReset'
import { keepTyped } from '../../utils/serialEdits'
import { useConfirm } from '../../utils/useConfirm'
import { PART_LABELS, dcrDoneMessage, ddmm, day, jobStateText, when } from '../../utils/siteWork'

// Site work → one customer (opens from a row): the customer's basics, what
// needs a look, a line per job, the workers' open links (Copy / Cancel), then
// what each part sent — photos (big viewer: zoom, rotate, saved), panel and
// inverter serials to read / correct, the installation photo's location —
// and Reset at the bottom. Backend: GET /api/site-work/{id} (routers/site.py).

const PHOTO_PARTS = ['structure', 'grouting', 'painting']
const SLOT_NAMES = {
  photo_1: 'Photo 1', photo_2: 'Photo 2', extra_1: 'Extra 1', extra_2: 'Extra 2',
  installation: 'Installation photo', joined: 'Inverter + serial number', inverter: 'Inverter', label: 'Serial number sticker', gen_meter: 'Generation meter',
  acdb_dcdb: 'ACDB + DCDB', acdb: 'ACDB', dcdb: 'DCDB', earthing: 'Earthing', other_1: 'Other 1', other_2: 'Other 2', other_3: 'Other 3',
}
const slotName = (slot, labels = {}) => labels[slot] || SLOT_NAMES[slot] || slot.replace('label_', 'Panel label ')

// How the office turned a photo (saved per photo, `rotations` per part).
const rotKey = (part, slot) => `${part}/${slot}`
const turnStyle = (deg) => (deg ? { transform: `rotate(${deg}deg)` } : undefined)

const btn = 'inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-transparent text-[13px] font-semibold text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 disabled:opacity-40'
const primary = 'inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[#1a3a2a] dark:bg-emerald-600 text-white text-[13px] font-semibold disabled:opacity-40'
const input = 'font-mono px-2 py-1.5 rounded-lg border border-gray-200 dark:border-white/10 text-[13px] bg-white dark:bg-transparent text-gray-900 dark:text-gray-100 uppercase'
const heading = 'text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400 mb-2'
const card = 'rounded-xl border border-gray-200 dark:border-white/10 p-4'

// Photos as tiles; a click opens them big on this page (PhotoViewer).
function PhotoGrid({ part, photos, labels = {}, rot = {}, onOpen }) {
  const entries = Object.entries(photos || {})
  if (!entries.length) return <div className="text-sm text-gray-400">No photos</div>
  const items = entries.map(([slot, url]) => ({ key: slot, part, url, label: slotName(slot, labels), rotate: rot[rotKey(part, slot)] || 0 }))
  return (
    <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
      {items.map((it, i) => (
        <button key={it.key} type="button" onClick={() => onOpen(items, i)} className="block text-left">
          {it.url
            ? <img src={it.url} alt="" loading="lazy" style={turnStyle(it.rotate)} className="w-full aspect-square object-cover rounded-lg bg-gray-100 dark:bg-white/5" />
            : <div className="w-full aspect-square rounded-lg bg-gray-100 dark:bg-white/5" />}
          <div className="text-[11px] text-gray-600 dark:text-gray-400 mt-0.5 truncate">{it.label}</div>
        </button>
      ))}
    </div>
  )
}

// Where the installation photo was taken (sent with it from the site page).
function GeoLine({ geo, pin }) {
  if (!geo) return null
  if (geo.lat == null) {
    return <div className="text-xs text-amber-700 dark:text-amber-400 mt-1.5 flex items-center gap-1"><MapPin className="w-3.5 h-3.5" /> {geo.source === 'gallery' ? 'Picked from the gallery (GPS camera app), no GPS data in the file: check the stamp on the photo' : `No location: ${geo.reason || 'GPS was off'}`}</div>
  }
  const map = `https://www.openstreetmap.org/?mlat=${geo.lat}&mlon=${geo.lng}#map=17/${geo.lat}/${geo.lng}`
  return (
    <div className="text-xs text-gray-600 dark:text-gray-400 mt-1.5 space-y-0.5">
      <div className="flex items-start gap-1"><MapPin className="w-3.5 h-3.5 mt-px shrink-0" />
        <span>{geo.address || geo.place || 'Location'}{geo.postcode ? ` · PIN ${geo.postcode}` : ''}{pin && geo.postcode && geo.postcode !== pin ? ` (customer ${pin})` : ''}</span>
      </div>
      <div className="pl-[18px]">
        {geo.lat.toFixed(6)}, {geo.lng.toFixed(6)}{geo.accuracy ? ` · ±${geo.accuracy} m` : ''}
        {geo.taken_at ? ` · ${when(geo.taken_at)}` : ''}
        {' · '}<a href={map} target="_blank" rel="noreferrer" className="underline">Open map</a>
        {geo.source === 'camera_app' ? ' · phone camera app' : geo.source === 'gallery' ? ' · picked from gallery (GPS camera app)' : geo.source === 'site' ? ' · site location, copied from the installation photo' : ''}
      </div>
    </div>
  )
}

function Fact({ label, children }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] text-gray-500 dark:text-gray-400">{label}</div>
      <div className="text-[13px] font-semibold text-gray-900 dark:text-gray-100 truncate">{children || <span className="text-gray-400 font-normal">—</span>}</div>
    </div>
  )
}

export default function SiteReviewPanel({ customerId, canManage, onClose, onChanged }) {
  const [d, setD] = useState(null)
  const [panelEdits, setPanelEdits] = useState(null)   // [value per slot]
  const [inv, setInv] = useState('')
  const [busy, setBusy] = useState(false)
  const [manage, setManage] = useState(false)
  const [uploadDcr, setUploadDcr] = useState(false)
  const { can } = useAuth()
  const [viewer, setViewer] = useState(null)   // {items, index, kind: 'panels' | 'inverter' | null}
  const [resetScope, setResetScope] = useState(null)   // RESET_SCOPES key
  const [confirm, dialog] = useConfirm()
  // Photo rotations ({part/slot: degrees}); a turn is saved ~0.6 s after the
  // last click on that photo, so several clicks are one save.
  const [rot, setRot] = useState({})
  const rotTimers = useRef({})

  // A fresh copy from the server. It can land while someone is typing (e.g. the
  // "looked at" answer), so serials not saved yet stay in their boxes.
  const saved = useRef(null)   // the serials last shown: {customerId, panels, inverter}
  const show = useCallback((data) => {
    const before = saved.current?.customerId === customerId ? saved.current : null
    const now = { customerId, panels: data.panel_rows.map((r) => r.value || ''), inverter: data.inverter?.value || '' }
    saved.current = now
    setD(data)
    setRot((before) => {
      const next = {}
      for (const [part, p] of Object.entries(data.parts || {})) {
        for (const [slot, deg] of Object.entries(p?.rotations || {})) next[rotKey(part, slot)] = deg
      }
      for (const k of Object.keys(rotTimers.current)) next[k] = before[k] || 0   // not saved yet: keep it
      return next
    })
    setPanelEdits((typed) => (before ? now.panels.map((v, i) => keepTyped(typed?.[i], before.panels[i], v)) : now.panels))
    setInv((typed) => (before ? keepTyped(typed, before.inverter, now.inverter) : now.inverter))
  }, [customerId])

  // The page passes a new onClose on every render; it must not reload the panel.
  const closeRef = useRef(onClose)
  useEffect(() => { closeRef.current = onClose }, [onClose])

  const load = useCallback(() => getSiteWork(customerId)
    .then(({ data }) => show(data.data))
    .catch((e) => {
      toast.error(e.response?.data?.detail || 'Could not load')
      closeRef.current()
    }), [customerId, show])
  useEffect(() => { load() }, [load])

  // Remember that this user opened it, and which sends were on screen: a part
  // sent (again) later shows the customer as new on the list.
  const seen = d && JSON.stringify(Object.fromEntries(
    Object.entries(d.parts).filter(([, p]) => p).map(([part, p]) => [part, p.sent_at])))
  useEffect(() => {
    if (!seen || seen === '{}') return
    markSiteOpened(customerId, JSON.parse(seen)).then(onChanged).catch(() => { /* stays "not opened" */ })
  }, [customerId, seen, onChanged])

  async function notOpened() {
    try {
      await markSiteNotOpened(customerId)
      onChanged()
      onClose()
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Could not save')
    }
  }

  // Opening the installation photo / the panel labels counts as looking at
  // them: the photo and serial notes under "Needs a look" go away (a new photo
  // or a corrected serial is flagged again if it still needs it).
  const looked = useRef(false)
  useEffect(() => { looked.current = false }, [customerId])
  const markLooked = useCallback(() => {
    if (looked.current || d?.looked) return
    looked.current = true
    markPanelsLooked(customerId).then(({ data }) => { show(data.data); onChanged() }).catch(() => { looked.current = false })
  }, [customerId, d, show, onChanged])

  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape' && !viewer && !resetScope && !manage) onClose() }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onClose, viewer, resetScope, manage])

  async function act(fn, okText) {
    setBusy(true)
    try {
      const { data } = await fn()
      show(data.data)
      toast.success(data.message || okText)
      onChanged()
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Could not save')
      if (e.response?.status === 409) load()
    } finally {
      setBusy(false)
    }
  }

  function rotatePhoto(item, deg) {
    if (!item.part) return
    const k = rotKey(item.part, item.key)
    setRot((r) => ({ ...r, [k]: deg }))
    clearTimeout(rotTimers.current[k])
    rotTimers.current[k] = setTimeout(() => {
      delete rotTimers.current[k]
      rotateSitePhoto(customerId, item.part, item.key, deg)
        .catch((e) => toast.error(e.response?.data?.detail || 'Could not save the rotation'))
    }, 600)
  }

  if (!d) {
    return <Drawer onClose={onClose}><div className="flex items-center gap-2 text-gray-500 p-6"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div></Drawer>
  }

  const { parts, customer: c } = d
  const base = d.panel_rows.map((r) => r.value || null)
  const changedSlots = d.panel_rows.filter((r, i) => (panelEdits[i] || '').trim().toUpperCase() !== (r.value || '')).map((r) => r.slot)

  async function savePanels() {
    const ok = await confirm({
      title: 'Save panel serials?',
      body: (
        <ul className="text-sm space-y-1">
          {changedSlots.map((slot) => (
            <li key={slot}>Panel {slot}: <span className="font-mono">{base[slot - 1] || '—'}</span> → <span className="font-mono font-semibold">{(panelEdits[slot - 1] || '').toUpperCase() || '—'}</span></li>
          ))}
        </ul>
      ),
      confirmLabel: 'Save',
    })
    if (ok) act(() => editSitePanels(customerId, panelEdits.map((v) => v.trim() || null), base), 'Saved')
  }

  async function saveInverter() {
    const ok = await confirm({
      title: 'Save inverter serial?',
      body: <span className="text-sm">Saved as the customer&apos;s inverter serial: <span className="font-mono">{c.inverter_sr_no || '—'}</span> → <span className="font-mono font-semibold">{inv.toUpperCase()}</span></span>,
      confirmLabel: 'Save',
    })
    if (ok) act(() => editSiteInverter(customerId, inv, d.inverter?.value ?? null), 'Saved')
  }

  async function copySerials() {
    const values = d.panel_rows.map((r) => r.value).filter(Boolean)
    if (values.length < d.panel_rows.length) toast(`${d.panel_rows.length - values.length} still to read from photo`, { icon: '⚠️' })
    try {
      await navigator.clipboard.writeText(values.join('\n'))
      toast.success(`${values.length} serials copied`)
    } catch {
      toast.error('Could not copy')
    }
  }

  async function copyUrl(url) {
    try {
      await navigator.clipboard.writeText(url)
      toast.success('Link copied')
    } catch {
      toast.error(url, { duration: 10000 })
    }
  }

  async function cancelLink(name) {
    const ok = await confirm({
      title: `Cancel ${name}'s link?`,
      body: `It stops opening at once. What ${name} already sent stays. Tap Send on the Today page to give them a new link.`,
      confirmLabel: 'Cancel link', tone: 'danger',
    })
    if (!ok) return
    setBusy(true)
    try {
      await cancelSiteLink(customerId, name)
      toast.success('Link cancelled')
      onChanged()
      await load()
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Could not cancel')
    } finally {
      setBusy(false)
    }
  }

  async function clearOwner(part) {
    const ok = await confirm({
      title: `Let anyone send ${PART_LABELS[part]} again?`,
      body: `${parts[part].worker} sent it. The next worker to send it from the link becomes its owner. What was sent stays until then.`,
      confirmLabel: 'Allow', tone: 'danger',
    })
    if (ok) act(() => clearSiteOwner(customerId, part), 'Done')
  }

  // Every panel's label photo, big, with the serial box under each (type or
  // correct, Enter = next): label photos to read, and the frame each scanned
  // serial was read from, to check the scan against the label.
  const labelItems = d.panel_rows
    .map((r, idx) => ({ r, idx }))
    .filter(({ r }) => r.photo && parts.panels?.photos?.[r.photo])
    .map(({ r, idx }) => ({
      key: r.photo, part: 'panels', rotate: rot[rotKey('panels', r.photo)] || 0, url: parts.panels.photos[r.photo], idx,
      label: `Panel ${r.slot} · ${r.how === 'scan' ? `scanned ${r.value || ''}${r.read_by_office ? ' (edited)' : ''}` : 'label photo'}`,
    }))
  const unread = labelItems.filter((it) => !(panelEdits[it.idx] || '').trim())
  const scannedWithPhoto = d.panel_rows.filter((r) => r.how === 'scan' && r.photo).length
  const openLabels = (key) => {
    const start = key ? labelItems.findIndex((it) => it.key === key) : labelItems.indexOf(unread[0] || labelItems[0])
    markLooked()
    setViewer({ items: labelItems, index: Math.max(start, 0), kind: 'panels' })
  }
  const inverterItems = parts.inverter
    ? Object.entries(shownPhotos(parts.inverter.photos)).sort(([a]) => (a === 'label' ? -1 : 1))
      .map(([slot, url]) => ({ key: slot, part: 'inverter', rotate: rot[rotKey('inverter', slot)] || 0, url, label: slotName(slot) }))
    : []

  // One file: the joined photo, or the two joined now (sent before the phone did it).
  const inverterFiles = ((ph) => (ph.joined ? ['joined'] : ph.inverter && ph.label ? ['inverter', 'label'] : [])
    .map((key) => ({ key, url: ph[key] })))(parts.inverter?.photos || {})
  const downloadButton = (files, geos = {}) => (
    <button type="button" disabled={busy} className={`${btn} mt-2`}
      onClick={async () => {
        const known = Object.fromEntries(Object.entries(geos).filter(([, g]) => g?.lat != null))
        try { downloadFile(await inverterFile(files, known, d.inverter_file_name)) } catch (e) { toast.error(e.message) }
      }}>
      <Download className="w-3.5 h-3.5" /> Download photo
    </button>
  )

  function viewerField(item, { next, last }) {
    if (viewer?.kind === 'panels') {
      const row = d.panel_rows[item.idx]
      return (
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm font-medium text-gray-700 dark:text-gray-300 w-20">Panel {row.slot}</label>
          <input autoFocus key={item.key} value={panelEdits[item.idx]} placeholder="Type the serial on this label"
            onFocus={(e) => e.target.select()}
            onChange={(e) => { const v = e.target.value; setPanelEdits((pe) => pe.map((x, j) => (j === item.idx ? v : x))) }}
            onKeyDown={(e) => { if (e.key === 'Enter' && !last) next() }}
            className="flex-1 min-w-[200px] font-mono px-3 py-2 rounded-lg border text-base uppercase dark:bg-transparent" />
          <span className="text-xs text-gray-500">{last ? 'Last label' : 'Enter = next label'}</span>
        </div>
      )
    }
    if (viewer?.kind === 'inverter' && ['label', 'joined'].includes(item.key)) {
      return (
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm font-medium text-gray-700 dark:text-gray-300">Inverter serial</label>
          <input autoFocus value={inv} onChange={(e) => setInv(e.target.value)} placeholder="Type the serial on this label"
            className="flex-1 min-w-[200px] font-mono px-3 py-2 rounded-lg border text-base uppercase dark:bg-transparent" />
          <button type="button" disabled={busy || !inv.trim() || inv.trim().toUpperCase() === (d.inverter.value || '')}
            onClick={saveInverter} className="px-3 py-2 rounded-lg bg-[#1a3a2a] text-white text-sm disabled:opacity-40">Save</button>
        </div>
      )
    }
    return null
  }

  const viewerFooter = viewer?.kind === 'panels' && (
    <div className="flex items-center justify-between gap-2 text-sm">
      <span className="text-gray-500">
        {unread.length ? `${unread.length} still to type · ` : ''}check each serial against its label
      </span>
      <button type="button" disabled={!changedSlots.length || busy} onClick={savePanels}
        className="px-3 py-1.5 rounded-lg bg-[#1a3a2a] text-white disabled:opacity-40">Save serials{changedSlots.length ? ` (${changedSlots.length})` : ''}</button>
    </div>
  )

  // A part's title line: who sent it, when, how many times, the work day,
  // and "Let someone else send".
  const partHead = (p, title = PART_LABELS[p], big = false) => (
    <div className="mb-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className={big ? 'text-[15px] font-bold text-gray-900 dark:text-gray-100' : 'text-[13px] font-bold text-gray-900 dark:text-gray-100'}>{title}</h3>
        {parts[p] && !parts[p].owner_cleared && (
          <button type="button" onClick={() => clearOwner(p)} className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-800 dark:hover:text-gray-200 underline-offset-2 hover:underline">
            <Unlock className="w-3.5 h-3.5" /> Let someone else send
          </button>
        )}
      </div>
      {parts[p] ? (
        <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
          By <b className="text-gray-700 dark:text-gray-300">{parts[p].worker}</b> · {when(parts[p].sent_at)}{parts[p].send_count > 1 ? ` · sent ${parts[p].send_count} times` : ''}
          {parts[p].work_day && <> · work done <b className="text-gray-700 dark:text-gray-300" title="The day the photos were taken: the step is ticked with it">{parts[p].work_day.split('-').reverse().join('-')}</b></>}
        </div>
      ) : <div className="text-xs text-gray-400 mt-0.5">Not sent yet</div>}
    </div>
  )

  const resetScopes = [PHOTO_PARTS.some((k) => parts[k]) && 'structure_work', parts.panels && 'panels', (parts.wiring || parts.inverter) && 'wiring_inverter', 'all'].filter(Boolean)

  return (
    <Drawer onClose={onClose}>
      {/* Header: the customer's basics */}
      <div className="px-5 pt-4 pb-3 border-b border-gray-200 dark:border-white/10">
        <div className="flex items-start gap-3 flex-wrap sm:flex-nowrap relative">
          <div className="flex-1 min-w-0 basis-full pr-10 sm:basis-0 sm:pr-0">
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100 truncate">{c.name}</h2>
            <div className="text-[13px] text-gray-500 dark:text-gray-400">
              {c.city}{c.city && c.phone ? ' · ' : ''}
              {c.phone && <a href={`tel:${c.phone}`} className="underline-offset-2 hover:underline">{c.phone}</a>}
            </div>
            {(c.address || c.pin) && (
              <div className="text-[13px] text-gray-500 dark:text-gray-400 truncate" title={[c.address, c.pin].filter(Boolean).join(' - ')}>
                {[c.address, c.pin].filter(Boolean).join(' - ')}
              </div>
            )}
            {c.email && (
              <div className="text-[13px] text-gray-500 dark:text-gray-400 truncate">
                <a href={`mailto:${c.email}`} className="underline-offset-2 hover:underline">{c.email}</a>
              </div>
            )}
          </div>
          {seen !== '{}' && (
            <button type="button" onClick={notOpened} title="Mark not opened: close it and keep it under Not opened, to come back to"
              aria-label="Mark not opened"
              className={btn}><EyeOff className="w-4 h-4" /></button>
          )}
          {can(PERM.UPLOADS_MANAGE) && (
            <button type="button" onClick={() => setUploadDcr(true)} className={btn}><FileUp className="w-4 h-4" /> Upload DCR</button>
          )}
          {canManage && (
            <button type="button" onClick={() => setManage(true)} className={btn}><Wrench className="w-4 h-4" /> Open Manage</button>
          )}
          <button type="button" onClick={onClose} aria-label="Close" className="absolute top-0 right-0 sm:static shrink-0 w-8 h-8 flex items-center justify-center rounded-lg border border-gray-200 dark:border-white/10 text-gray-500 hover:text-gray-900 dark:hover:text-gray-100"><X className="w-4 h-4" /></button>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2 mt-3">
          <Fact label="Consumer no">{c.consumer_no}</Fact>
          <Fact label="NP application">{c.np_no}</Fact>
          <Fact label="Dealer">{c.dealer}</Fact>
          <Fact label="System">{[c.kw ? `${c.kw} kW` : '', c.type].filter(Boolean).join(' · ')}</Fact>
          <Fact label="Inverter">{c.inverter}</Fact>
          <Fact label="Panels">{c.panels}</Fact>
          <Fact label="Site location">{d.location && (
            <a href={`https://www.google.com/maps?q=${d.location.lat},${d.location.lng}`} target="_blank" rel="noreferrer"
              className="underline" title={d.location.accuracy ? `± ${Math.round(d.location.accuracy)} m` : undefined}>
              {d.location.lat.toFixed(5)}, {d.location.lng.toFixed(5)}</a>
          )}</Fact>
        </div>
      </div>

      <div className="p-5 space-y-5 overflow-y-auto flex-1">
        {d.attention.length > 0 && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200 text-[13px] px-3 py-2.5">
            <div className="font-bold mb-0.5">Needs a look</div>
            {d.attention.map((a) => <div key={a} className="flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />{a}</div>)}
          </div>
        )}

        {/* One line per job */}
        <section>
          <h3 className={heading}>Jobs</h3>
          <ul className="rounded-xl border border-gray-200 dark:border-white/10 divide-y divide-gray-100 dark:divide-white/5 text-[13px]">
            {(d.jobs || []).map((j) => {
              const [text, tone] = jobStateText(j)
              return (
                <li key={j.part} className="grid grid-cols-[7.5rem_minmax(0,1fr)] sm:grid-cols-[8rem_8.5rem_minmax(0,1fr)] gap-x-3 gap-y-0.5 items-center px-3 py-2">
                  <b className="font-semibold text-gray-900 dark:text-gray-100">{PART_LABELS[j.part]}</b>
                  <span className="truncate text-gray-700 dark:text-gray-300">{j.worker || <span className="text-gray-400">No worker</span>}</span>
                  <span className="col-span-2 sm:col-span-1">
                    <span className={tone}>{text}</span>
                    {j.step && j.status === 'sent' && (
                      <span className="text-gray-500 dark:text-gray-400"> · step done {ddmm(j.step.date)}{j.step.by ? ` by ${j.step.by}` : ''}{!j.step.all ? ' (part)' : ''}</span>
                    )}
                    {!j.step && j.status !== 'none' && <span className="text-gray-400"> · step not ticked</span>}
                  </span>
                </li>
              )
            })}
          </ul>
        </section>

        {/* The workers' open links */}
        <section>
          <h3 className={heading}>Site links</h3>
          {!d.links?.length ? (
            <div className="text-sm text-gray-400">No link open. Assign a worker on the Today page and tap Send.</div>
          ) : (
            <ul className="rounded-xl border border-gray-200 dark:border-white/10 divide-y divide-gray-100 dark:divide-white/5 text-[13px]">
              {d.links.map((l) => (
                <li key={l.url} className="px-3 py-2 flex items-center gap-3">
                  <Link2 className="w-4 h-4 text-gray-400 shrink-0" />
                  <div className="flex-1 min-w-0">
                    <div className="font-semibold text-gray-900 dark:text-gray-100">{l.worker}
                      <span className="font-normal text-gray-500 dark:text-gray-400"> · {l.scoped ? (l.jobs.map((k) => PART_LABELS[k] || k).join(', ') || 'no jobs') : 'every job (old link)'}</span>
                    </div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">
                      Sent {day(l.sent_at)} · {l.opened_at ? `opened ${day(l.opened_at)}` : 'not opened'} · open until {day(l.expires_at)}
                    </div>
                  </div>
                  <button type="button" onClick={() => copyUrl(l.url)} className={btn}>Copy</button>
                  <button type="button" disabled={busy} onClick={() => cancelLink(l.worker)}
                    className="inline-flex items-center h-8 px-3 rounded-lg border border-red-200 dark:border-red-500/30 text-[13px] font-semibold text-red-700 dark:text-red-300 disabled:opacity-40">Cancel</button>
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-gray-500 dark:text-gray-400 mt-1.5">New links are made by Send on the Today page (or Assign → Send in Manage).</p>
        </section>

        {/* Panels */}
        <section className={card}>
          {partHead('panels', 'Panels', true)}
          {parts.panels && (
            <>
              <PhotoGrid part="panels" rot={rot} photos={Object.fromEntries(Object.entries(parts.panels.photos).filter(([s]) => s === 'installation'))}
                onOpen={(items, index) => { markLooked(); setViewer({ items, index, kind: null }) }} />
              <GeoLine geo={parts.panels.geo} pin={c.pin} />
              {d.photo_waiting && (
                <div className="mt-2 text-[13px] flex flex-wrap items-center gap-2">
                  <span className="text-amber-700 dark:text-amber-400">The office had already uploaded an installation photo; it was kept.</span>
                  <button type="button" disabled={busy} onClick={() => act(() => applySitePhoto(customerId), 'Replaced')} className={btn}>Use this one instead</button>
                </div>
              )}
              <div className="mt-3 space-y-1.5">
                {d.panel_rows.map((r, i) => (
                  <div key={r.slot} className="grid grid-cols-[1.25rem_minmax(0,1fr)_auto] gap-2 items-start">
                    <span className="text-[13px] text-gray-500 pt-1.5">{r.slot}</span>
                    <div>
                      <input value={panelEdits[i]} aria-label={`Panel ${r.slot} serial`}
                        onChange={(e) => { const v = e.target.value; setPanelEdits((p) => p.map((x, j) => (j === i ? v : x))) }}
                        placeholder={r.how === 'photo' ? 'Type from the label photo' : ''}
                        className={`w-full ${input} ${!r.value ? '!border-amber-400 bg-amber-50 dark:bg-amber-500/10' : r.warnings.length ? '!border-amber-300' : ''}`} />
                      {r.warnings.map((w) => <div key={w} className="text-xs text-amber-700 dark:text-amber-400 mt-0.5">{w}</div>)}
                    </div>
                    <div className="flex items-center gap-2 text-xs text-gray-500 pt-0.5">
                      {r.photo && parts.panels.photos[r.photo] && (
                        <button type="button" onClick={() => openLabels(r.photo)} title={r.how === 'scan' ? 'Open big: check the scan against the label' : 'Open big and type the serial'}>
                          <img src={parts.panels.photos[r.photo]} alt="label" loading="lazy" style={turnStyle(rot[rotKey('panels', r.photo)])} className="w-14 h-8 object-cover rounded" />
                        </button>
                      )}
                      {r.how === 'photo' ? (
                        <span className="flex items-center gap-1 w-24 text-amber-700 dark:text-amber-400"><Camera className="w-3.5 h-3.5" /> photo only</span>
                      ) : (
                        <span className="flex items-center gap-1 w-24 text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="w-3.5 h-3.5" /> scanned{r.read_by_office ? ' · edited' : ''}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
              {d.dcr_missing.length > 0 && (
                <div className="text-xs text-red-700 dark:text-red-400 mt-2">In the DCR but not sent from site: {d.dcr_missing.join(', ')}</div>
              )}
              <div className="flex flex-wrap gap-2 mt-3">
                {labelItems.length > 0 && (
                  <button type="button" onClick={() => openLabels()} className={btn}><ScanText className="w-4 h-4" /> {scannedWithPhoto ? 'Check panel photos' : 'Read label photos'}{unread.length ? ` (${unread.length} to type)` : ` (${labelItems.length})`}</button>
                )}
                <button type="button" onClick={copySerials} className={btn}><ClipboardCopy className="w-4 h-4" /> Copy serials for portal</button>
                <button type="button" disabled={!changedSlots.length || busy} onClick={savePanels} className={primary}>
                  <Check className="w-4 h-4" /> Save serials{changedSlots.length ? ` (${changedSlots.length})` : ''}
                </button>
              </div>
            </>
          )}
        </section>

        {/* Wiring & inverter */}
        <section className={card}>
          <h3 className="text-[15px] font-bold text-gray-900 dark:text-gray-100 mb-3">Wiring &amp; inverter</h3>
          {partHead('inverter')}
          {parts.inverter && (
            <>
              {d.inverter.conflict && (
                <div className="text-[13px] text-amber-800 dark:text-amber-300 mb-2">
                  The customer already had <span className="font-mono">{d.inverter.conflict}</span>; the site sent <span className="font-mono">{d.inverter.value}</span>. Save the right one below.
                </div>
              )}
              <div className="flex gap-2">
                <input value={inv} onChange={(e) => setInv(e.target.value)} aria-label="Inverter serial"
                  placeholder={d.inverter.how === 'photo' ? 'Type from the label photo' : !d.inverter.value ? 'No serial sent from site' : ''}
                  className={`flex-1 ${input} ${!d.inverter.value ? '!border-amber-400 bg-amber-50 dark:bg-amber-500/10' : ''}`} />
                <button type="button" disabled={busy || !inv.trim() || (inv.trim().toUpperCase() === (d.inverter.value || '') && !d.inverter.conflict)} onClick={saveInverter} className={primary}>Save</button>
              </div>
              <div className="text-xs text-gray-500 dark:text-gray-400 mt-1 mb-2">Saved on the customer: <span className="font-mono">{c.inverter_sr_no || '—'}</span></div>
              {d.inverter.warnings.map((w) => <div key={w} className="text-xs text-amber-700 dark:text-amber-400 mb-1">{w}</div>)}
              <PhotoGrid part="inverter" rot={rot} photos={shownPhotos(parts.inverter.photos)}
                onOpen={(items, index) => setViewer({ items: inverterItems, index: Math.max(inverterItems.findIndex((it) => it.key === items[index].key), 0), kind: 'inverter' })} />
              <GeoLine geo={parts.inverter.geos?.inverter || parts.inverter.geos?.label} />
              {inverterFiles.length > 0 && downloadButton(inverterFiles, parts.inverter.geos)}
            </>
          )}
          {d.customer_photo && (
            <div className="mt-3">
              <div className="text-xs font-semibold text-gray-600 dark:text-gray-300 mb-1">{d.customer_photo.source === 'customer' ? 'From the customer (photo link)' : 'Added by the office (Inverter photos)'}</div>
              <button type="button" className="block" aria-label="Open the customer's inverter photo" onClick={() => window.open(d.customer_photo.url, '_blank', 'noopener')}>
                <img src={d.customer_photo.url} alt="Inverter, sent by the customer" loading="lazy" className="w-28 h-28 object-cover rounded-lg border border-gray-200 dark:border-white/10" />
              </button>
              <GeoLine geo={d.customer_photo.geo} />
              {d.customer_photo.url && downloadButton([{ key: 'joined', url: d.customer_photo.url }], { front: d.customer_photo.geo })}
            </div>
          )}
          <div className="mt-4">
            {partHead('wiring')}
            {parts.wiring && (
              <PhotoGrid part="wiring" rot={rot} photos={parts.wiring.photos} labels={parts.wiring.labels}
                onOpen={(items, index) => setViewer({ items, index, kind: null })} />
            )}
          </div>
        </section>

        {/* Structure, grouting, colour */}
        {PHOTO_PARTS.some((k) => parts[k]) && (
          <section className={card}>
            <h3 className="text-[15px] font-bold text-gray-900 dark:text-gray-100 mb-3">Structure, grouting, colour</h3>
            <div className="space-y-4">
              {PHOTO_PARTS.filter((k) => parts[k]).map((k) => (
                <div key={k}>
                  {partHead(k)}
                  <PhotoGrid part={k} rot={rot} photos={parts[k].photos} onOpen={(items, index) => setViewer({ items, index, kind: null })} />
                </div>
              ))}
            </div>
          </section>
        )}

        <p className="text-xs text-gray-500 dark:text-gray-400">Any photo opens big: zoom, drag, rotate (the rotation is saved), ← → between photos.</p>

        <section className="border-t border-gray-200 dark:border-white/10 pt-4">
          <h3 className="text-[14px] font-bold text-gray-900 dark:text-gray-100 mb-1">Something went wrong?</h3>
          <p className="text-xs text-gray-500 mb-2">Delete what was sent from site and untick the steps it ticked, so it can be sent again from blank.</p>
          <div className="flex flex-wrap gap-2">
            {resetScopes.map((k) => (
              <button key={k} type="button" disabled={busy} onClick={() => setResetScope(k)}
                className={`inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border text-[13px] font-semibold disabled:opacity-40 ${k === 'all'
                  ? 'border-red-300 dark:border-red-500/40 text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-500/10'
                  : 'border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-white/5'}`}>
                <Trash2 className="w-4 h-4" /> {RESET_SCOPES[k].label}
              </button>
            ))}
          </div>
        </section>
      </div>

      {resetScope && (
        <ResetSiteModal customerId={customerId} customerName={c.name} scope={resetScope}
          onClose={() => setResetScope(null)}
          onDone={(out) => {
            setResetScope(null)
            onChanged()
            if (out.anything_left) show(out.review)
            else onClose()
          }} />
      )}
      {viewer && (
        <PhotoViewer items={viewer.items} index={viewer.index} onClose={() => setViewer(null)} onRotate={rotatePhoto}
          field={viewer.kind ? viewerField : null} footer={viewerFooter || null} />
      )}
      {manage && (
        <InstallationModal customer={{ id: customerId, CONSUMER_NAME: c.name, CONSUMER_PHONE: c.phone, INSTALLATION_CITY: c.city }}
          onClose={() => setManage(false)} onChanged={() => { load(); onChanged() }} />
      )}
      {uploadDcr && (
        <UploadsModal only={['dcr']} dcrMessage={dcrDoneMessage(c)} customer={{ id: customerId, CONSUMER_NAME: c.name }}
          onClose={() => { setUploadDcr(false); load(); onChanged() }} />
      )}
      {dialog}
    </Drawer>
  )
}

function Drawer({ children, onClose }) {
  return (
    <div className="fixed inset-0 z-50 bg-black/30 flex justify-end" onClick={onClose}>
      <div className="bg-white dark:bg-[#121a16] w-full max-w-2xl h-full flex flex-col shadow-2xl" onClick={(e) => e.stopPropagation()}
        role="dialog" aria-modal="true">
        {children}
      </div>
    </div>
  )
}
