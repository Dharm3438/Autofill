import { useState, useEffect, useRef, Fragment } from 'react'
import { Pencil, Trash2, FileText, Send, Download, Printer, ClipboardList, ChevronDown, ChevronUp, Loader2, UploadCloud, Landmark } from 'lucide-react'
import { deleteCustomer, getCustomerDetailsSheet, updateCustomer } from '../api/customers'
import {
  generateDocs, getDocStatus, downloadZip, downloadNpAgreement,
  getBundleLinks, getNpAgreementLinks,
} from '../api/documents'
import { saveBlob, zipFromLinks, npAgreementFromLinks } from '../utils/directDownload'
import UploadsModal from './UploadsModal'
import BankLetterModal from './BankLetterModal'
import MissingFieldsModal from './MissingFieldsModal'
import SigningLinkModal from './SigningLinkModal'
import toast from 'react-hot-toast'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR, fmtKw, fmtDate, fmtLocalDay } from '../utils/format'
import { formatAadhaar } from '../utils/customerFields'

// The stamped NP first page is the only upload required before the signing
// link can be sent; the installation photo and DCR are optional.
function canSendLink(c) {
  return Boolean((c.uploads || {}).np_stamp)
}

const DOC_STATUS_STYLES = {
  none:       'bg-gray-100 text-gray-500 border border-gray-200 dark:bg-white/5 dark:text-gray-400 dark:border-white/10',
  generating: 'bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/20',
  complete:   'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/20',
  failed:     'bg-red-50 text-red-600 border border-red-200 dark:bg-red-500/10 dark:text-red-300 dark:border-red-500/20',
}

const SIGN_STATUS_STYLES = {
  none:   'bg-gray-100 text-gray-500 border border-gray-200 dark:bg-white/5 dark:text-gray-400 dark:border-white/10',
  sent:   'bg-blue-50 text-blue-700 border border-blue-200 dark:bg-blue-500/10 dark:text-blue-300 dark:border-blue-500/20',
  signed: 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/20',
}

const STATUS_LABELS = {
  none:       'Not Generated',
  generating: 'Generating…',
  complete:   'Complete',
  failed:     'Failed',
  sent:       'Link Sent',
  signed:     'Signed',
}

// How often to ask whether document generation has finished. Generation takes
// a while; asking more often only adds load on the server.
const DOC_STATUS_POLL_MS = 5000

// On-hold customers are out of the New / Old lists; All, On hold and a search
// still show them, marked (who / why only reaches admins).
function HoldBadge({ c }) {
  if (!c.on_hold) return null
  return (
    <span
      title={c.hold?.reason ? `On hold: ${c.hold.reason}` : 'On hold'}
      className="flex-shrink-0 text-[11px] font-medium px-2 py-0.5 rounded-full bg-sky-50 text-sky-700 border border-sky-200 dark:bg-sky-500/10 dark:text-sky-300 dark:border-sky-500/20"
    >
      On hold
    </span>
  )
}

// Bank document for a customer's loan (BANK_LOAN text): Bajaj Finance gets the
// work completion letter, every other bank the guarantee certificate.
const isBajajLoan = (c) => /bajaj/i.test(c.BANK_LOAN || '')

export default function CustomerTable({ customers, onEdit, onRefresh, onRowReplace, onRowPatch }) {
  const [expanded, setExpanded]   = useState(null)
  const [loadingId, setLoadingId] = useState(null)
  const [uploadsFor, setUploadsFor] = useState(null)
  const [bankLetterFor, setBankLetterFor] = useState(null)
  // When generation is blocked by missing fields, hold { customer, report }.
  const [missingFor, setMissingFor] = useState(null)
  // Customer whose signing link is being sent on WhatsApp.
  const [linkFor, setLinkFor] = useState(null)
  const pollingRef = useRef({})

  // What this user may do. Buttons they can't use aren't rendered at all; the
  // backend rejects the calls regardless.
  const { can } = useAuth()
  const showDocs  = can(PERM.DOCUMENTS_MANAGE)
  const canUpload = can(PERM.UPLOADS_MANAGE)
  const canSign   = can(PERM.SIGNING_SEND)
  const canEdit   = can(PERM.CUSTOMERS_UPDATE)
  const canDelete = can(PERM.CUSTOMERS_DELETE)
  const hasDocActions = showDocs || canUpload || canSign
  const colCount = 5 + (showDocs ? 2 : 0)

  // Latest row-patch callback for the polling intervals, so they never call a
  // stale one and the polling effect doesn't restart when it changes.
  const onRowPatchRef = useRef(onRowPatch)
  useEffect(() => { onRowPatchRef.current = onRowPatch }, [onRowPatch])

  // Poll each customer whose documents are generating until they finish, then
  // update just that row from the status response — no list refetch. One
  // interval per customer: started when a row turns 'generating', stopped when
  // it stops (or leaves the page), and all stopped when the table unmounts.
  useEffect(() => {
    // The status endpoint needs the documents permission; without it every
    // poll would only be rejected.
    const generating = showDocs ? customers.filter(c => c.doc_status === 'generating') : []
    const generatingIds = new Set(generating.map(c => c.id))

    Object.keys(pollingRef.current).forEach(id => {
      if (!generatingIds.has(id)) {
        clearInterval(pollingRef.current[id])
        delete pollingRef.current[id]
      }
    })

    generating.forEach(c => {
      if (pollingRef.current[c.id]) return
      const stop = () => {
        clearInterval(pollingRef.current[c.id])
        delete pollingRef.current[c.id]
      }
      let inFlight = false
      pollingRef.current[c.id] = setInterval(async () => {
        // A check can take minutes while the server wakes up (the request waits
        // instead of failing); don't stack more checks behind it meanwhile.
        if (inFlight) return
        inFlight = true
        try {
          const res = await getDocStatus(c.id)
          const status = res.data.data.doc_status
          if (status !== 'generating') {
            stop()
            onRowPatchRef.current(c.id, { doc_status: status })
            if (status === 'complete') toast.success(`Docs ready for ${c.CONSUMER_NAME}`)
            if (status === 'failed')   toast.error(`Doc generation failed for ${c.CONSUMER_NAME}`)
          }
        } catch {
          stop()
        } finally {
          inFlight = false
        }
      }, DOC_STATUS_POLL_MS)
    })
  }, [customers, showDocs])

  useEffect(() => () => {
    Object.values(pollingRef.current).forEach(clearInterval)
    pollingRef.current = {}
  }, [])

  async function handleDelete(customer) {
    if (!confirm(`Delete ${customer.CONSUMER_NAME}? This cannot be undone.`)) return
    try {
      await deleteCustomer(customer.id)
      toast.success('Customer deleted')
      onRefresh()
    } catch {
      toast.error('Failed to delete customer')
    }
  }

  async function handleGenerateDocs(customer) {
    setLoadingId(`gen-${customer.id}`)
    try {
      await generateDocs(customer.id)
      toast.success('Document generation started')
      // Show it as generating straight away; the poller above takes it from here.
      onRowPatch(customer.id, { doc_status: 'generating' })
    } catch (err) {
      const detail = err.response?.data?.detail
      // 422 carries a structured report of which required fields are missing —
      // show the blocking popup instead of a generic toast.
      if (err.response?.status === 422 && detail && typeof detail === 'object') {
        setMissingFor({ customer, report: detail })
      } else {
        toast.error((typeof detail === 'string' && detail) || 'Failed to start generation')
      }
    } finally {
      setLoadingId(null)
    }
  }

  // The link goes out on WhatsApp (SigningLinkModal); the OTP still goes to
  // the customer's email, so both are needed.
  function handleSendLink(customer) {
    if (String(customer.CONSUMER_PHONE || '').replace(/\D/g, '').length !== 10) {
      toast.error('Customer has no 10-digit mobile number for WhatsApp')
      return
    }
    if (!customer.CONSUMER_EMAIL) {
      toast.error('Customer has no email address (the OTP is sent to it)')
      return
    }
    setLinkFor(customer)
  }

  // Files come straight from R2 (free) and are zipped here; the server-built
  // zip is only the fallback (it costs Render bandwidth).
  async function handleDownload(customer) {
    setLoadingId(`dl-${customer.id}`)
    const filename = `${customer.CONSUMER_NAME}_documents.zip`
    try {
      try {
        const res = await getBundleLinks(customer.id)
        saveBlob(await zipFromLinks(res.data.data.files), filename)
      } catch (err) {
        console.warn('Direct download failed; using the server zip instead.', err)
        const res = await downloadZip(customer.id)
        saveBlob(res.data, filename)
      }
    } catch {
      toast.error('Failed to download documents')
    } finally {
      setLoadingId(null)
    }
  }

  // The whole filled NP Agreement (unsigned; the generated first page, not the
  // stamped upload), opened in a new tab to print: the first page goes onto
  // stamp paper and is uploaded back as the stamped page. The tab opens on the
  // tap, before the PDF is ready, so pop-up blockers allow it.
  async function handlePrintAgreement(customer) {
    setLoadingId(`print-${customer.id}`)
    const win = window.open('', '_blank')
    if (win) win.document.write('<p style="font-family:sans-serif;padding:2rem">Preparing NP Agreement…</p>')
    try {
      let blob
      try {
        blob = await npAgreementFromLinks((await getNpAgreementLinks(customer.id)).data.data)
      } catch (err) {
        console.warn('Direct download failed; using the server copy instead.', err)
        blob = (await downloadNpAgreement(customer.id)).data
      }
      const url = URL.createObjectURL(blob)
      setTimeout(() => URL.revokeObjectURL(url), 10 * 60000)
      if (win) win.location.href = url
      else if (!window.open(url, '_blank')) toast.error('Allow pop-ups to open the document for printing')
    } catch {
      if (win) win.close()
      toast.error('Failed to open NP Agreement')
    } finally {
      setLoadingId(null)
    }
  }

  // Opens the filled one-page Customer Details sheet in a new tab, where the
  // browser's PDF viewer prints it exactly as designed. Built from the
  // customer's current data, so it works before documents are generated.
  async function handlePrintDetails(customer) {
    setLoadingId(`details-${customer.id}`)
    try {
      const res = await getCustomerDetailsSheet(customer.id)
      const url = URL.createObjectURL(res.data)
      const win = window.open(url, '_blank')
      if (!win) toast.error('Allow pop-ups to open the customer details sheet')
      setTimeout(() => URL.revokeObjectURL(url), 60000)
    } catch {
      toast.error('Failed to open customer details sheet')
    } finally {
      setLoadingId(null)
    }
  }

  function docBadge(c) {
    return (
      <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${DOC_STATUS_STYLES[c.doc_status] || DOC_STATUS_STYLES.none}`}>
        {c.doc_status === 'generating' && <Loader2 className="w-3 h-3 animate-spin" />}
        {STATUS_LABELS[c.doc_status] || 'Not Generated'}
      </span>
    )
  }

  function signBadge(c) {
    return (
      <span
        title={c.signing_link_sent_at ? `Link sent ${fmtLocalDay(c.signing_link_sent_at)}${c.signing_link_sent_via === 'copy' ? ' (copied)' : ' on WhatsApp'}` : undefined}
        className={`inline-flex items-center px-2.5 py-1 rounded-full text-xs font-medium ${SIGN_STATUS_STYLES[c.signing_status] || SIGN_STATUS_STYLES.none}`}
      >
        {STATUS_LABELS[c.signing_status] || 'Not Sent'}
      </span>
    )
  }

  function actions(c) {
    return (
      <div className="flex items-center gap-0.5">
        {/* Customer Details sheet: everyone on the Customers page (data entry
            prints the customers they added); the rest are document staff only. */}
        <button
          title="Print Customer Details"
          onClick={() => handlePrintDetails(c)}
          disabled={loadingId === `details-${c.id}`}
          className="p-2 rounded-lg hover:bg-amber-50 dark:hover:bg-amber-500/10 text-amber-600 dark:text-amber-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          {loadingId === `details-${c.id}` ? <Loader2 className="w-4 h-4 animate-spin" /> : <ClipboardList className="w-4 h-4" />}
        </button>

        {showDocs && (<>
        <button
          title="Generate Documents"
          onClick={() => handleGenerateDocs(c)}
          disabled={loadingId === `gen-${c.id}` || c.doc_status === 'generating'}
          className="p-2 rounded-lg hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10 text-[#1a3a2a] dark:text-emerald-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          {loadingId === `gen-${c.id}` ? <Loader2 className="w-4 h-4 animate-spin" /> : <FileText className="w-4 h-4" />}
        </button>

        <button
          title="Print NP Agreement (full, filled, unsigned — first page goes on stamp paper)"
          onClick={() => handlePrintAgreement(c)}
          disabled={loadingId === `print-${c.id}` || c.doc_status !== 'complete'}
          className="p-2 rounded-lg hover:bg-indigo-50 dark:hover:bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          {loadingId === `print-${c.id}` ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
        </button>
        </>)}

        {canUpload && (
        <button
          title="Upload Documents (Installation Photo, Stamped NP Page, DCR)"
          onClick={() => setUploadsFor(c)}
          className={`relative p-2 rounded-lg hover:bg-violet-50 dark:hover:bg-violet-500/10 transition-colors ${canSendLink(c) ? 'text-violet-600 dark:text-violet-400' : 'text-violet-400 dark:text-violet-400/60'}`}
        >
          <UploadCloud className="w-4 h-4" />
          {!canSendLink(c) && (
            <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-amber-500" />
          )}
        </button>
        )}

        {canUpload && c.BANK_LOAN && (
        <button
          title={isBajajLoan(c)
            ? 'Bank Letter (Bajaj Finance) — work completion with panel serial numbers'
            : `Guarantee Certificate (${c.BANK_LOAN}) — with panel serial numbers`}
          onClick={() => setBankLetterFor(c)}
          className="p-2 rounded-lg hover:bg-sky-50 dark:hover:bg-sky-500/10 text-sky-700 dark:text-sky-400 transition-colors"
        >
          <Landmark className="w-4 h-4" />
        </button>
        )}

        {canSign && (
        <button
          title={canSendLink(c) ? 'Send Signing Link on WhatsApp' : 'Upload the Stamped NP first page before sending'}
          onClick={() => handleSendLink(c)}
          disabled={c.doc_status !== 'complete' || !canSendLink(c)}
          className="p-2 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-500/10 text-blue-600 dark:text-blue-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          <Send className="w-4 h-4" />
        </button>
        )}

        {showDocs && (
        <button
          title="Download All Documents (full NP Agreement included — for bank / loan papers)"
          onClick={() => handleDownload(c)}
          disabled={loadingId === `dl-${c.id}` || c.doc_status !== 'complete'}
          className="p-2 rounded-lg hover:bg-emerald-50 dark:hover:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          {loadingId === `dl-${c.id}` ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
        </button>
        )}

        {hasDocActions && (canEdit || canDelete) && (
          <div className="w-px h-4 bg-gray-200 dark:bg-white/10 mx-1" />
        )}

        {canEdit && (
        <button
          title="Edit"
          onClick={() => onEdit(c)}
          className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
        >
          <Pencil className="w-4 h-4" />
        </button>
        )}

        {canDelete && (
        <button
          title="Delete"
          onClick={() => handleDelete(c)}
          className="p-2 rounded-lg hover:bg-red-50 dark:hover:bg-red-500/10 text-gray-400 dark:text-gray-500 hover:text-red-500 dark:hover:text-red-400 transition-colors"
        >
          <Trash2 className="w-4 h-4" />
        </button>
        )}
      </div>
    )
  }

  function detailGrid(c) {
    return (
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
        {[
          ['Pin Code', c.PIN_CODE],
          ['Email', c.CONSUMER_EMAIL],
          ['Aadhar', formatAadhaar(c.CONSUMER_AADHAR)],
          ['Consumer No', c.CONSUMER_NO],
          ['Application Date', fmtDate(c.CONSUMER_APP_DATE)],
          ['Subsidy Portal App No', c.SUBSIDY_APP_NO],
          ['Subsidy Portal App Date', fmtDate(c.SUBSIDY_APP_DATE)],
          ['Bank Loan', c.BANK_LOAN],
          ['Name Change', c.NAME_CHANGE ? 'Yes' : null],
          ['Solar Capacity', fmtKw(c.SOLAR_CAPACITY)],
          ['Residential / Commercial', c.INSTALLATION_TYPE],
          ['Phase', c.PHASE],
          ['Inverter Make', c.INVERTER_MAKE],
          ['Panel Company', c.PANEL_COMPANY],
          ['No of Panels', c.NO_OF_PANEL],
          ['Installation City', c.INSTALLATION_CITY],
          ['Installation District', c.INSTALLATION_DISTRICT],
          ['Installation Date', fmtDate(c.INSTALLATION_DATE)],
          ['System Cost', fmtINR(c.SYSTEM_COST)],
          // Only returned by the API to document users.
          ['Agreement System Cost', fmtINR(c.AGREEMENT_SYSTEM_COST)],
          ['Notes', c.NOTES],
        ].filter(([, val]) => val).map(([label, val]) => (
          <div key={label} className="bg-white dark:bg-white/5 rounded-lg px-3 py-2 border border-[#1a3a2a]/10 dark:border-white/10">
            <p className="text-xs text-gray-400 dark:text-gray-500 mb-0.5">{label}</p>
            <p className="text-sm font-medium text-gray-800 dark:text-gray-200 break-words whitespace-pre-wrap">{val}</p>
          </div>
        ))}
      </div>
    )
  }

  return (
    <>
      {/* Desktop / tablet: table */}
      <div className="hidden md:block overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="bg-gray-50 dark:bg-white/5 border-b-2 border-gray-100 dark:border-white/10">
              <th className="text-left px-5 py-3.5 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Name</th>
              <th className="text-left px-5 py-3.5 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Portal Date</th>
              <th className="text-left px-5 py-3.5 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Consumer No</th>
              <th className="text-left px-5 py-3.5 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Phone</th>
              {showDocs && <th className="text-left px-5 py-3.5 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Docs</th>}
              {showDocs && <th className="text-left px-5 py-3.5 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Signing</th>}
              <th className="text-right px-5 py-3.5 text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 dark:divide-white/10">
            {customers.map((c) => (
              <Fragment key={c.id}>
                <tr
                  className={`transition-colors ${expanded === c.id ? 'bg-[#f0f7f3] dark:bg-white/5' : 'bg-white dark:bg-[#16201b] hover:bg-[#f0f7f3] dark:hover:bg-white/5'}`}
                >
                  <td className="px-5 py-4">
                    <button
                      onClick={() => setExpanded(expanded === c.id ? null : c.id)}
                      className="flex items-center gap-2 font-semibold text-gray-800 dark:text-gray-100 hover:text-[#1a3a2a] dark:hover:text-emerald-400 transition-colors text-left"
                    >
                      <span className={`w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 ${expanded === c.id ? 'bg-[#1a3a2a] text-white' : 'bg-gray-100 dark:bg-white/10 text-gray-500 dark:text-gray-400'}`}>
                        {expanded === c.id
                          ? <ChevronUp className="w-3 h-3" />
                          : <ChevronDown className="w-3 h-3" />}
                      </span>
                      {c.CONSUMER_NAME}
                      <HoldBadge c={c} />
                    </button>
                  </td>
                  <td className="px-5 py-4 text-gray-600 dark:text-gray-300 whitespace-nowrap">{c.SUBSIDY_APP_DATE ? fmtDate(c.SUBSIDY_APP_DATE) : '—'}</td>
                  <td className="px-5 py-4 text-gray-500 dark:text-gray-400 font-mono text-xs">{c.CONSUMER_NO || '—'}</td>
                  <td className="px-5 py-4 text-gray-600 dark:text-gray-300">{c.CONSUMER_PHONE}</td>
                  {showDocs && <td className="px-5 py-4">{docBadge(c)}</td>}
                  {showDocs && <td className="px-5 py-4">{signBadge(c)}</td>}
                  <td className="px-5 py-4">
                    <div className="flex justify-end">{actions(c)}</div>
                  </td>
                </tr>

                {expanded === c.id && (
                  <tr className="bg-[#f0f7f3]/70 dark:bg-white/5">
                    <td colSpan={colCount} className="px-5 py-4">{detailGrid(c)}</td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {/* Mobile: stacked cards */}
      <div className="md:hidden divide-y divide-gray-100 dark:divide-white/10">
        {customers.map((c) => (
          <div key={c.id} className="p-4">
            <div className="flex items-start justify-between gap-3">
              <button
                onClick={() => setExpanded(expanded === c.id ? null : c.id)}
                className="flex items-center gap-2 font-semibold text-gray-800 dark:text-gray-100 text-left min-w-0"
              >
                <span className={`w-5 h-5 rounded-full flex items-center justify-center flex-shrink-0 ${expanded === c.id ? 'bg-[#1a3a2a] text-white' : 'bg-gray-100 dark:bg-white/10 text-gray-500 dark:text-gray-400'}`}>
                  {expanded === c.id
                    ? <ChevronUp className="w-3 h-3" />
                    : <ChevronDown className="w-3 h-3" />}
                </span>
                <span className="truncate">{c.CONSUMER_NAME}</span>
                <HoldBadge c={c} />
              </button>
            </div>

            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
              {c.CONSUMER_NO && <span className="font-mono">#{c.CONSUMER_NO}</span>}
              {c.SUBSIDY_APP_DATE && <span>Portal {fmtDate(c.SUBSIDY_APP_DATE)}</span>}
              {c.CONSUMER_PHONE && <span>{c.CONSUMER_PHONE}</span>}
            </div>

            {showDocs && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {docBadge(c)}
                {signBadge(c)}
              </div>
            )}

            <div className="mt-3 flex flex-wrap items-center gap-0.5 border-t border-gray-100 dark:border-white/10 pt-2">
              {actions(c)}
            </div>

            {expanded === c.id && (
              <div className="mt-3 bg-[#f0f7f3]/70 dark:bg-white/5 rounded-xl p-3">{detailGrid(c)}</div>
            )}
          </div>
        ))}
      </div>

      {uploadsFor && (
        <UploadsModal
          customer={uploadsFor}
          onClose={() => setUploadsFor(null)}
          onChanged={(uploads) => onRowPatch(uploadsFor.id, { uploads })}
        />
      )}

      {bankLetterFor && (
        <BankLetterModal
          customer={bankLetterFor}
          kind={isBajajLoan(bankLetterFor) ? 'bajaj' : 'guarantee'}
          onClose={() => setBankLetterFor(null)}
          onEditCustomer={canEdit ? (c) => { setBankLetterFor(null); onEdit(c) } : undefined}
        />
      )}

      {linkFor && (
        <SigningLinkModal
          customer={linkFor}
          onSent={(patch) => onRowPatch(linkFor.id, patch)}
          onClose={() => setLinkFor(null)}
        />
      )}

      {missingFor && (
        <MissingFieldsModal
          customerName={missingFor.customer.CONSUMER_NAME}
          report={missingFor.report}
          onClose={() => setMissingFor(null)}
          onSaveAndGenerate={async (data) => {
            const c = missingFor.customer
            try {
              const res = await updateCustomer(c.id, data)
              setMissingFor(null)
              // Show the saved values in the row without refetching the list.
              if (res.data?.data) onRowReplace(res.data.data)
              // Retry generation. If other fields are still missing this
              // reopens the popup listing only what's left.
              await handleGenerateDocs(res.data?.data || c)
            } catch (err) {
              const detail = err.response?.data?.detail
              toast.error((typeof detail === 'string' && detail) || 'Failed to save')
            }
          }}
        />
      )}
    </>
  )
}
