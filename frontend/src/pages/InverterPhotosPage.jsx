import { useCallback, useEffect, useRef, useState } from 'react'
import { ClipboardList, Copy, Download, FileText, Loader2, MapPinOff, MessageCircle, RefreshCw, RotateCcw, Search, Send, Undo2, UploadCloud } from 'lucide-react'
import toast from 'react-hot-toast'
import {
  checkInverterPhoto, listInverterPhotos, makePhotoLinks, markPhotoLinkSent, markPhotosUploaded, refreshPhotoDelivery, sendPhotoLinks,
} from '../api/inverterPhotos'
import InverterPhotoModal from '../components/site/InverterPhotoModal'
import PageLoading from '../components/PageLoading'
import CommercialBadge from '../components/CommercialBadge'
import SimilarBadge from '../components/SimilarBadge'
import { muted, card, th, td, plural } from '../components/portal/styles'
import { apiError } from '../utils/authForm'
import { fmtDate, fmtLocalDay } from '../utils/format'
import { RETAKE, TEMPLATE_TEXT, dealerMessage, inverterFile, photoMessage } from '../utils/inverterPhoto'
import { copyTextWhenReady, downloadFile, openWhatsAppWhenReady } from '../utils/share'
import { useConfirm } from '../utils/useConfirm'

// Inverter photos (admin, site:review): the government portal wants a photo of
// every installed inverter with its serial number readable. Every customer is
// listed, tagged when the inverter isn't ticked in Manage. Send customers
// their link, check what comes back, download it, mark it uploaded.
// Server: backend/app/routers/inverter_photos.py.

const TABS = [['pending', 'To collect'], ['received', 'To check'], ['checked', 'To upload'], ['uploaded', 'Uploaded'], ['all', 'All']]
const WAITING = [['pending', 'All'], ['not_sent', 'Link not sent'], ['sent', 'Sent, not opened'], ['opened', 'Opened, no photo'], ['retake', 'New photos needed']]
const CHIP = {
  not_sent: ['Link not sent', 'bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-300'],
  sent: ['Link sent', 'bg-sky-100 text-sky-800 dark:bg-sky-500/15 dark:text-sky-300'],
  opened: ['Opened, no photo', 'bg-amber-100 text-amber-800 dark:bg-amber-500/15 dark:text-amber-300'],
  retake: ['New photos needed', 'bg-red-100 text-red-800 dark:bg-red-500/15 dark:text-red-300'],
  received: ['To check', 'bg-violet-100 text-violet-800 dark:bg-violet-500/15 dark:text-violet-300'],
  checked: ['Accepted', 'bg-emerald-100 text-emerald-800 dark:bg-emerald-500/15 dark:text-emerald-300'],
  uploaded: ['Uploaded', 'bg-emerald-700 text-white'],
}
const WA = { delivered: 'WhatsApp delivered', read: 'WhatsApp read' }
const PENDING = ['not_sent', 'sent', 'opened', 'retake']
const control = 'h-9 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] text-[13px] text-gray-800 dark:text-gray-100 px-2.5'
const btn = 'inline-flex items-center justify-center gap-1.5 h-8 px-2.5 rounded-lg text-[12.5px] font-semibold border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5 disabled:opacity-40'
const main = 'inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg text-[12.5px] font-semibold bg-[#1a3a2a] text-white hover:bg-[#244d38] dark:bg-emerald-700 disabled:opacity-40'
const tabCls = (on) => `h-8 px-3 rounded-lg text-[13px] font-semibold whitespace-nowrap ${on ? 'bg-[#1a3a2a] text-white dark:bg-emerald-700' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/5'}`

const monthName = (m) => new Date(`${m}-01T00:00:00`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })
const fyOf = (m) => Number(m.slice(0, 4)) - (Number(m.slice(5)) < 4 ? 1 : 0)

async function copyText(text, ok) {
  try {
    await navigator.clipboard.writeText(text)
    toast.success(ok)
    return true
  } catch {
    toast.error('Could not copy: the browser refused')
    return false
  }
}

export default function InverterPhotosPage() {
  const [confirm, dialog] = useConfirm()
  const [q, setQ] = useState({ state: 'pending', dealer: '', city: '', period: '', inverter: '', portal: 'found', search: '', page: 1 })
  const [typed, setTyped] = useState('')
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [picked, setPicked] = useState(() => new Set())
  const [open, setOpen] = useState(null)       // the row in the photo window
  const [busy, setBusy] = useState('')
  const asked = useRef(0)

  const load = useCallback(async () => {
    const n = ++asked.current
    setLoading(true)
    try {
      const res = await listInverterPhotos({ ...q, limit: 50 })
      if (n !== asked.current) return null
      setData(res.data.data)
      setError('')
      return res.data.data
    } catch (e) {
      if (n === asked.current) setError(apiError(e, 'Could not load the inverter photos'))
      return null
    } finally {
      if (n === asked.current) setLoading(false)
    }
  }, [q])

  useEffect(() => { load() }, [load])
  useEffect(() => {
    const t = setTimeout(() => setQ((v) => (v.search === typed.trim() ? v : { ...v, search: typed.trim(), page: 1 })), 350)
    return () => clearTimeout(t)
  }, [typed])

  // Another list on screen: nothing stays ticked out of sight.
  function show(change) {
    setPicked(new Set())
    setQ((v) => ({ ...v, page: 1, ...change }))
  }

  async function act(key, fn) {
    setBusy(key)
    try {
      await fn()
    } catch (e) {
      toast.error(apiError(e, e.message || 'Something went wrong'))
    } finally {
      setBusy('')
    }
  }

  const rows = data?.rows || []
  const chosen = rows.filter((r) => picked.has(r.id))
  const toSend = chosen.filter((r) => PENDING.includes(r.state))
  const toUpload = chosen.filter((r) => r.state === 'checked')
  const withPhoto = chosen.filter((r) => r.photo)

  const linkOf = async (r) => r.url || (await makePhotoLinks([r.id])).data.data[r.id]

  const messageOf = async (r) => photoMessage(r.name, await linkOf(r), r.state === 'retake' ? r.reason : null)

  // By hand: the chat opens with the message typed; sending it is the admin's tap.
  const whatsApp = (r) => act(`wa:${r.id}`, async () => {
    await openWhatsAppWhenReady(r.phone, async () => {
      const message = await messageOf(r)
      await markPhotoLinkSent(r.id, 'whatsapp')
      return message
    })
    await load()
  })

  // The same message, to send from anywhere. Counts as sent, like WhatsApp.
  const copyMessage = (r) => act(`copy:${r.id}`, async () => {
    await copyTextWhenReady(() => messageOf(r))
    toast.success('Message with the link copied')
    await markPhotoLinkSent(r.id, 'copy')
    await load()
  })

  // Photos are there but not wanted: the link opens again. They stay until new ones come.
  async function collectAgain(r) {
    const ok = await confirm({
      title: `Collect the photos of ${r.name} again?`,
      body: <p>Their link opens again and they move to &quot;To collect&quot; (New photos needed). Nothing is sent yet: use WhatsApp or Copy message there. The photos you have stay until new ones come.</p>,
      confirmLabel: 'Collect again',
    })
    if (!ok) return
    act(`again:${r.id}`, async () => {
      await checkInverterPhoto(r.id, { photo_id: r.photo.id, ok: false, reason: 'again' })
      toast.success('Now in "To collect": send them the message')
      await load()
    })
  }

  const notTicked = (list) => list.filter((r) => !r.inverter_ticked).length
  const notTickedNote = (n) => n > 0 && <p className="mt-2 font-semibold text-amber-700 dark:text-amber-400">{plural(n, 'customer')} here {n === 1 ? 'has' : 'have'} no inverter tick, so the inverter may not be installed yet. To leave them out, cancel and set the Inverter filter to &quot;Inverter ticked&quot;.</p>

  async function sendAll() {
    const ok = await confirm({
      title: `Send the photo link to ${plural(toSend.length, 'customer')}?`,
      body: <><p>Each gets a WhatsApp message from our business number with their own link (template &quot;{data.template}&quot;). It can&apos;t be taken back. Anyone sent one in the last 12 hours or without a valid mobile is left out.</p>{notTickedNote(notTicked(toSend))}</>,
      confirmLabel: `Send to ${toSend.length}`,
    })
    if (!ok) return
    act('send', async () => {
      const r = (await sendPhotoLinks(toSend.map((x) => x.id))).data.data
      if (r.sent.length) toast.success(`Sent to ${r.sent.length}${r.skipped.length ? `, ${r.skipped.length} left out` : ''}`)
      else if (!r.failed.length) toast(`Nobody new to send to: ${r.skipped[0]?.why || ''}`)
      if (r.failed.length) toast.error(`${r.failed.length} not sent: ${r.failed[0].why}`, { duration: 9000 })
      setPicked(new Set())
      await load()
    })
  }

  // Everyone still to collect in this list (all pages), each with their link.
  const copyForDealer = () => act('dealer', async () => {
    const all = []
    for (let page = 1, pages = 1; page <= pages; page++) {
      const d = (await listInverterPhotos({ ...q, state: PENDING.includes(q.state) ? q.state : 'pending', page, limit: 200 })).data.data
      all.push(...d.rows)
      pages = d.pages
    }
    if (!all.length) { toast('Nobody left to collect here'); return }
    if (notTicked(all) && !await confirm({
      title: `Copy the list of ${plural(all.length, 'customer')}?`, body: notTickedNote(notTicked(all)), confirmLabel: `Copy all ${all.length}`,
    })) return
    const links = {}
    for (let i = 0; i < all.length; i += 200) Object.assign(links, (await makePhotoLinks(all.slice(i, i + 200).map((r) => r.id))).data.data)
    await copyText(dealerMessage(all, links), `List of ${all.length} copied: paste it in the dealer's chat`)
  })

  const download = (list) => act('download', async () => {
    // One file per customer.
    const files = []
    for (const r of list) {
      const { parts, file_name: name } = r.photo
      const geos = Object.fromEntries(Object.entries(parts).map(([k, p]) => [k, p.geo?.lat != null ? p.geo : undefined]).filter(([, g]) => g))
      const file = await inverterFile(r.photo.files, geos, name).catch(() => { throw new Error(`Could not download the photos of ${r.name}`) })
      if (list.length === 1) { downloadFile(file); return }
      files.push([name, new Uint8Array(await file.arrayBuffer())])
    }
    const { zipSync } = await import('fflate')
    const names = {}
    for (const [name, bytes] of files) names[names[name] ? name.replace(/\.jpg$/, ` ${Object.keys(names).length}.jpg`) : name] = bytes
    downloadFile(new File([zipSync(names, { level: 0 })], 'inverter_photos.zip', { type: 'application/zip' }))
  })

  const uploaded = (list, on) => act('uploaded', async () => {
    const r = (await markPhotosUploaded(list.map((x) => x.id), on)).data.data
    toast.success(on ? `${r.done} marked uploaded on the portal` : 'Put back to "To upload"')
    setPicked(new Set())
    await load()
  })

  // After a check: the next photo of the list, so many can be checked in a row.
  async function changed(next) {
    const i = rows.findIndex((r) => r.id === open.id)
    const after = next ? rows.slice(i + 1).find((r) => r.state === 'received') : null
    const fresh = await load()
    const want = next ? after?.id : open.id
    let row = fresh?.rows.find((r) => r.id === want)
    if (want && !row) {   // a photo just added moves them to another tab: keep the window on them
      const found = await listInverterPhotos({ state: 'all', search: open.consumer_no || open.name, limit: 50 }).catch(() => null)
      row = found?.data.data.rows.find((r) => r.id === want)
    }
    setOpen(row || null)
  }

  if (!data) return error ? <div className="p-6 text-red-700 dark:text-red-300">{error} <button className={btn} onClick={load}>Try again</button></div> : <PageLoading />

  const { counts, options } = data
  const waiting = q.state === 'pending' || PENDING.includes(q.state)
  const allTicked = rows.length > 0 && rows.every((r) => picked.has(r.id))
  const tick = (id) => setPicked((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n })
  const fys = [...new Set(options.months.map(fyOf))]

  const status = (r) => {
    const [label, cls] = CHIP[r.state]
    const failed = r.wa?.status === 'failed' && PENDING.includes(r.state)
    return (
      <div className="leading-tight space-y-1">
        <span className={`inline-block rounded-full px-2 py-0.5 text-[11.5px] font-semibold ${cls}`}>{label}</span>
        {r.state === 'retake' && <div className="text-[12px] text-red-700 dark:text-red-300">{RETAKE[r.reason]?.label}</div>}
        {failed && <div className="text-[12px] text-red-700 dark:text-red-300">WhatsApp failed: {r.wa.error || 'call them'}</div>}
        {PENDING.includes(r.state) && r.sent_at && <div className={`text-[12px] ${muted}`}>Sent {fmtLocalDay(r.sent_at)}{r.sends > 1 ? ` (${r.sends} times)` : ''}{WA[r.wa?.status] ? ` · ${WA[r.wa.status]}` : ''}</div>}
        {r.state === 'uploaded' && <div className={`text-[12px] ${muted}`}>{fmtLocalDay(r.uploaded_at)}</div>}
      </div>
    )
  }

  const photoCell = (r) => (r.older_photo ? (
    <button type="button" onClick={() => setOpen(r)} className="flex items-center gap-2 text-left" title="Look at the photo">
      <img src={r.older_photo.files[0]?.url} alt={`Inverter of ${r.name}`} loading="lazy" className="w-20 h-14 rounded-lg object-cover bg-gray-100 dark:bg-white/10" />
      <span className={`text-[12px] ${muted}`}>Worker, older<span className="flex items-center gap-1 text-amber-700 dark:text-amber-400"><MapPinOff className="w-3.5 h-3.5" />Can&apos;t be used</span></span>
    </button>
  ) : r.photo ? (
    <button type="button" onClick={() => setOpen(r)} className="flex items-center gap-2 text-left" title="Look at the photo">
      <img src={r.photo.files[0]?.url} alt={`Inverter of ${r.name}`} loading="lazy" className="w-20 h-14 rounded-lg object-cover bg-gray-100 dark:bg-white/10" />
      <span className={`text-[12px] ${muted}`}>
        {r.photo.source === 'worker' ? 'Worker' : r.photo.source === 'customer' ? 'Customer' : 'Office'}
        {!r.photo.has_location && <span className="flex items-center gap-1 text-amber-700 dark:text-amber-400"><MapPinOff className="w-3.5 h-3.5" />No location</span>}
      </span>
    </button>
  ) : <span className={`text-[12px] ${muted}`}>No photo yet</span>)

  const actions = (r) => (
    <div className="flex flex-wrap lg:justify-end gap-1.5">
      {PENDING.includes(r.state) && (
        <>
          <button className={btn} disabled={!!busy || !r.phone_ok} onClick={() => whatsApp(r)} title={r.phone_ok ? 'Open their WhatsApp chat with the message typed' : 'No valid mobile'}><MessageCircle className="w-4 h-4" />WhatsApp</button>
          <button className={btn} disabled={!!busy} onClick={() => copyMessage(r)} title="Copy the message with the link" aria-label={`Copy the message for ${r.name}`}><Copy className="w-4 h-4" />Copy message</button>
        </>
      )}
      {['received', 'checked'].includes(r.state) && <button className={btn} disabled={!!busy} onClick={() => collectAgain(r)} title="Ask the customer for new photos"><RotateCcw className="w-4 h-4" />Collect again</button>}
      {r.state === 'checked' && <button className={main} disabled={!!busy} onClick={() => uploaded([r], true)}><UploadCloud className="w-4 h-4" />Uploaded</button>}
      {r.state === 'uploaded' && <button className={btn} disabled={!!busy} onClick={() => uploaded([r], false)}><Undo2 className="w-4 h-4" />Undo</button>}
      <button className={r.state === 'received' ? main : btn} disabled={!!busy} onClick={() => setOpen(r)}>{r.state === 'received' ? 'Check' : r.photo || r.older_photo ? 'View' : 'Add photos'}</button>
    </div>
  )

  const who = (r) => (
    <>
      <div className="font-semibold flex flex-wrap items-center gap-1.5">{r.name}<CommercialBadge type={r.type} /><SimilarBadge customer={r} shape="tag" />
        {!r.portal_found && <span className="text-[10.5px] font-semibold px-1.5 py-px rounded bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300">Portal missing</span>}
        <span title={r.inverter_ticked ? 'Ticked in Manage' : r.wiring_ticked ? 'Wiring is ticked in Manage, the inverter is not' : 'Not ticked in Manage: may not be installed yet'}
          className={`text-[10.5px] font-semibold px-1.5 py-px rounded ${r.inverter_ticked ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-300' : 'bg-amber-50 text-amber-800 dark:bg-amber-500/10 dark:text-amber-300'}`}>
          {r.inverter_ticked ? 'Inverter ticked' : r.wiring_ticked ? 'Inverter not ticked, wiring ticked' : 'Inverter not ticked'}</span></div>
      <div className={`text-[12px] tabular-nums ${muted}`}><a href={`tel:${r.phone}`} className="hover:underline">{r.phone}</a> · {r.consumer_no}</div>
    </>
  )

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5 text-gray-900 dark:text-gray-100">
      {dialog}
      <div className="flex flex-wrap items-end justify-between gap-3 mb-4">
        <div>
          <h1 className="text-[22px] font-bold tracking-tight">Inverter photos</h1>
          <p className={`text-[13px] ${muted}`}>Two photos of every installed inverter (its front and its serial number), joined into one file for the PM Surya Ghar portal by <b>15-01-2027</b>. {counts.uploaded} of {counts.all} uploaded.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className={btn} onClick={() => copyText(TEMPLATE_TEXT, 'Template text copied: add it in MSG91')} title={`For MSG91: template "${data.template}", language Marathi (mr)`}><FileText className="w-4 h-4" />Copy template text</button>
          {data.whatsapp && <button className={btn} disabled={!!busy} onClick={() => act('refresh', async () => { toast.success((await refreshPhotoDelivery()).data.message); await load() })}>{busy === 'refresh' ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}Delivery status</button>}
        </div>
      </div>

      <div className="flex overflow-x-auto rounded-xl border border-gray-200 dark:border-white/10 p-1 mb-3 w-fit max-w-full bg-white dark:bg-white/5">
        {TABS.map(([k, label]) => <button key={k} className={tabCls(k === q.state || (k === 'pending' && waiting))} onClick={() => show({ state: k })}>{label} · {counts[k]}</button>)}
      </div>

      <div className={card}>
        <div className="flex flex-wrap items-center gap-2 p-3 border-b border-gray-100 dark:border-white/5">
          <label className="relative flex-1 min-w-[200px]">
            <Search className={`w-4 h-4 absolute left-2.5 top-2.5 ${muted}`} />
            <input value={typed} onChange={(e) => { setTyped(e.target.value); setPicked(new Set()) }} placeholder="Search name, mobile, consumer no, city" aria-label="Search" className={`${control} w-full pl-8`} />
          </label>
          <select aria-label="Registered" value={q.period} onChange={(e) => show({ period: e.target.value })} className={control}>
            <option value="">All dates</option>
            {fys.map((y) => (
              <optgroup key={y} label={`FY ${y}-${String(y + 1).slice(2)}`}>
                <option value={`fy${y}`}>Whole year {y}-{String(y + 1).slice(2)}</option>
                {options.months.filter((m) => fyOf(m) === y).map((m) => <option key={m} value={m}>{monthName(m)}</option>)}
              </optgroup>
            ))}
          </select>
          <select aria-label="Dealer" value={q.dealer} onChange={(e) => show({ dealer: e.target.value })} className={`${control} max-w-[190px]`}>
            <option value="">All dealers</option><option value="none">No dealer set</option>
            {options.dealers.map((d) => <option key={d}>{d}</option>)}
          </select>
          <select aria-label="City" value={q.city} onChange={(e) => show({ city: e.target.value })} className={`${control} max-w-[170px]`}>
            <option value="">All cities</option>
            {options.cities.map((c) => <option key={c}>{c}</option>)}
          </select>
          <select aria-label="Inverter" value={q.inverter} onChange={(e) => show({ inverter: e.target.value })} className={control}>
            <option value="">Inverter: all</option><option value="ticked">Inverter ticked</option><option value="not_ticked">Inverter not ticked</option>
          </select>
          <select aria-label="Portal" value={q.portal} onChange={(e) => show({ portal: e.target.value })} className={control}>
            <option value="">Portal: all</option><option value="found">On portal</option><option value="missing">Portal missing</option>
          </select>
          {q.search && <p className={`basis-full text-[12px] ${muted}`}>A search looks at everyone: the filters are ignored.</p>}
        </div>

        <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-b border-gray-100 dark:border-white/5 min-h-[49px]">
          <label className="inline-flex items-center gap-2 text-[13px] mr-1"><input type="checkbox" checked={allTicked} disabled={!rows.length} onChange={() => setPicked(allTicked ? new Set() : new Set(rows.map((r) => r.id)))} />{chosen.length ? `${chosen.length} ticked` : 'Tick this page'}</label>
          {chosen.length > 0 ? (
            <>
              {toSend.length > 0 && <button className={main} disabled={!!busy || !data.whatsapp} onClick={sendAll} title={data.whatsapp ? '' : 'MSG91 is not set up on the server'}>{busy === 'send' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}Send WhatsApp ({toSend.length})</button>}
              {withPhoto.length > 0 && <button className={btn} disabled={!!busy} onClick={() => download(withPhoto)}>{busy === 'download' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}Download ({withPhoto.length})</button>}
              {toUpload.length > 0 && <button className={btn} disabled={!!busy} onClick={() => uploaded(toUpload, true)}><UploadCloud className="w-4 h-4" />Mark uploaded ({toUpload.length})</button>}
            </>
          ) : waiting && (
            <>
              {WAITING.map(([k, label]) => <button key={k} onClick={() => show({ state: k })} className={`h-7 px-3 rounded-full text-[12px] font-semibold border ${q.state === k ? 'bg-gray-800 border-gray-800 text-white dark:bg-gray-200 dark:text-gray-900' : 'border-gray-300 dark:border-white/15 text-gray-700 dark:text-gray-300'}`}>{label} · {counts[k]}</button>)}
              <span className="flex-1" />
              {q.dealer && q.dealer !== 'none' && !q.search && <button className={btn} disabled={!!busy} onClick={copyForDealer}>{busy === 'dealer' ? <Loader2 className="w-4 h-4 animate-spin" /> : <ClipboardList className="w-4 h-4" />}Copy list for {q.dealer}</button>}
            </>
          )}
        </div>
        {error && <p className="px-3 py-2 text-[13px] text-red-700 dark:text-red-300">{error}</p>}

        <div className={loading ? 'opacity-60' : ''}>
          {rows.length === 0 && <p className={`py-12 text-center text-sm ${muted}`}>Nobody here.</p>}
          {rows.length > 0 && (
            <table className="hidden lg:table w-full">
              <thead><tr><th className={`${th} w-8`}><span className="sr-only">Tick</span></th><th className={th}>Customer</th><th className={th}>Dealer · city</th><th className={th}>Inverter</th><th className={th}>Status</th><th className={th}>Photo</th><th className={th}><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id}>
                    <td className={td}><input type="checkbox" aria-label={`Tick ${r.name}`} checked={picked.has(r.id)} onChange={() => tick(r.id)} /></td>
                    <td className={td}>{who(r)}</td>
                    <td className={td}>{r.dealer || <span className="text-amber-700 dark:text-amber-400">No dealer</span>}<div className={`text-[12px] ${muted}`}>{r.city} · {fmtDate(r.registered)}</div></td>
                    <td className={td}>{[r.make, r.kw && `${r.kw} kW`].filter(Boolean).join(' ') || '-'}<div className={`text-[12px] font-mono ${muted}`}>{r.serial}</div></td>
                    <td className={td}>{status(r)}</td>
                    <td className={td}>{photoCell(r)}</td>
                    <td className={td}>{actions(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <ul className="lg:hidden divide-y divide-gray-100 dark:divide-white/5">
            {rows.map((r) => (
              <li key={r.id} className="p-3 space-y-2 text-[13px]">
                <div className="flex gap-3"><input type="checkbox" aria-label={`Tick ${r.name}`} className="mt-1 self-start" checked={picked.has(r.id)} onChange={() => tick(r.id)} />
                  <div className="flex-1 min-w-0">{who(r)}<div className={`text-[12px] ${muted}`}>{[r.dealer || 'No dealer', r.city, r.make].filter(Boolean).join(' · ')}</div></div>{status(r)}</div>
                {(r.photo || r.older_photo) && photoCell(r)}
                {actions(r)}
              </li>
            ))}
          </ul>
        </div>

        <div className={`flex items-center gap-3 px-3 py-2.5 text-[13px] ${muted}`}>
          <span>{plural(data.total, 'customer')}</span><span className="flex-1" />
          {data.pages > 1 && <>
            <button className={btn} disabled={data.page <= 1 || loading} onClick={() => show({ page: data.page - 1 })}>Previous</button>
            <span className="tabular-nums">{data.page} / {data.pages}</span>
            <button className={btn} disabled={data.page >= data.pages || loading} onClick={() => show({ page: data.page + 1 })}>Next</button>
          </>}
        </div>
      </div>

      {open && <InverterPhotoModal key={`${open.id}:${open.photo?.id}`} row={open} onClose={() => setOpen(null)} onChanged={changed} onDownload={download} />}
    </div>
  )
}
