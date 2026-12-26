import { useEffect, useRef, useState } from 'react'
import { X, Camera, Check, Download, ImagePlus, Loader2, MessageCircle, Share2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { getReleaseOrder, markReleaseSent, uploadReleasePhoto } from '../api/releaseOrder'
import { fmtLocalDay } from '../utils/format'
import { isTouchDevice, openWhatsApp, shareOrDownload } from '../utils/share'
import { shrinkPhoto } from '../utils/shrinkImage'
import { DropBox, errorText, outlineBtn } from './DocumentWindow'
import FullScreenCamera from './FullScreenCamera'

const waBtn = 'w-full inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl text-sm font-semibold bg-[#25D366] text-white hover:bg-[#1ebe5b] disabled:opacity-50 transition-colors'

// The release order for one customer, sent by hand to our fixed number: the
// message first (a wa.me link can't carry a photo), then the generation meter
// photo (the site link's, or one added here). The photo may be left out.
export default function ReleaseOrderModal({ customer, onPatch, onClose }) {
  const [order, setOrder] = useState(null)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  // The photo itself, fetched ahead: the share menu must open right on the tap.
  const [file, setFile] = useState(null)
  const [photoError, setPhotoError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [camera, setCamera] = useState(false)
  const [done, setDone] = useState({})
  const input = useRef(null)
  const touch = isTouchDevice()

  useEffect(() => {
    let live = true
    getReleaseOrder(customer.id)
      .then((res) => { if (live) { setOrder(res.data.data); setMessage(res.data.data.message) } })
      .catch((err) => { if (live) setError(errorText(err, "Couldn't open the release order")) })
    return () => { live = false }
  }, [customer.id])

  const photo = order?.photo
  useEffect(() => {
    if (!photo) return undefined
    let live = true
    setFile(null)
    setPhotoError(false)
    // no-store: the copy <img> cached has no CORS header (see utils/siteShare.js).
    fetch(photo.url, { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error(r.status); return r.blob() })
      .then((blob) => { if (live) setFile(new File([blob], photo.name, { type: 'image/jpeg' })) })
      .catch(() => { if (live) setPhotoError(true) })
    return () => { live = false }
  }, [photo])

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape' && !camera) onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose, camera])

  async function addPhoto(picked) {
    if (!picked) return
    setBusy(true)
    try {
      const res = await uploadReleasePhoto(customer.id, await shrinkPhoto(picked, 1600))
      // Only the photo: the message may have been edited here.
      setOrder(res.data.data)
      setDone((d) => ({ ...d, photo: false }))
      onPatch?.({ release_order: res.data.data.release_order })
      toast.success('Photo saved')
    } catch (err) {
      toast.error(errorText(err, "Couldn't save the photo"))
    } finally {
      setBusy(false)
    }
  }

  async function record(what) {
    setDone((d) => ({ ...d, [what]: true }))
    try {
      const res = await markReleaseSent(customer.id, what)
      onPatch?.(res.data.data)
    } catch {
      toast.error("Couldn't mark it as sent")
    }
  }

  function sendMessage() {
    openWhatsApp(order.phone, message)
    record('message')
  }

  async function sendPhoto() {
    try {
      const result = await shareOrDownload(file)
      if (result === 'busy') return
      if (result === 'downloaded') toast.success('Photo downloaded. Attach it in the WhatsApp chat.')
      record('photo')
    } catch (err) {
      if (err?.name !== 'AbortError') toast.error("Couldn't share the photo")   // AbortError: menu closed
    }
  }

  const sentAt = customer.release_order?.sent_at
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="w-full max-w-md max-h-[92vh] flex flex-col bg-white dark:bg-[#16201b] rounded-2xl shadow-xl border border-gray-200 dark:border-white/10"
        onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Send release order"
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-gray-100 dark:border-white/5">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-900 dark:text-white">Send release order</p>
            <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
              {customer.CONSUMER_NAME}{order && <> · to {order.phone}</>}
              {sentAt && <> · <span className="text-green-700 dark:text-green-400">last sent {fmtLocalDay(sentAt)}</span></>}
            </p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10" title="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {error ? <p className="text-sm text-red-600 dark:text-red-400">{error}</p> : !order ? (
            <div className="h-40 flex items-center justify-center gap-2 text-sm text-gray-500">
              <Loader2 className="w-5 h-5 animate-spin" /> Loading…
            </div>
          ) : (
            <>
              <div>
                <label htmlFor="release-message" className="block mb-1.5 text-xs font-semibold text-gray-700 dark:text-gray-200">Message</label>
                <textarea
                  id="release-message" rows={7} value={message} onChange={(e) => setMessage(e.target.value)}
                  className="w-full rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-white/5 p-3 text-sm text-gray-800 dark:text-gray-100"
                />
                {order.missing.length > 0 && (
                  <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">Not filled in, so left out: {order.missing.join(', ')}</p>
                )}
              </div>
              <div>
                <p className="mb-1.5 text-xs font-semibold text-gray-700 dark:text-gray-200">
                  Generation meter photo
                  {photo && <span className="font-normal text-gray-500 dark:text-gray-400"> · {photo.source === 'site' ? 'from the site link' : 'uploaded here'}</span>}
                </p>
                <input ref={input} type="file" accept="image/*" className="hidden"
                  onChange={(e) => { addPhoto(e.target.files[0]); e.target.value = '' }} />
                {photo ? (
                  <img src={photo.url} alt="Generation meter" className="w-full max-h-56 object-contain rounded-lg bg-gray-100 dark:bg-black/30" />
                ) : (
                  <DropBox icon={ImagePlus} title="Upload photo" hint="No meter photo yet. You can also send without it."
                    busy={busy} onClick={() => input.current.click()} onFile={addPhoto} />
                )}
                <div className="mt-2 flex gap-2">
                  {photo && (
                    <button className={outlineBtn} disabled={busy} onClick={() => input.current.click()}>
                      {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <ImagePlus className="w-4 h-4" />} Change photo
                    </button>
                  )}
                  {touch && <button className={outlineBtn} disabled={busy} onClick={() => setCamera(true)}><Camera className="w-4 h-4" /> Take photo</button>}
                </div>
                {photoError && <p className="mt-1 text-xs text-red-600 dark:text-red-400">Couldn't load the photo. Close and open this window again.</p>}
              </div>
            </>
          )}
        </div>

        {order && (
          <div className="px-5 py-4 border-t border-gray-100 dark:border-white/5 space-y-2">
            <button className={waBtn} onClick={sendMessage} disabled={busy || !message.trim()}>
              {done.message ? <Check className="w-4 h-4" /> : <MessageCircle className="w-4 h-4" />}
              {photo ? '1 · Send message' : 'Send without photo'}
            </button>
            {photo && (
              <button className={waBtn} onClick={sendPhoto} disabled={busy || !file}>
                {done.photo ? <Check className="w-4 h-4" /> : touch ? <Share2 className="w-4 h-4" /> : <Download className="w-4 h-4" />}
                {touch ? '2 · Send photo' : '2 · Download photo'}
              </button>
            )}
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {!photo ? 'Opens the WhatsApp chat with the message typed. Press Send there.'
                : touch ? 'Send the message first, then pick the same chat for the photo.'
                  : 'Send the message first, then attach the downloaded photo in the same chat.'}
            </p>
          </div>
        )}
      </div>
      {camera && (
        <div onClick={(e) => e.stopPropagation()}>
          <FullScreenCamera title="Generation meter" onClose={() => setCamera(false)}
            onCapture={(f) => { setCamera(false); addPhoto(f) }} />
        </div>
      )}
    </div>
  )
}
