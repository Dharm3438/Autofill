import { useEffect, useState } from 'react'
import { X, Check, Copy, MessageCircle, Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { createSigningLink, markSigningLinkSent } from '../api/documents'
import { fmtLocalDay } from '../utils/format'
import { openWhatsApp } from '../utils/share'
import { signingMessage } from '../utils/signingMessage'

const btn = 'inline-flex items-center justify-center gap-2 px-3 py-2.5 rounded-xl text-sm font-semibold transition-colors disabled:opacity-50'
const waSolid = `${btn} bg-[#25D366] text-white hover:bg-[#1ebe5b]`
const outline = `${btn} border border-gray-300 text-gray-700 hover:bg-gray-50 dark:border-white/15 dark:text-gray-200 dark:hover:bg-white/5`

// Sends a customer their signing link on WhatsApp, like quotations and
// receipts (utils/share.js): opening the window makes a fresh link; "Send on
// WhatsApp" opens the customer's chat by number with the message typed, and
// the admin taps Send there. We can't know whether they did, so the tap on
// our button (or Copy) is what marks the link sent.
export default function SigningLinkModal({ customer, onSent, onClose }) {
  const [link, setLink] = useState(null)
  const [error, setError] = useState('')
  const [sent, setSent] = useState(false)
  // Documents made with an older layout are remade by the server first (409
  // with `refreshing`): show its message and ask again every few seconds.
  const [waiting, setWaiting] = useState('')

  useEffect(() => {
    let live = true
    let timer = null
    const started = Date.now()
    function ask() {
      createSigningLink(customer.id)
        .then((res) => { if (live) { setWaiting(''); setLink(res.data.data) } })
        .catch((err) => {
          if (!live) return
          const detail = err.response?.data?.detail
          if (detail?.refreshing && Date.now() - started < 3 * 60 * 1000) {
            setWaiting(detail.message)
            timer = setTimeout(ask, 3000)
            return
          }
          setWaiting('')
          setError((typeof detail === 'string' ? detail : detail?.message) || "Couldn't create the signing link")
        })
    }
    ask()
    return () => { live = false; clearTimeout(timer) }
  }, [customer.id])

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  async function record(via) {
    try {
      const res = await markSigningLinkSent(customer.id, link.token, via)
      onSent?.(res.data.data)
    } catch {
      // Not worth interrupting the send for: only the "sent" mark is lost.
      toast.error("Couldn't mark the link as sent")
    }
  }

  function sendWhatsApp() {
    // Opened right inside the click (the link is already made), so no browser
    // blocks it as a pop-up.
    openWhatsApp(link.phone, signingMessage(link))
    setSent(true)
    record('whatsapp')
  }

  async function copyMessage() {
    try {
      await navigator.clipboard.writeText(signingMessage(link))
      toast.success('Message with the link copied')
      setSent(true)
      record('copy')
    } catch {
      toast.error("Couldn't copy. Select the message and copy it instead.")
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="w-full max-w-md max-h-[92vh] flex flex-col bg-white dark:bg-[#16201b] rounded-2xl shadow-xl border border-gray-200 dark:border-white/10"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Send signing link"
      >
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-gray-100 dark:border-white/5">
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-900 dark:text-white">Send signing link</p>
            <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
              {customer.CONSUMER_NAME}{link?.phone && <> · {link.phone}</>}
              {customer.signing_link_sent_at && (
                <> · <span className="text-blue-600 dark:text-blue-400">last sent {fmtLocalDay(customer.signing_link_sent_at)}</span></>
              )}
            </p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-white/10" title="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 bg-gray-50 dark:bg-black/20">
          {error ? (
            <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
          ) : !link ? (
            <div className="h-40 flex items-center justify-center gap-2 text-sm text-gray-500">
              <Loader2 className="w-5 h-5 animate-spin flex-shrink-0" /> {waiting || 'Making the link…'}
            </div>
          ) : (
            <pre className="whitespace-pre-wrap break-words font-sans text-sm text-gray-800 dark:text-gray-100 bg-white dark:bg-white/5 rounded-lg border border-gray-200 dark:border-white/10 p-3 select-all">
              {signingMessage(link)}
            </pre>
          )}
        </div>

        {link && (
          <div className="px-5 py-4 border-t border-gray-100 dark:border-white/5 space-y-3">
            <div className="grid grid-cols-[1fr_auto] gap-2">
              <button className={waSolid} onClick={sendWhatsApp}>
                {sent ? <Check className="w-4 h-4" /> : <MessageCircle className="w-4 h-4" />}
                {sent ? 'Open WhatsApp again' : 'Send on WhatsApp'}
              </button>
              <button className={outline} onClick={copyMessage} title="Copy the message with the link">
                <Copy className="w-4 h-4" /> Copy
              </button>
            </div>
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {sent
                ? 'Marked as sent. Make sure you pressed Send in WhatsApp.'
                : `Opens ${customer.CONSUMER_NAME || 'the customer'}'s WhatsApp chat with the message typed. Press Send there.${link?.otp_required === false ? '' : ' The OTP goes to their email.'}`}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}
