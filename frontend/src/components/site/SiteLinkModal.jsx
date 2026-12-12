import { useEffect, useState } from 'react'
import { Copy, Link2, Loader2, MessageCircle, RefreshCw, X, XCircle } from 'lucide-react'
import toast from 'react-hot-toast'
import { cancelSiteLink, makeSiteLink } from '../../api/site'
import { openWhatsApp } from '../../utils/share'
import { useConfirm } from '../../utils/useConfirm'

// The customer's site link (7 days) for workers: send it to a worker on
// WhatsApp, copy it, make a new one (the old stops working) or cancel it.
// Backend: POST/DELETE /api/site-link/{id} (routers/site.py).

function message(link) {
  return [
    `Site work: ${link.customer_name}`,
    [link.address, link.city].filter(Boolean).join(', '),
    link.phone ? `Customer: ${link.phone}` : '',
    '',
    'Open this link on site to scan the panel and inverter serial numbers and add the photos:',
    link.url,
  ].filter((l, i) => l || i === 3).join('\n')
}

export default function SiteLinkModal({ customerId, onClose }) {
  const [link, setLink] = useState(null)
  const [busy, setBusy] = useState(false)
  const [confirm, dialog] = useConfirm()

  async function load(renew = false) {
    setBusy(true)
    try {
      const { data } = await makeSiteLink(customerId, renew)
      setLink(data.data)
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Could not make the link')
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => { load() }, [customerId]) // eslint-disable-line react-hooks/exhaustive-deps

  async function renew() {
    const ok = await confirm({
      title: 'Make a new link?', tone: 'danger', confirmLabel: 'New link',
      body: 'The link sent before stops working. Work already sent from it is kept.',
    })
    if (ok) load(true)
  }

  async function cancel() {
    const ok = await confirm({
      title: 'Cancel the link?', tone: 'danger', confirmLabel: 'Cancel link',
      body: 'Workers can no longer open it. Work already sent is kept.',
    })
    if (!ok) return
    try {
      await cancelSiteLink(customerId)
      toast.success('Link cancelled')
      onClose()
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Could not cancel')
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(message(link))
      toast.success('Copied')
    } catch {
      toast.error('Could not copy')
    }
  }

  const others = (link?.workers || []).filter((w) => !link.assigned.some((a) => a.name === w.name))

  return (
    <div className="fixed inset-0 z-[55] bg-black/40 flex items-end sm:items-center justify-center" onClick={onClose}>
      <div className="bg-white dark:bg-[#16201b] w-full sm:max-w-md sm:rounded-2xl rounded-t-2xl p-5 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Site link">
        <div className="flex items-center justify-between mb-3">
          <div className="font-semibold flex items-center gap-2 text-gray-900 dark:text-gray-100"><Link2 className="w-4 h-4" /> Site link</div>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-400"><X className="w-5 h-5" /></button>
        </div>
        {!link ? (
          <div className="flex items-center gap-2 text-sm text-gray-600 py-6 justify-center"><Loader2 className="w-4 h-4 animate-spin" /> Making the link…</div>
        ) : (
          <>
            <div className="text-sm text-gray-700 dark:text-gray-300 mb-1">{link.customer_name}</div>
            <div className="text-xs text-gray-500 mb-3">
              Open until {new Date(link.expires_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}.
              Workers scan the serials and add photos; it is saved straight into the customer.
            </div>
            <div className="text-xs font-mono break-all bg-gray-50 dark:bg-white/5 rounded-lg p-2 mb-3 text-gray-700 dark:text-gray-300">{link.url}</div>
            <div className="text-xs font-semibold text-gray-500 uppercase mb-1.5">Send on WhatsApp</div>
            <div className="space-y-1.5 mb-3">
              {link.assigned.map((w) => (
                <button key={w.name} type="button" onClick={() => openWhatsApp(w.phone, message(link))}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-green-600 text-white text-sm">
                  <span className="flex items-center gap-2"><MessageCircle className="w-4 h-4" /> {w.name}</span>
                  <span className="text-xs opacity-80">assigned</span>
                </button>
              ))}
              {others.length > 0 && (
                <select defaultValue="" className="w-full px-3 py-2 rounded-lg border text-sm dark:bg-transparent"
                  onChange={(e) => {
                    const w = others.find((o) => o.name === e.target.value)
                    e.target.value = ''
                    if (w) openWhatsApp(w.phone, message(link))
                  }}>
                  <option value="" disabled>Send to another worker…</option>
                  {others.map((w) => <option key={w.name} value={w.name}>{w.name}{w.phone ? '' : ' (no mobile)'}</option>)}
                </select>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <button type="button" onClick={copy} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border text-sm"><Copy className="w-4 h-4" /> Copy</button>
              <button type="button" onClick={renew} disabled={busy} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border text-sm"><RefreshCw className="w-4 h-4" /> New link</button>
              <button type="button" onClick={cancel} className="flex items-center gap-1.5 px-3 py-2 rounded-lg border text-sm text-red-700"><XCircle className="w-4 h-4" /> Cancel link</button>
            </div>
          </>
        )}
      </div>
      {dialog}
    </div>
  )
}
