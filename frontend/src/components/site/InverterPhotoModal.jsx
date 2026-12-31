import { useEffect, useRef, useState } from 'react'
import { Check, Download, ImagePlus, Loader2, MapPin, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { checkInverterPhoto, officePhotoUrls, saveOfficePhoto } from '../../api/inverterPhotos'
import { apiError } from '../../utils/authForm'
import { readExifGps } from '../../utils/exifGps'
import { PARTS, RETAKE, shrinkInverterPhoto, uploadInverterPhotos } from '../../utils/inverterPhoto'
import PhotoViewer from './PhotoViewer'

// One customer's two inverter photos (joined, as the portal gets them): look,
// accept or ask for new ones, or add two they sent another way. A location is
// never typed in: the badge shows only what a phone measured.
// `onChanged(next)`: reload the list (next = go on to the next photo).

const btn = 'inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-gray-200 dark:border-white/10 text-[13px] font-semibold text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-white/5 disabled:opacity-40'
const main = 'inline-flex items-center justify-center gap-1.5 h-9 px-4 rounded-lg bg-[#1a3a2a] dark:bg-emerald-600 text-white text-[13px] font-semibold disabled:opacity-40'

const NAME = { front: 'Inverter', serial: 'Serial number' }

export default function InverterPhotoModal({ row, onClose, onChanged, onDownload }) {
  const [busy, setBusy] = useState(null)
  const [big, setBig] = useState(null)
  const [added, setAdded] = useState(null)   // {front, serial}: {raw, url, exif}, picked here, not saved yet
  const slot = useRef('front')
  const file = useRef(null)
  const p = row.photo
  const older = row.older_photo   // a worker's, only to look at
  const locked = row.state === 'uploaded'

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !big && !busy) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [big, busy, onClose])

  async function act(key, fn, ok, next) {
    setBusy(key)
    try {
      await fn()
      toast.success(ok)
      onChanged(next)
    } catch (e) {
      toast.error(apiError(e, e.message || 'Something went wrong'))
      if (e.response?.status === 409) onChanged(false)
    } finally {
      setBusy(null)
    }
  }

  async function pick(e) {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    try {
      const exif = await readExifGps(f)
      const raw = await shrinkInverterPhoto(f)
      setAdded((a) => ({ ...a, [slot.current]: { raw, exif, url: URL.createObjectURL(raw) } }))
    } catch (err) {
      toast.error(err.message)
    }
  }

  const choose = (part) => { slot.current = part; file.current.click() }

  const saveAdded = () => act('add', async () => {
    const both = Object.fromEntries(PARTS.map((k) => {
      const { raw, exif } = added[k]
      const taken_at = exif.taken_at || null
      const geo = exif.lat != null ? { lat: exif.lat, lng: exif.lng, source: 'gallery', taken_at }
        : { missing: true, reason: 'none in the file added by the office', source: 'gallery', taken_at }
      return [k, { raw, geo, taken_at, camera: { make: exif.make, model: exif.model } }]
    }))
    await saveOfficePhoto(row.id, await uploadInverterPhotos(both, row.name, async () => (await officePhotoUrls(row.id)).data.data))
  }, 'Photos added', false)

  const check = (ok, reason) => act(reason || 'ok', () => checkInverterPhoto(row.id, { photo_id: p.id, ok, reason }),
    ok ? 'Photos accepted' : 'Needs new photos: send the link again', true)

  const items = added ? PARTS.filter((k) => added[k]).map((k) => ({ key: k, label: NAME[k], url: added[k].url })) : p?.files || older?.files || []
  const joined = !added && items[0]?.key === 'joined'
  const from = !p ? '' : p.source === 'worker' ? `From ${p.worker || 'the worker'} (site link)` : p.source === 'customer' ? 'From the customer' : 'Added by the office'
  const where = (k) => {
    const g = p.parts[k]?.geo
    return g?.lat != null ? `${g.lat.toFixed(6)}, ${g.lng.toFixed(6)}${g.accuracy ? ` (±${g.accuracy} m)` : ''}${g.source === 'gallery' ? ', from the photo file' : ''}`
      : `no location${g?.reason ? ` (${g.reason})` : ''}`
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center sm:p-4" onClick={() => !busy && onClose()}>
      <div role="dialog" aria-modal="true" aria-label={`Inverter photo of ${row.name}`} onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl h-full sm:h-auto sm:max-h-[94vh] overflow-y-auto bg-white dark:bg-[#16201b] sm:rounded-2xl shadow-2xl text-gray-900 dark:text-gray-100">
        <div className="flex items-start gap-3 px-5 py-4 border-b border-gray-100 dark:border-white/10">
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-bold">{row.name}</h2>
            <p className="text-[13px] text-gray-500 dark:text-gray-400">{[row.consumer_no, row.np_no, row.city, row.dealer].filter(Boolean).join(' · ')}</p>
            <p className="text-[13px] mt-0.5">Our record: <b>{[row.make, row.kw && `${row.kw} kW`].filter(Boolean).join(' ') || 'make not set'}</b>{row.serial && <> · serial <b className="font-mono">{row.serial}</b></>}</p>
          </div>
          <button type="button" onClick={onClose} disabled={!!busy} aria-label="Close" className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10"><X className="w-5 h-5" /></button>
        </div>

        <div className="p-5 space-y-4">
          {items.length > 0 ? (
            <div className={`grid gap-3 ${items.length > 1 && !joined ? 'sm:grid-cols-2' : ''}`}>
              {(joined ? items.slice(0, 1) : items).map((f, i) => (
                <button key={f.key} type="button" onClick={() => setBig(i)} title="Open big, zoom to read the serial" className="block">
                  <img src={f.url} alt={f.label} className="w-full max-h-[56vh] object-contain rounded-xl bg-black/90" />
                </button>
              ))}
            </div>
          ) : <p className="py-10 text-center text-sm text-gray-500 dark:text-gray-400">No photo yet.</p>}
          {p && !added && (
            <p className={`text-[13px] flex items-start gap-1.5 ${p.has_location ? 'text-gray-600 dark:text-gray-300' : 'text-amber-700 dark:text-amber-400'}`}>
              <MapPin className="w-4 h-4 shrink-0 mt-px" /><span>{from}. {PARTS.map((k) => `${NAME[k]}: ${where(k)}`).join(' · ')}</span>
            </p>
          )}

          {older && !added && (
            <p className="text-[13px] flex items-start gap-1.5 text-amber-700 dark:text-amber-400">
              <MapPin className="w-4 h-4 shrink-0 mt-px" /><span>Older photo from {older.worker || 'the worker'} (site link), {older.files.some((f) => f.key === 'joined') || older.files.length > 1 ? 'without the location badge' : 'only one of the two'}: it can&apos;t be used for the portal. Send the customer their link for new photos.</span>
            </p>
          )}

          {added && (
            <div className="flex flex-wrap items-center gap-2">
              {PARTS.map((k) => <button key={k} type="button" className={btn} disabled={!!busy} onClick={() => choose(k)}>{added[k] ? <Check className="w-4 h-4 text-emerald-600" /> : <ImagePlus className="w-4 h-4" />}{NAME[k]} photo</button>)}
              <span className="text-[12.5px] text-gray-500 dark:text-gray-400">The badge is added only when the file has its GPS position. WhatsApp removes it: the customer&apos;s link keeps it.</span>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            {added ? (
              <>
                <button type="button" className={main} disabled={!!busy || !PARTS.every((k) => added[k])} onClick={saveAdded}>{busy === 'add' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}Save both</button>
                <button type="button" className={btn} disabled={!!busy} onClick={() => setAdded(null)}>Cancel</button>
              </>
            ) : (
              <>
                {['received', 'retake'].includes(row.state) && p && (
                  <button type="button" className={main} disabled={!!busy} onClick={() => check(true)}>{busy === 'ok' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}Serial is readable: accept</button>
                )}
                {p && <button type="button" className={btn} disabled={!!busy} onClick={() => onDownload([row])}><Download className="w-4 h-4" />Download</button>}
                {!locked && <button type="button" className={btn} disabled={!!busy} onClick={() => setAdded({})}><ImagePlus className="w-4 h-4" />{p ? 'Use other photos' : 'Add photos'}</button>}
              </>
            )}
          </div>
          <input ref={file} type="file" accept="image/*" className="hidden" onChange={pick} />

          {p && !added && ['received', 'checked'].includes(row.state) && (
            <div className="pt-3 border-t border-gray-100 dark:border-white/10">
              <p className="text-[13px] font-semibold mb-2">Not good? Ask for new photos:</p>
              <div className="flex flex-wrap gap-2">
                {Object.entries(RETAKE).map(([k, v]) => (
                  <button key={k} type="button" disabled={!!busy} onClick={() => check(false, k)} className={`${btn} !text-red-700 dark:!text-red-300`}>{busy === k && <Loader2 className="w-4 h-4 animate-spin" />}{v.label}</button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
      {big != null && <div onClick={(e) => e.stopPropagation()}><PhotoViewer simple items={items} index={big} onClose={() => setBig(null)} /></div>}
    </div>
  )
}
