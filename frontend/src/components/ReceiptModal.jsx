import { useEffect, useMemo, useState } from 'react'
import { X, Download, Check, MessageCircle, Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { markReceiptSent } from '../api/installations'
import { fmtDate } from '../utils/format'
import { drawReceipt, receiptData, receiptImageFile, receiptMessage } from '../utils/receiptImage'
import { canShareFile, downloadFile, openWhatsApp } from '../utils/share'

const btn = 'inline-flex items-center gap-2 px-3 py-2.5 rounded-xl text-sm font-semibold transition-colors disabled:opacity-50'
const waSolid = `${btn} bg-[#25D366] text-white hover:bg-[#1ebe5b]`
const waOutline = `${btn} border border-[#25D366] text-[#128C7E] dark:text-[#25D366] hover:bg-[#25D366]/10`

// One payment's receipt: a preview of the image and the two WhatsApp steps.
// 1 opens the customer's chat by number with the message typed (no saved
// contact needed); 2 shares the image, and after 1 the customer is at the top
// of WhatsApp's recent chats. See utils/share.js for why it takes two steps.
export default function ReceiptModal({ customerId, receiptNo, entries, customer, total, onSent, onClose }) {
  const r = useMemo(() => receiptData(entries, receiptNo, customer, total), [entries, receiptNo, customer, total])
  // Drawn on open (a few milliseconds); the image file is made alongside so
  // it's ready before step 2, because the share menu must open within a few
  // seconds of the tap.
  const preview = useMemo(() => (r ? drawReceipt(document.createElement('canvas'), r).toDataURL('image/jpeg', 0.85) : ''), [r])
  const [file, setFile] = useState(null)
  const [messageSent, setMessageSent] = useState(false)

  useEffect(() => {
    if (!r) return
    let live = true
    receiptImageFile(r)
      .then((f) => { if (live) setFile(f) })
      .catch(() => toast.error("Couldn't draw the receipt"))
    return () => { live = false }
  }, [r])

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  if (!r) return null
  const p = r.payment
  const canShare = file ? canShareFile(file) : false

  async function recordSent() {
    try {
      const res = await markReceiptSent(customerId, p.receipt_no)
      onSent?.(res.data.data)
    } catch {
      // Not worth interrupting the send for: only the "sent" mark is lost.
    }
  }

  function sendMessage() {
    openWhatsApp(r.phone, receiptMessage(r))
    setMessageSent(true)
    recordSent()
  }

  async function shareImage() {
    if (!file) return
    try {
      if (canShare) {
        await navigator.share({ files: [file] })
      } else {
        downloadFile(file)
        toast.success('Receipt downloaded. Drag it into the WhatsApp chat.')
      }
      recordSent()
    } catch (err) {
      if (err?.name === 'NotAllowedError') toast.error('Tap Share receipt again.')
      else if (err?.name !== 'AbortError') toast.error("Couldn't open sharing. Use Download instead.")
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="w-full max-w-md max-h-[92vh] flex flex-col bg-white dark:bg-[#16201b] rounded-2xl shadow-xl border border-gray-200 dark:border-white/10"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label={`Receipt ${p.receipt_no}`}
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-gray-100 dark:border-white/5">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-900 dark:text-white">Receipt {p.receipt_no}</p>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              ₹{Number(p.amount || 0).toLocaleString('en-IN')} · {fmtDate(p.date) || 'no date'}
              {p.receipt_sent_at && <> · <span className="text-emerald-600 dark:text-emerald-400">sent {fmtDate(p.receipt_sent_at.slice(0, 10))}</span></>}
            </p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10" title="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 bg-gray-50 dark:bg-black/20">
          {preview
            ? <img src={preview} alt={`Receipt ${p.receipt_no}`} className="w-full rounded-lg border border-gray-200 dark:border-white/10 shadow-sm" />
            : <div className="h-64 flex items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-gray-400" /></div>}
        </div>

        <div className="px-5 py-4 border-t border-gray-100 dark:border-white/5 space-y-3">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-700 dark:text-gray-200">
            <MessageCircle className="w-4 h-4 text-[#25D366]" /> Send on WhatsApp
            {r.phone && <span className="font-normal text-gray-500 dark:text-gray-400">to {r.phone}</span>}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button className={`${messageSent ? waOutline : waSolid} justify-center`} onClick={sendMessage}>
              {messageSent ? <Check className="w-4 h-4" /> : <span className="font-bold">1</span>} Send message
            </button>
            <button className={`${messageSent ? waSolid : waOutline} justify-center`} onClick={shareImage} disabled={!file}>
              <span className="font-bold">2</span> Share receipt
            </button>
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {!messageSent
              ? `1 opens ${r.phone ? `${r.name || 'the customer'}'s chat` : 'WhatsApp (no mobile saved: pick the contact)'} with the message. Tap Send there, then come back for 2.`
              : canShare
                ? `Now tap Share receipt, pick WhatsApp, then ${r.name || 'the customer'} at the top of the recent chats, and Send.`
                : 'Now tap Share receipt: it downloads the image to drag into the WhatsApp chat.'}
          </p>
          <button
            className="w-full inline-flex items-center justify-center gap-1.5 py-2 text-xs font-medium rounded-lg border border-dashed border-gray-300 text-gray-600 hover:bg-gray-50 dark:border-white/15 dark:text-gray-300 dark:hover:bg-white/5"
            onClick={() => file && downloadFile(file)}
            disabled={!file}
          >
            <Download className="w-3.5 h-3.5" /> Download image
          </button>
        </div>
      </div>
    </div>
  )
}
