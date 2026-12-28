import { useEffect, useRef, useState } from 'react'
import { X, Camera, Check, ImagePlus, Loader2, MessageCircle } from 'lucide-react'
import toast from 'react-hot-toast'
import { getReleaseOrder, getReleasePhoto, markReleaseSent, uploadReleasePhoto } from '../api/releaseOrder'
import { fmtLocalDay } from '../utils/format'
import { canShareFile, copyImage, downloadFile, isTouchDevice, openWhatsApp, shareOrDownload, toPng } from '../utils/share'
import { isIOS } from '../utils/siteShare'
import { shrinkPhoto } from '../utils/shrinkImage'
import { DropBox, errorText, outlineBtn } from './DocumentWindow'
import FullScreenCamera from './FullScreenCamera'

const waBtn = 'w-full inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl text-sm font-semibold bg-[#25D366] text-white hover:bg-[#1ebe5b] disabled:opacity-50 transition-colors'

// A pasted "+91 98765 43210" becomes its 10 digits.
const tenDigits = (v) => {
  const d = v.replace(/\D/g, '')
  return (d.length > 10 ? d.replace(/^(91|0)/, '') : d).slice(0, 10)
}

const inputCls = 'w-full rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#1d2923] px-3 py-2 text-sm text-gray-800 dark:text-gray-100'

// The release order for one customer, sent by hand as one
// WhatsApp message: the generation meter photo (the site link's, or one added
// here) with the text under it. A wa.me link can't carry a photo, so:
//   Android   the share menu takes both; the admin picks the chat
//   computer  the photo is copied and the chat opened with the text typed:
//             Ctrl+V there adds the photo, the text becoming its caption
//   iPhone    WhatsApp keeps only one of the two: photo first, then the text
// The photo may be left out. It goes to a dealer from the list (mobiles from
// the Dealer list) or a typed number.
const OTHER = 'other'
const TO_KEY = 'releaseOrder.to'   // last pick, remembered on this device
export default function ReleaseOrderModal({ customer, onPatch, onClose }) {
  const [order, setOrder] = useState(null)
  const [message, setMessage] = useState('')
  const [to, setTo] = useState(() => localStorage.getItem(TO_KEY) || '')
  const [typed, setTyped] = useState('')
  const [error, setError] = useState('')
  // The photo itself, fetched ahead: the share menu must open right on the tap.
  const [file, setFile] = useState(null)
  const [png, setPng] = useState(null)   // the same photo for the clipboard (computers)
  const [photoError, setPhotoError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [camera, setCamera] = useState(false)
  const [done, setDone] = useState({})
  const [pasteHint, setPasteHint] = useState('')
  const input = useRef(null)
  const picked = order?.recipients.find((r) => r.name === to)
  const typing = to === OTHER || Boolean(picked && !picked.phone)
  const phone = typing ? typed : picked?.phone || ''
  const phoneOk = /^[6-9]\d{9}$/.test(phone)
  const chat = picked ? `${picked.name} (${phone})` : phone
  const touch = isTouchDevice()
  const ios = isIOS()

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
    setPng(null)
    setPasteHint('')
    setPhotoError(false)
    // no-store: the copy <img> cached has no CORS header (see utils/siteShare.js).
    fetch(photo.url, { cache: 'no-store' })
      .then((r) => { if (!r.ok) throw new Error(r.status); return r.blob() })
      // Some browsers show the photo but block this download (an extension,
      // antivirus…): then it comes through our server.
      .catch((err) => {
        console.warn('Release order photo: direct download failed, using the server', err)
        return getReleasePhoto(customer.id).then((res) => res.data)
      })
      .then(async (blob) => {
        const jpeg = new File([blob], photo.name, { type: 'image/jpeg' })
        const copy = touch ? null : await toPng(jpeg).catch(() => null)
        if (live) { setPng(copy); setFile(jpeg) }
      })
      .catch(() => { if (live) setPhotoError(true) })
    return () => { live = false }
  }, [photo, touch, customer.id])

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
      setDone({})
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
      const res = await markReleaseSent(customer.id, what, phone)
      const { release_order, rts_ticked } = res.data.data
      onPatch?.({ release_order })
      if (rts_ticked) toast.success('RTS Upload ticked')
    } catch {
      toast.error("Couldn't mark it as sent")
    }
  }

  function sendMessage() {
    openWhatsApp(phone, message)
    record('message')
  }

  // Computers: the photo waits on the clipboard, the text in the chat.
  async function openChatWithPhoto() {
    const copied = Boolean(png) && await copyImage(png)
    if (!copied) downloadFile(file)
    openWhatsApp(phone, message)
    setPasteHint(copied
      ? 'Photo copied. In the WhatsApp chat press Ctrl+V: the photo opens with the message under it. Then press Send.'
      : 'This browser could not copy the photo, so it was downloaded. Drag it into the WhatsApp chat, then press Send.')
    record('both')
  }

  async function sendPhoto() {
    if (!touch || !canShareFile(file)) { openChatWithPhoto(); return }
    try {
      const result = await shareOrDownload(file, ios ? '' : message)
      if (result === 'busy') return
      record(ios ? 'photo' : 'both')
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
              {customer.CONSUMER_NAME}
              {sentAt && <> · <span className="text-green-700 dark:text-green-400">last sent {fmtLocalDay(sentAt)}{customer.release_order.sent_to && ` to ${customer.release_order.sent_to}`}</span></>}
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
                <label htmlFor="release-to" className="block mb-1.5 text-xs font-semibold text-gray-700 dark:text-gray-200">Send to</label>
                <select
                  id="release-to" value={picked || to === OTHER ? to : ''} className={inputCls}
                  onChange={(e) => { setTo(e.target.value); localStorage.setItem(TO_KEY, e.target.value); setTyped(''); setDone({}); setPasteHint('') }}
                >
                  <option value="" disabled>Choose…</option>
                  {order.recipients.map((r) => (
                    <option key={r.name} value={r.name}>{r.name} · {r.phone || 'no mobile saved'}</option>
                  ))}
                  <option value={OTHER}>Type a number…</option>
                </select>
                {typing && (
                  <>
                    <input
                      aria-label="Mobile number" inputMode="numeric" placeholder="10-digit mobile number"
                      value={typed} onChange={(e) => { setTyped(tenDigits(e.target.value)); setDone({}); setPasteHint('') }}
                      className={`${inputCls} mt-2`}
                    />
                    {typed.length === 10 && !phoneOk && <p className="mt-1 text-xs text-red-600 dark:text-red-400">Not a valid mobile number</p>}
                    {picked && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">{picked.name} has no mobile in the Dealer list. Add it in Dropdown lists and it shows here next time.</p>}
                  </>
                )}
              </div>
              <div>
                <label htmlFor="release-message" className="block mb-1.5 text-xs font-semibold text-gray-700 dark:text-gray-200">Message <span className="font-normal text-gray-500 dark:text-gray-400">· text between * * is bold in WhatsApp</span></label>
                <textarea
                  id="release-message" rows={9} value={message} onChange={(e) => setMessage(e.target.value)}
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
                {photoError && <p className="mt-1 text-xs text-red-600 dark:text-red-400">Couldn't load the photo. Check the internet and open this window again, or use Change photo.</p>}
              </div>
            </>
          )}
        </div>

        {order && (
          <div className="px-5 py-4 border-t border-gray-100 dark:border-white/5 space-y-2">
            {photo && (
              <button className={waBtn} onClick={sendPhoto} disabled={busy || !phoneOk || !file || !message.trim()}>
                {done.both || done.photo ? <Check className="w-4 h-4" /> : <MessageCircle className="w-4 h-4" />}
                {ios ? '1 · Send photo' : 'Send photo with message'}
              </button>
            )}
            <button className={photo && !ios ? `${outlineBtn} w-full` : waBtn} onClick={sendMessage} disabled={busy || !phoneOk || !message.trim()}>
              {done.message && <Check className="w-4 h-4" />}
              {!photo ? 'Send without photo' : ios ? '2 · Send message' : 'Send message only'}
            </button>
            <p className={`text-xs ${pasteHint ? 'font-semibold text-green-700 dark:text-green-400' : 'text-gray-500 dark:text-gray-400'}`}>
              {pasteHint || (!phoneOk ? 'Choose who to send it to first.' : !photo ? 'Opens the WhatsApp chat with the message typed. Press Send there.'
                : ios ? `iPhone sends them one after the other. Pick WhatsApp and the chat with ${chat} for the photo.`
                  : touch ? `Pick WhatsApp, then the chat with ${chat}. The message goes under the photo.`
                    : 'Opens the chat with the message typed and copies the photo: press Ctrl+V there, then Send.')}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400">Sending the message also ticks RTS Upload.</p>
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
