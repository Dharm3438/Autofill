import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle, Camera, Check, CheckCircle2, ChevronRight, ClipboardCopy, HardHat, Link2, Loader2, MapPin, RefreshCw,
  ScanText, Search, Trash2, Unlock, Wrench, X,
} from 'lucide-react'
import toast from 'react-hot-toast'
import {
  applySitePhoto, cancelSiteLink, clearSiteOwner, editSiteInverter, editSitePanels, getSiteWork, listSiteWork, rotateSitePhoto,
} from '../api/site'
import InstallationModal from '../components/InstallationModal'
import PhotoViewer from '../components/site/PhotoViewer'
import ResetSiteModal from '../components/site/ResetSiteModal'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { filterBySearch } from '../utils/search'
import { RESET_SCOPES } from '../utils/siteReset'
import { useConfirm } from '../utils/useConfirm'

// Site work (admin, `site:review`): one row per customer with a site link
// open or something sent from one, and under it a line per job (structure,
// grouting, colour, panels, inverter, wiring): who has it, how far it got
// (assigned → link sent → opened → photos sent) and the step's tick. Links are
// made by Send on the Today page; here the office checks what was sent, reads
// serials sent as a label photo, corrects anything, copies the panel serials
// for the portal (DCR), and copies / cancels links. Backend: routers/site.py.

const PARTS = {
  structure: 'Structure', grouting: 'Cement grouting', painting: 'Colour', panels: 'Panels', inverter: 'Inverter', wiring: 'Wiring',
}
const PHOTO_PARTS = ['structure', 'grouting', 'painting']
const SLOT_NAMES = {
  photo_1: 'Photo 1', photo_2: 'Photo 2', extra_1: 'Extra 1', extra_2: 'Extra 2',
  installation: 'Installation photo', inverter: 'Inverter', label: 'Inverter label', gen_meter: 'Generation meter',
  acdb_dcdb: 'ACDB + DCDB', acdb: 'ACDB', dcdb: 'DCDB', earthing: 'Earthing', other_1: 'Other 1', other_2: 'Other 2', other_3: 'Other 3',
}

const when = (iso) => (iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '')

const day = (iso) => (iso ? new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '')
const STATUS = {
  sent: ['Photos sent', 'bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300'],
  opened: ['Link opened', 'bg-sky-50 text-sky-800 dark:bg-sky-500/10 dark:text-sky-300'],
  link_sent: ['Link sent, not opened', 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300'],
  assigned: ['Assigned, link not sent', 'bg-gray-100 text-gray-600 dark:bg-white/5 dark:text-gray-300'],
}

export default function SiteWorkPage() {
  const { can } = useAuth()
  const [rows, setRows] = useState(null)
  const [filter, setFilter] = useState('attention')
  const [worker, setWorker] = useState('')
  const [search, setSearch] = useState('')
  const [openId, setOpenId] = useState(null)

  const load = useCallback(() => listSiteWork()
    .then(({ data }) => setRows(data.data.rows))
    .catch((e) => {
      toast.error(e.response?.data?.detail || 'Could not load site work')
      setRows([])
    }), [])
  useEffect(() => { load() }, [load])

  const workers = useMemo(() => [...new Set((rows || []).flatMap((r) => r.workers))].sort(), [rows])
  const counts = useMemo(() => ({
    attention: (rows || []).filter((r) => r.attention.length).length,
    waiting: (rows || []).filter((r) => r.waiting.length).length,
    all: rows?.length || 0,
  }), [rows])
  const shown = useMemo(() => {
    let list = rows || []
    if (filter === 'attention') list = list.filter((r) => r.attention.length)
    if (filter === 'waiting') list = list.filter((r) => r.waiting.length)
    if (worker) list = list.filter((r) => r.workers.includes(worker))
    return filterBySearch(list, search, (r) => [r.name, r.phone, r.city, ...r.workers])
  }, [rows, filter, worker, search])

  return (
    <div className="p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-gray-100 flex items-center gap-2"><HardHat className="w-5 h-5" /> Site work</h1>
          <p className="text-sm text-gray-500">Every customer with a site link, and each job under it. Sends are saved at once; check and correct here.</p>
        </div>
        <button type="button" onClick={load} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border text-sm"><RefreshCw className="w-4 h-4" /> Refresh</button>
      </div>

      <div className="flex flex-wrap items-center gap-2 mb-4">
        {[['attention', 'Needs a look'], ['waiting', 'Waiting for photos'], ['all', 'All']].map(([k, label]) => (
          <button key={k} type="button" onClick={() => setFilter(k)}
            className={`px-3 py-1.5 rounded-lg text-sm border ${filter === k ? 'bg-[#1a3a2a] text-white border-[#1a3a2a]' : 'bg-white dark:bg-transparent'}`}>{label} ({counts[k]})</button>
        ))}
        <select value={worker} onChange={(e) => setWorker(e.target.value)} className="px-3 py-1.5 rounded-lg border text-sm dark:bg-transparent">
          <option value="">Every worker</option>
          {workers.map((w) => <option key={w} value={w}>{w}</option>)}
        </select>
        <div className="relative">
          <Search className="w-4 h-4 absolute left-2.5 top-2 text-gray-400" />
          <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search customer"
            className="pl-8 pr-3 py-1.5 rounded-lg border text-sm dark:bg-transparent" />
        </div>
      </div>

      {rows === null ? (
        <div className="flex items-center gap-2 text-gray-500"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div>
      ) : !shown.length ? (
        <div className="text-gray-500 text-sm py-10 text-center">
          {filter === 'attention' ? 'Nothing needs a look.' : filter === 'waiting' ? 'No link is waiting for photos.'
            : 'No site links yet. Assign a worker on the Today page and tap Send.'}
        </div>
      ) : (
        <div className="space-y-3">
          {shown.map((r) => <CustomerRow key={r.id} r={r} worker={worker} onOpen={() => setOpenId(r.id)} />)}
        </div>
      )}

      {openId && <ReviewPanel customerId={openId} canManage={can(PERM.INSTALLATIONS_READ)}
        onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  )
}

// One customer: a header (name, how many jobs sent, what needs a look) and a
// line per job that has a worker or a tick; the jobs nobody has yet on one line.
function CustomerRow({ r, worker, onOpen }) {
  const lines = r.jobs.filter((j) => j.status !== 'none' || j.step)
  const idle = r.jobs.filter((j) => j.status === 'none' && !j.step).map((j) => PARTS[j.part])
  return (
    <div className="bg-white dark:bg-[#16201b] rounded-xl border dark:border-white/10 overflow-hidden">
      <button type="button" onClick={onOpen}
        className="w-full text-left px-4 py-3 hover:bg-gray-50 dark:hover:bg-white/5 flex flex-wrap items-center gap-x-4 gap-y-1">
        <div className="min-w-[180px] flex-1">
          <div className="font-semibold text-gray-900 dark:text-gray-100">{r.name}</div>
          <div className="text-xs text-gray-500">{[r.city, r.phone].filter(Boolean).join(' · ')}</div>
        </div>
        <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300">{r.sent} of {r.jobs.length} sent</span>
        {r.attention.length > 0 && (
          <span className="text-xs px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300">
            {r.attention.length} need{r.attention.length === 1 ? 's' : ''} a look
          </span>
        )}
        <span className="text-xs text-gray-500 w-20 text-right">{day(r.latest)}</span>
        <ChevronRight className="w-4 h-4 text-gray-400" />
      </button>
      {r.attention.length > 0 && (
        <div className="px-4 pb-2 -mt-1 text-xs text-amber-700 dark:text-amber-400 flex items-start gap-1">
          <AlertTriangle className="w-3.5 h-3.5 mt-px shrink-0" /> {r.attention.join(' · ')}
        </div>
      )}
      <ul className="border-t dark:border-white/10 divide-y dark:divide-white/5 text-[13px]">
        {lines.map((j) => {
          const [label, tone] = STATUS[j.status] || [null, '']
          const dim = worker && j.worker !== worker
          return (
            <li key={j.part} className={`pl-8 pr-4 py-2 grid grid-cols-[8rem_minmax(0,1fr)] sm:grid-cols-[9rem_8rem_minmax(0,1fr)_auto] gap-x-3 gap-y-1 items-center ${dim ? 'opacity-50' : ''}`}>
              <span className="font-medium text-gray-800 dark:text-gray-200">{PARTS[j.part]}</span>
              <span className="text-gray-600 dark:text-gray-300 truncate">{j.worker || <span className="text-gray-400">No worker</span>}</span>
              <span className="col-span-2 sm:col-span-1 flex flex-wrap items-center gap-1.5">
                {label && (
                  <span className={`px-2 py-0.5 rounded text-xs ${tone}`}>
                    {label}{j.status === 'sent' ? ` ${day(j.sent?.sent_at)}` : j.link_sent_at && j.status !== 'assigned' ? ` · ${day(j.link_sent_at)}` : ''}
                  </span>
                )}
                {j.sent && <span className="text-xs text-gray-500">{sentText(j.part, j.sent)}</span>}
              </span>
              <span className="col-span-2 sm:col-span-1 text-xs sm:text-right">
                {j.step ? (
                  <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                    <Check className="w-3.5 h-3.5" />Done {j.step.date ? j.step.date.split('-').reverse().join('-') : ''}{j.step.by ? ` by ${j.step.by}` : ''}{!j.step.all ? ' (part)' : ''}
                  </span>
                ) : <span className="text-gray-400">Step not ticked</span>}
              </span>
            </li>
          )
        })}
        {idle.length > 0 && <li className="pl-8 pr-4 py-1.5 text-xs text-gray-400">Nobody yet: {idle.join(', ')}</li>}
      </ul>
    </div>
  )
}

function sentText(part, s) {
  if (part === 'panels') return `${s.read}/${s.serials} serials · ${s.photos} photos`
  if (part === 'inverter') return s.serial ? `serial ${s.serial}` : 'photo only'
  return `${s.photos} photo${s.photos === 1 ? '' : 's'}`
}

const slotName = (slot, labels = {}) => labels[slot] || SLOT_NAMES[slot] || slot.replace('label_', 'Panel label ')

// How the office turned a photo (saved per photo, `rotations` per part).
const rotKey = (part, slot) => `${part}/${slot}`
const turnStyle = (deg) => (deg ? { transform: `rotate(${deg}deg)` } : undefined)

// Photos as tiles; a click opens them big on this page (PhotoViewer).
function PhotoGrid({ part, photos, labels = {}, rot = {}, onOpen }) {
  const entries = Object.entries(photos || {})
  if (!entries.length) return <div className="text-sm text-gray-400">No photos</div>
  const items = entries.map(([slot, url]) => ({ key: slot, part, url, label: slotName(slot, labels), rotate: rot[rotKey(part, slot)] || 0 }))
  return (
    <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
      {items.map((it, i) => (
        <button key={it.key} type="button" onClick={() => onOpen(items, i)} className="block text-left">
          {it.url ? <img src={it.url} alt="" style={turnStyle(it.rotate)} className="w-full aspect-square object-cover rounded-lg bg-gray-100" /> : <div className="w-full aspect-square rounded-lg bg-gray-100" />}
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
    return <div className="text-xs text-amber-700 mt-1 flex items-center gap-1"><MapPin className="w-3.5 h-3.5" /> {geo.source === 'gallery' ? 'Picked from the gallery (GPS camera app), no GPS data in the file: check the stamp on the photo' : `No location: ${geo.reason || 'GPS was off'}`}</div>
  }
  const map = `https://www.openstreetmap.org/?mlat=${geo.lat}&mlon=${geo.lng}#map=17/${geo.lat}/${geo.lng}`
  return (
    <div className="text-xs text-gray-600 dark:text-gray-400 mt-1 space-y-0.5">
      <div className="flex items-start gap-1"><MapPin className="w-3.5 h-3.5 mt-px shrink-0" />
        <span>{geo.address || geo.place || 'Location'}{geo.postcode ? ` · PIN ${geo.postcode}` : ''}{pin && geo.postcode && geo.postcode !== pin ? ` (customer ${pin})` : ''}</span>
      </div>
      <div className="pl-[18px]">
        {geo.lat.toFixed(6)}, {geo.lng.toFixed(6)}{geo.accuracy ? ` · ±${geo.accuracy} m` : ''}
        {geo.taken_at ? ` · ${when(geo.taken_at)}` : ''}
        {' · '}<a href={map} target="_blank" rel="noreferrer" className="underline">Open map</a>
        {geo.source === 'camera_app' ? ' · phone camera app' : geo.source === 'gallery' ? ' · picked from gallery (GPS camera app)' : ''}
      </div>
    </div>
  )
}

function ReviewPanel({ customerId, canManage, onClose, onChanged }) {
  const [d, setD] = useState(null)
  const [panelEdits, setPanelEdits] = useState(null)   // [value per slot]
  const [inv, setInv] = useState('')
  const [busy, setBusy] = useState(false)
  const [manage, setManage] = useState(false)
  const [viewer, setViewer] = useState(null)   // {items, index, kind: 'panels' | 'inverter' | null}
  const [resetScope, setResetScope] = useState(null)   // RESET_SCOPES key
  const [confirm, dialog] = useConfirm()
  // Photo rotations ({part/slot: degrees}); a turn is saved ~0.6 s after the
  // last click on that photo, so several clicks are one save.
  const [rot, setRot] = useState({})
  const rotTimers = useRef({})

  const show = useCallback((data) => {
    setD(data)
    setRot((before) => {
      const next = {}
      for (const [part, p] of Object.entries(data.parts || {})) {
        for (const [slot, deg] of Object.entries(p?.rotations || {})) next[rotKey(part, slot)] = deg
      }
      for (const k of Object.keys(rotTimers.current)) next[k] = before[k] || 0   // not saved yet: keep it
      return next
    })
    setPanelEdits(data.panel_rows.map((r) => r.value || ''))
    setInv(data.inverter?.value || '')
  }, [])

  const load = useCallback(() => getSiteWork(customerId)
    .then(({ data }) => show(data.data))
    .catch((e) => {
      toast.error(e.response?.data?.detail || 'Could not load')
      onClose()
    }), [customerId, show, onClose])
  useEffect(() => { load(true) }, [load])

  useEffect(() => {
    const esc = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', esc)
    return () => window.removeEventListener('keydown', esc)
  }, [onClose])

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
      body: <span className="text-sm">Saved as the customer's inverter serial: <span className="font-mono">{c.inverter_sr_no || '—'}</span> → <span className="font-mono font-semibold">{inv.toUpperCase()}</span></span>,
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
      title: `Let anyone send ${PARTS[part]} again?`,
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
    setViewer({ items: labelItems, index: Math.max(start, 0), kind: 'panels' })
  }
  const inverterItems = parts.inverter
    ? Object.entries(parts.inverter.photos || {}).sort(([a]) => (a === 'label' ? -1 : 1))
      .map(([slot, url]) => ({ key: slot, part: 'inverter', rotate: rot[rotKey('inverter', slot)] || 0, url, label: slotName(slot) }))
    : []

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
    if (viewer?.kind === 'inverter' && item.key === 'label') {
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

  const partHead = (p) => parts[p] && (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500 mb-2">
      <span>By <b className="text-gray-700 dark:text-gray-300">{parts[p].worker}</b> · {when(parts[p].sent_at)}{parts[p].send_count > 1 ? ` · sent ${parts[p].send_count} times` : ''}
        {parts[p].work_day && <> · work done <b className="text-gray-700 dark:text-gray-300" title="The day the photos were taken: the step is ticked with it">{parts[p].work_day.split('-').reverse().join('-')}</b></>}</span>
      {!parts[p].owner_cleared && (
        <button type="button" onClick={() => clearOwner(p)} className="flex items-center gap-1 text-gray-500 hover:text-gray-800"><Unlock className="w-3.5 h-3.5" /> Let someone else send</button>
      )}
    </div>
  )

  return (
    <Drawer onClose={onClose}>
      <div className="px-5 py-4 border-b dark:border-white/10 flex items-start justify-between gap-3">
        <div>
          <div className="text-lg font-bold text-gray-900 dark:text-gray-100">{c.name}</div>
          <div className="text-xs text-gray-500">{[c.city, c.phone, c.panels && `${c.panels} panels`, c.panel_company, c.inverter_make].filter(Boolean).join(' · ')}</div>
        </div>
        <div className="flex items-center gap-1">
          {canManage && <button type="button" onClick={() => setManage(true)} title="Open Manage" className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10"><Wrench className="w-4 h-4" /></button>}
          <button type="button" onClick={onClose} aria-label="Close" className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10"><X className="w-5 h-5" /></button>
        </div>
      </div>

      <div className="p-5 space-y-6 overflow-y-auto flex-1">
        {d.attention.length > 0 && (
          <div className="rounded-lg bg-amber-50 text-amber-900 dark:bg-amber-500/10 dark:text-amber-300 text-sm px-3 py-2">
            {d.attention.map((a) => <div key={a} className="flex gap-1.5"><AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />{a}</div>)}
          </div>
        )}

        <section>
          <h3 className="font-semibold text-gray-900 dark:text-gray-100 mb-1">Links</h3>
          {!d.links?.length ? (
            <div className="text-sm text-gray-400">No link open. Assign a worker on the Today page and tap Send.</div>
          ) : (
            <ul className="text-sm divide-y dark:divide-white/10 border rounded-lg dark:border-white/10">
              {d.links.map((l) => (
                <li key={l.url} className="px-3 py-2 flex flex-wrap items-center gap-x-3 gap-y-1">
                  <Link2 className="w-4 h-4 text-gray-400" />
                  <span className="font-medium text-gray-900 dark:text-gray-100">{l.worker}</span>
                  <span className="text-xs text-gray-500 flex-1">
                    {l.scoped ? (l.jobs.map((k) => PARTS[k] || k).join(', ') || 'no jobs') : 'every job (old link)'}
                    {' · '}sent {day(l.sent_at)} · {l.opened_at ? `opened ${day(l.opened_at)}` : 'not opened'} · open until {day(l.expires_at)}
                  </span>
                  <button type="button" onClick={() => copyUrl(l.url)} className="px-2 py-1 rounded border text-xs">Copy</button>
                  <button type="button" disabled={busy} onClick={() => cancelLink(l.worker)} className="px-2 py-1 rounded border text-xs text-red-700 border-red-200">Cancel</button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {PHOTO_PARTS.filter((k) => parts[k]).map((k) => (
          <section key={k}>
            <h3 className="font-semibold text-gray-900 dark:text-gray-100 mb-1">{PARTS[k]}</h3>
            {partHead(k)}
            <PhotoGrid part={k} rot={rot} photos={parts[k].photos} onOpen={(items, index) => setViewer({ items, index, kind: null })} />
          </section>
        ))}

        <section>
          <h3 className="font-semibold text-gray-900 dark:text-gray-100 mb-1">Panels</h3>
          {!parts.panels ? <div className="text-sm text-gray-400">Not sent yet</div> : (
            <>
              {partHead('panels')}
              <table className="w-full text-sm mb-2">
                <tbody>
                  {d.panel_rows.map((r, i) => (
                    <tr key={r.slot} className="border-b last:border-0 dark:border-white/10 align-top">
                      <td className="py-1.5 pr-2 text-gray-500 w-8">{r.slot}.</td>
                      <td className="py-1.5 pr-2">
                        <input value={panelEdits[i]} onChange={(e) => { const v = e.target.value; setPanelEdits((p) => p.map((x, j) => (j === i ? v : x))) }}
                          placeholder={r.how === 'photo' ? 'Type from the label photo' : ''}
                          className={`w-full font-mono px-2 py-1 rounded border text-sm dark:bg-transparent ${!r.value ? 'border-amber-400 bg-amber-50 dark:bg-amber-500/10' : r.warnings.length ? 'border-amber-300' : ''}`} />
                        {r.warnings.map((w) => <div key={w} className="text-xs text-amber-700 dark:text-amber-400 mt-0.5">{w}</div>)}
                      </td>
                      <td className="py-1.5 w-24 text-xs text-gray-500">
                        {r.photo && parts.panels.photos[r.photo] && (
                          <button type="button" onClick={() => openLabels(r.photo)} title={r.how === 'scan' ? 'Open big: check the scan against the label' : 'Open big and type the serial'}>
                            <img src={parts.panels.photos[r.photo]} alt="label" style={turnStyle(rot[rotKey('panels', r.photo)])} className="w-20 h-14 object-cover rounded" />
                          </button>
                        )}
                        {r.how === 'photo' ? (
                          !parts.panels.photos[r.photo] && <span className="flex items-center gap-1"><Camera className="w-3.5 h-3.5" /> photo</span>
                        ) : (
                          <span className="flex items-center gap-1 text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="w-3.5 h-3.5" /> scanned{r.read_by_office ? ' · edited' : ''}</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {d.dcr_missing.length > 0 && (
                <div className="text-xs text-red-700 mb-2">In the DCR but not sent from site: {d.dcr_missing.join(', ')}</div>
              )}
              <div className="flex flex-wrap gap-2 mb-3">
                {labelItems.length > 0 && (
                  <button type="button" onClick={() => openLabels()} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-sm"><ScanText className="w-4 h-4" /> {scannedWithPhoto ? 'Check panel photos' : 'Read label photos'}{unread.length ? ` (${unread.length} to type)` : ` (${labelItems.length})`}</button>
                )}
                <button type="button" onClick={copySerials} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-sm"><ClipboardCopy className="w-4 h-4" /> Copy serials for portal</button>
                <button type="button" disabled={!changedSlots.length || busy} onClick={savePanels}
                  className="px-3 py-1.5 rounded-lg bg-[#1a3a2a] text-white text-sm disabled:opacity-40">Save serials{changedSlots.length ? ` (${changedSlots.length})` : ''}</button>
              </div>
              <PhotoGrid part="panels" rot={rot} photos={Object.fromEntries(Object.entries(parts.panels.photos).filter(([s]) => s === 'installation'))}
                onOpen={(items, index) => setViewer({ items, index, kind: null })} />
              <GeoLine geo={parts.panels.geo} pin={c.pin} />
              {d.photo_waiting && (
                <div className="mt-2 text-sm flex flex-wrap items-center gap-2">
                  <span className="text-amber-700">The office had already uploaded an installation photo; it was kept.</span>
                  <button type="button" disabled={busy} onClick={() => act(() => applySitePhoto(customerId), 'Replaced')}
                    className="px-3 py-1.5 rounded-lg border text-sm">Use this one instead</button>
                </div>
              )}
            </>
          )}
        </section>

        <section>
          <h3 className="font-semibold text-gray-900 dark:text-gray-100 mb-2">Wiring &amp; inverter</h3>
          <h4 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mb-1">Inverter</h4>
          {!parts.inverter ? <div className="text-sm text-gray-400">Not sent yet</div> : (
            <>
              {partHead('inverter')}
              {d.inverter.conflict && (
                <div className="text-sm text-amber-800 dark:text-amber-300 mb-2">
                  The customer already had <span className="font-mono">{d.inverter.conflict}</span>; the site sent <span className="font-mono">{d.inverter.value}</span>. Save the right one below.
                </div>
              )}
              <div className="flex gap-2 mb-1">
                <input value={inv} onChange={(e) => setInv(e.target.value)} placeholder={d.inverter.how === 'photo' ? 'Type from the label photo' : !d.inverter.value ? 'No serial sent from site' : ''}
                  className={`flex-1 font-mono px-2 py-1.5 rounded border text-sm dark:bg-transparent ${!d.inverter.value ? 'border-amber-400 bg-amber-50 dark:bg-amber-500/10' : ''}`} />
                <button type="button" disabled={busy || !inv.trim() || (inv.trim().toUpperCase() === (d.inverter.value || '') && !d.inverter.conflict)} onClick={saveInverter}
                  className="px-3 py-1.5 rounded-lg bg-[#1a3a2a] text-white text-sm disabled:opacity-40">Save</button>
              </div>
              <div className="text-xs text-gray-500 mb-2">Saved on the customer: <span className="font-mono">{c.inverter_sr_no || '—'}</span></div>
              {d.inverter.warnings.map((w) => <div key={w} className="text-xs text-amber-700 mb-1">{w}</div>)}
              <PhotoGrid part="inverter" rot={rot} photos={parts.inverter.photos}
                onOpen={(items, index) => setViewer({ items: inverterItems, index: Math.max(inverterItems.findIndex((it) => it.key === items[index].key), 0), kind: 'inverter' })} />
            </>
          )}
          <h4 className="text-sm font-semibold text-gray-700 dark:text-gray-300 mt-4 mb-1">Wiring</h4>
          {!parts.wiring ? <div className="text-sm text-gray-400">Not sent yet</div> : (
            <>
              {partHead('wiring')}
              <PhotoGrid part="wiring" rot={rot} photos={parts.wiring.photos} labels={parts.wiring.labels}
                onOpen={(items, index) => setViewer({ items, index, kind: null })} />
            </>
          )}
        </section>

        <section className="border-t dark:border-white/10 pt-4">
          <h3 className="font-semibold text-gray-900 dark:text-gray-100 mb-1">Something went wrong?</h3>
          <p className="text-xs text-gray-500 mb-2">Delete what was sent from site and untick the steps it ticked, so it can be sent again from blank.</p>
          <div className="flex flex-wrap gap-2">
            {[PHOTO_PARTS.some((k) => parts[k]) && 'structure_work', parts.panels && 'panels', (parts.wiring || parts.inverter) && 'wiring_inverter', 'all'].filter(Boolean).map((k) => (
              <button key={k} type="button" disabled={busy} onClick={() => setResetScope(k)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-sm ${k === 'all' ? 'border-red-300 text-red-700 hover:bg-red-50 dark:hover:bg-red-500/10' : 'hover:bg-gray-50 dark:hover:bg-white/5'}`}>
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
