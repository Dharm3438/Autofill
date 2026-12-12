import { useEffect, useMemo, useState } from 'react'
import { Check, Copy, Link2, Loader2, MessageCircle, RefreshCw, X, XCircle } from 'lucide-react'
import toast from 'react-hot-toast'
import { cancelSiteLink, makeSiteLink, siteLinkInfo } from '../../api/site'
import { openWhatsApp } from '../../utils/share'
import { useConfirm } from '../../utils/useConfirm'

// Site links for one customer. Every worker gets their OWN link (7 days): the
// page opened from it shows their name (it can't be changed there), and what
// they send is saved as theirs. Pick a worker → their link is made (or the
// open one reused) → WhatsApp it to them, or copy it. Each worker's link can be
// renewed or cancelled on its own. Backend: /api/site-link/{id} (routers/site.py).

const day = (iso) => new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })

function message(info, link) {
  return [
    `Site work: ${info.customer_name}`,
    [info.address, info.city].filter(Boolean).join(', '),
    info.phone ? `Customer: ${info.phone}` : '',
    '',
    `${link.worker}, open this link on site to scan the panel and inverter serial numbers and add the photos:`,
    link.url,
  ].filter((l, i) => l || i === 3).join('\n')
}

export default function SiteLinkModal({ customerId, onClose }) {
  const [info, setInfo] = useState(null)
  const [picked, setPicked] = useState('')     // worker name
  const [busy, setBusy] = useState(false)
  const [confirm, dialog] = useConfirm()

  useEffect(() => {
    siteLinkInfo(customerId)
      .then(({ data }) => {
        setInfo(data.data)
        const first = data.data.assigned[0]?.name
        if (first && data.data.links.some((l) => l.worker === first)) setPicked(first)
      })
      .catch((e) => { toast.error(e.response?.data?.detail || 'Could not load the links'); onClose() })
  }, [customerId]) // eslint-disable-line react-hooks/exhaustive-deps

  const linkOf = (name) => info?.links.find((l) => l.worker === name) || null
  const phoneOf = (name) => info?.workers.find((w) => w.name === name)?.phone || null
  const others = useMemo(
    () => (info?.workers || []).filter((w) => !info.assigned.some((a) => a.name === w.name)),
    [info],
  )

  async function make(name, renew = false) {
    setBusy(true)
    try {
      const { data } = await makeSiteLink(customerId, name, renew)
      setInfo(data.data)
      setPicked(name)
      if (renew) toast.success(`New link for ${name}`)
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Could not make the link')
    } finally {
      setBusy(false)
    }
  }

  function pick(name) {
    if (!name) return
    if (linkOf(name)) setPicked(name)
    else make(name)
  }

  async function renew() {
    const ok = await confirm({
      title: `New link for ${picked}?`, tone: 'danger', confirmLabel: 'New link',
      body: `The link sent to ${picked} before stops working. Work already sent from it is kept.`,
    })
    if (ok) make(picked, true)
  }

  async function cancel(worker) {
    const ok = await confirm({
      title: worker ? `Cancel ${worker}'s link?` : 'Cancel every link?', tone: 'danger', confirmLabel: 'Cancel link',
      body: `${worker ? `${worker} can` : 'Workers can'} no longer open it. Work already sent is kept.`,
    })
    if (!ok) return
    try {
      const { data } = await cancelSiteLink(customerId, worker)
      setInfo(data.data)
      if (!worker || worker === picked) setPicked('')
      toast.success('Link cancelled')
    } catch (e) {
      toast.error(e.response?.data?.detail || 'Could not cancel')
    }
  }

  async function copy(link) {
    try {
      await navigator.clipboard.writeText(message(info, link))
      toast.success('Copied')
    } catch {
      toast.error('Could not copy')
    }
  }

  const current = picked ? linkOf(picked) : null

  function workerRow(name, tag) {
    const live = linkOf(name)
    const on = picked === name
    return (
      <button key={name} type="button" disabled={busy} onClick={() => pick(name)}
        className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-lg border text-sm text-left ${on ? 'border-[#1a3a2a] bg-emerald-50 dark:bg-emerald-500/10' : 'border-gray-200 dark:border-white/10'}`}>
        <span className="flex items-center gap-2 min-w-0">
          {on ? <Check className="w-4 h-4 text-[#1a3a2a] shrink-0" /> : <span className="w-4" />}
          <span className="font-medium truncate">{name}</span>
          {tag && <span className="text-[11px] px-1.5 rounded bg-gray-100 dark:bg-white/10 text-gray-600">{tag}</span>}
        </span>
        <span className="text-xs text-gray-500 shrink-0">{live ? `link open · ${day(live.expires_at)}` : 'no link yet'}</span>
      </button>
    )
  }

  return (
    <div className="fixed inset-0 z-[55] bg-black/40 flex items-end sm:items-center justify-center" onClick={onClose}>
      <div className="bg-white dark:bg-[#16201b] w-full sm:max-w-md sm:rounded-2xl rounded-t-2xl p-5 max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Site link">
        <div className="flex items-center justify-between mb-3">
          <div className="font-semibold flex items-center gap-2 text-gray-900 dark:text-gray-100"><Link2 className="w-4 h-4" /> Site link</div>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-400"><X className="w-5 h-5" /></button>
        </div>
        {!info ? (
          <div className="flex items-center gap-2 text-sm text-gray-600 py-6 justify-center"><Loader2 className="w-4 h-4 animate-spin" /> Loading…</div>
        ) : (
          <>
            <div className="text-sm text-gray-700 dark:text-gray-300">{info.customer_name}</div>
            <div className="text-xs text-gray-500 mb-3">
              Each worker gets their own link: it shows their name and saves the work as theirs.
            </div>

            <div className="text-xs font-semibold text-gray-500 uppercase mb-1.5">Send to</div>
            <div className="space-y-1.5 mb-2">
              {info.assigned.map((w) => workerRow(w.name, 'assigned'))}
              {info.links.filter((l) => !info.assigned.some((a) => a.name === l.worker)).map((l) => workerRow(l.worker))}
              {others.length > 0 && (
                <select value="" disabled={busy} className="w-full px-3 py-2 rounded-lg border text-sm dark:bg-transparent"
                  onChange={(e) => pick(e.target.value)}>
                  <option value="" disabled>{info.assigned.length ? 'Another worker…' : 'Pick a worker…'}</option>
                  {others.filter((w) => !linkOf(w.name)).map((w) => <option key={w.name} value={w.name}>{w.name}{w.phone ? '' : ' (no mobile)'}</option>)}
                </select>
              )}
              {!info.workers.length && <div className="text-sm text-amber-700">No workers in the Workers list yet (Dropdown Lists → Workers).</div>}
            </div>

            {busy && !current && <div className="flex items-center gap-2 text-sm text-gray-600 py-3"><Loader2 className="w-4 h-4 animate-spin" /> Making the link…</div>}

            {current && (
              <div className="rounded-xl border border-[#1a3a2a]/30 p-3 mb-3">
                <div className="text-sm font-semibold mb-1">{current.worker}&apos;s link</div>
                <div className="text-xs text-gray-500 mb-2">Open until {day(current.expires_at)}</div>
                <div className="text-xs font-mono break-all bg-gray-50 dark:bg-white/5 rounded-lg p-2 mb-2 text-gray-700 dark:text-gray-300">{current.url}</div>
                <button type="button" onClick={() => openWhatsApp(phoneOf(current.worker), message(info, current))}
                  className="w-full flex items-center justify-center gap-2 px-3 py-2.5 rounded-lg bg-green-600 text-white text-sm font-medium mb-2">
                  <MessageCircle className="w-4 h-4" /> WhatsApp to {current.worker}{phoneOf(current.worker) ? '' : ' (no mobile saved)'}
                </button>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => copy(current)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-sm"><Copy className="w-4 h-4" /> Copy</button>
                  <button type="button" onClick={renew} disabled={busy} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-sm"><RefreshCw className="w-4 h-4" /> New link</button>
                  <button type="button" onClick={() => cancel(current.worker)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-sm text-red-700"><XCircle className="w-4 h-4" /> Cancel</button>
                </div>
              </div>
            )}

            {info.shared_link && (
              <div className="text-xs text-gray-500 mb-2">
                An older shared link (workers pick their name) is open until {day(info.shared_link.expires_at)}.
              </div>
            )}
            {(info.links.length > 0 || info.shared_link) && (
              <button type="button" onClick={() => cancel(null)} className="text-xs text-red-700 underline">Cancel every link of this customer</button>
            )}
          </>
        )}
      </div>
      {dialog}
    </div>
  )
}
