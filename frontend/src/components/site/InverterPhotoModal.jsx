import { useEffect, useRef, useState } from 'react'
import { Check, Download, ImagePlus, Loader2, MapPin, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { checkInverterPhoto, officePhotoUrls, saveOfficePhoto } from '../../api/inverterPhotos'
import { apiError } from '../../utils/authForm'
import { readExifGps } from '../../utils/exifGps'
import { RETAKE, parseLatLng, shrinkInverterPhoto, uploadInverterPhoto } from '../../utils/inverterPhoto'
import PhotoViewer from './PhotoViewer'

// One customer's inverter photo: look at it, accept it or ask for another, add
// a photo they sent on WhatsApp, type the location when the photo has none.
// `onChanged(next)`: reload the list (next = go on to the next photo).

const btn = 'inline-flex items-center justify-center gap-1.5 h-9 px-3 rounded-lg border border-gray-200 dark:border-white/10 text-[13px] font-semibold text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-white/5 disabled:opacity-40'
const main = 'inline-flex items-center justify-center gap-1.5 h-9 px-4 rounded-lg bg-[#1a3a2a] dark:bg-emerald-600 text-white text-[13px] font-semibold disabled:opacity-40'

export default function InverterPhotoModal({ row, onClose, onChanged, onDownload }) {
  const [busy, setBusy] = useState(null)
  const [big, setBig] = useState(null)
  const known = row.location ? `${row.location.lat}, ${row.location.lng}` : ''
  const [place, setPlace] = useState(known)
  const [added, setAdded] = useState(null)   // {raw, url, exif}: picked here, not saved yet
  const file = useRef(null)
  const p = row.photo
  const own = p && p.source !== 'worker'
  const locked = row.state === 'uploaded'

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !big && !busy) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [big, busy, onClose])
  useEffect(() => () => { if (added) URL.revokeObjectURL(added.url) }, [added])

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
      if (exif.lat != null) setPlace(`${exif.lat.toFixed(6)}, ${exif.lng.toFixed(6)}`)
      setAdded({ raw, exif, url: URL.createObjectURL(raw) })
    } catch (err) {
      toast.error(err.message)
    }
  }

  function typed() {
    if (!place.trim()) return null
    const at = parseLatLng(place)
    if (!at) throw new Error('Type the location as latitude, longitude, for example 20.461234, 75.012345')
    return at
  }

  const saveAdded = () => act('add', async () => {
    const at = typed()
    const fromExif = at && added.exif.lat != null && Math.abs(at.lat - added.exif.lat) < 1e-5 && Math.abs(at.lng - added.exif.lng) < 1e-5
    const geo = at ? { ...at, source: fromExif ? 'gallery' : 'office', taken_at: added.exif.taken_at || null }
      : { missing: true, reason: 'Added by the office', taken_at: added.exif.taken_at || null }
    await saveOfficePhoto(row.id, await uploadInverterPhoto(added.raw, geo, row.name, async () => (await officePhotoUrls(row.id)).data.data))
  }, 'Photo added', false)

  const saveLocation = () => act('place', async () => {
    const at = typed()
    if (!at) throw new Error('Type the latitude and longitude first')
    const res = await fetch(p.files[0].raw_url, { cache: 'no-store' })
    if (!res.ok) throw new Error('Could not load the photo')
    const raw = new Blob([await res.blob()], { type: 'image/jpeg' })
    const body = await uploadInverterPhoto(raw, { ...at, source: 'office', taken_at: p.taken_at }, row.name,
      async () => (await officePhotoUrls(row.id)).data.data)
    await saveOfficePhoto(row.id, { ...body, same_as: p.id })
  }, 'Location added', false)

  const check = (ok, reason) => act(reason || 'ok', () => checkInverterPhoto(row.id, { photo_id: p.id, ok, reason }),
    ok ? 'Photo accepted' : 'Needs a new photo: send the link again', true)

  const items = added ? [{ key: 'new', label: 'New photo (not saved yet)', url: added.url }] : p?.files || []
  const from = !p ? '' : p.source === 'worker' ? `From ${p.worker || 'the worker'} (site link)` : p.source === 'customer' ? 'From the customer' : 'Added by the office'
  const g = p?.geo
  const where = !p ? '' : p.has_location
    ? `${g.lat.toFixed(6)}, ${g.lng.toFixed(6)}${g.accuracy ? ` (±${g.accuracy} m)` : ''}${g.source === 'office' ? ' · typed by the office' : g.source === 'site' ? ' · site location' : g.source === 'gallery' ? ' · from the photo file' : ''}`
    : `No location${g?.reason ? `: ${g.reason}` : ''}`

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
            <div className={`grid gap-3 ${items.length > 1 ? 'sm:grid-cols-2' : ''}`}>
              {items.map((f, i) => (
                <button key={f.key} type="button" onClick={() => setBig(i)} title="Open big, zoom to read the serial" className="block">
                  <img src={f.url} alt={f.label} className="w-full max-h-[48vh] object-contain rounded-xl bg-black/90" />
                </button>
              ))}
            </div>
          ) : <p className="py-10 text-center text-sm text-gray-500 dark:text-gray-400">No photo yet.</p>}
          {p && !added && (
            <p className={`text-[13px] flex items-start gap-1.5 ${p.has_location ? 'text-gray-600 dark:text-gray-300' : 'text-amber-700 dark:text-amber-400'}`}>
              <MapPin className="w-4 h-4 shrink-0 mt-px" /><span>{from} · {where}</span>
            </p>
          )}

          {!locked && (added || (own && !p.has_location)) && (
            <label className="block text-[13px]">
              <span className="block mb-1 text-gray-600 dark:text-gray-300">Site location (latitude, longitude), from this customer&apos;s installation photo{added ? '. Leave blank if not known.' : ''}</span>
              <input value={place} onChange={(e) => setPlace(e.target.value)} placeholder="20.461234, 75.012345"
                className="w-full sm:w-80 h-9 px-3 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-white/5 font-mono" />
            </label>
          )}

          <div className="flex flex-wrap gap-2">
            {added ? (
              <>
                <button type="button" className={main} disabled={!!busy} onClick={saveAdded}>{busy === 'add' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}Save photo</button>
                <button type="button" className={btn} disabled={!!busy} onClick={() => setAdded(null)}>Cancel</button>
              </>
            ) : (
              <>
                {['received', 'retake'].includes(row.state) && p && (
                  <button type="button" className={main} disabled={!!busy} onClick={() => check(true)}>{busy === 'ok' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}Serial is readable: accept</button>
                )}
                {!locked && own && !p.has_location && (
                  <button type="button" className={btn} disabled={!!busy || !place.trim()} onClick={saveLocation}>{busy === 'place' ? <Loader2 className="w-4 h-4 animate-spin" /> : <MapPin className="w-4 h-4" />}Add this location</button>
                )}
                {p && <button type="button" className={btn} disabled={!!busy} onClick={() => onDownload([row])}><Download className="w-4 h-4" />Download</button>}
                {!locked && <button type="button" className={btn} disabled={!!busy} onClick={() => file.current.click()}><ImagePlus className="w-4 h-4" />{p ? 'Use another photo' : 'Add a photo'}</button>}
              </>
            )}
          </div>
          <input ref={file} type="file" accept="image/*" className="hidden" onChange={pick} />

          {p && !added && ['received', 'checked'].includes(row.state) && (
            <div className="pt-3 border-t border-gray-100 dark:border-white/10">
              <p className="text-[13px] font-semibold mb-2">Not good? Ask for a new photo:</p>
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
