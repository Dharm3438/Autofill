import { useState, useEffect, useRef } from 'react'
import CommercialBadge from './CommercialBadge'
import PortalBadge from './PortalBadge'
import { stageOf } from '../utils/portalStage'
import PortalDays from './PortalDays'
import SerialMatch from './SerialMatch'
import { Pencil, Settings2, Trash2, FileText, Send, Download, FileSignature, ClipboardList, Loader2, UploadCloud, Landmark, Gauge, X } from 'lucide-react'
import { deleteCustomer, getCustomerDetailsSheet } from '../api/customers'
import {
  getDocStatus, downloadZip, getBundleLinks,
} from '../api/documents'
import { saveBlob, zipFromLinks } from '../utils/directDownload'
import UploadsModal from './UploadsModal'
import BankLetterModal from './BankLetterModal'
import DocumentsModal from './DocumentsModal'
import SigningLinkModal from './SigningLinkModal'
import AgreementModal from './AgreementModal'
import ReleaseOrderModal from './ReleaseOrderModal'
import toast from 'react-hot-toast'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'
import { fmtINR, fmtKw, fmtDate, fmtLocalDay } from '../utils/format'
import { agreementOptional, formatAadhaar } from '../utils/customerFields'

// The stamped NP first page is the only upload required before the signing
// link can be sent (not for Commercial); the installation photo and DCR are
// optional.
const isStamped = (c) => Boolean((c.uploads || {}).np_stamp)
function canSendLink(c) {
  return isStamped(c) || agreementOptional(c)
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
  finalizing: 'bg-amber-50 text-amber-700 border border-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/20',
  signed: 'bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/20',
  incomplete: 'bg-red-50 text-red-600 border border-red-200 dark:bg-red-500/10 dark:text-red-300 dark:border-red-500/20',
}

const STATUS_LABELS = {
  none:       'Not generated',
  generating: 'Generating…',
  complete:   'Complete',
  failed:     'Failed',
}

// Signing has its own "none": no link sent yet (not "not generated").
// "Signed" only once the server has made the documents with the customer's
// signature and both Aadhaar photos on them; until then "Finalizing…", and
// "Signing incomplete" (reason on hover) when that didn't work.
const SIGN_LABELS = {
  none:       'Not sent',
  sent:       'Link sent',
  finalizing: 'Finalizing…',
  signed:     'Signed by customer',
  incomplete: 'Signing incomplete',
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

// Where the agreement stands (the Agreement window): blank details, then the
// stamped page 1 and the customer's signature, in either order. null = nothing
// to show: past "Upload agreement" on the portal, everything signed, or not on
// the portal and not begun, or Commercial without a stamped page (optional).
function agreementStatus(c) {
  const stamped = isStamped(c), signed = Boolean(c.agreement_signature)
  if (c.signing_status === 'signed') return null
  if (agreementOptional(c) && !stamped) return null
  if (c.portal_stage === 'not_on_portal' ? !(stamped || signed) : c.portal_stage !== 'agreement') return null
  if (c.agreement_missing > 0) return { label: 'Details missing', hint: `${c.agreement_missing} agreement details are blank` }
  if (c.agreement_reprint) return { label: 'Print page 1 again', hint: 'Agreement: a detail on page 1 changed after it was printed' }
  if (stamped && signed) return { label: 'Agreement ready', hint: 'Stamped page and signature added: download it', ready: true }
  if (stamped) return { label: 'Signature pending', hint: 'Agreement: the stamped page is in' }
  if (signed) return { label: 'Stamp page pending', hint: 'Agreement: the signature is in' }
  return { label: 'Stamp + sign pending', hint: 'Agreement: print page 1 on stamp paper, and add the signature' }
}

// Bank document for a customer's loan (BANK_LOAN text): Bajaj Finance gets the
// work completion letter, every other bank the guarantee certificate.
const isBajajLoan = (c) => /bajaj/i.test(c.BANK_LOAN || '')

export default function CustomerTable({ customers, onEdit, onManage, manageViewOnly = false, onRefresh, onRowReplace, onRowPatch }) {
  // Customer shown in the details panel (id, so it follows row updates).
  const [openId, setOpenId] = useState(null)
  const [loadingId, setLoadingId] = useState(null)
  const [uploadsFor, setUploadsFor] = useState(null)
  const [bankLetterFor, setBankLetterFor] = useState(null)
  // Customer whose signing link is being sent on WhatsApp.
  const [linkFor, setLinkFor] = useState(null)
  // Customer whose NP Agreement is being made on its own.
  const [agreementFor, setAgreementFor] = useState(null)
  // Customer whose release order is being sent on WhatsApp.
  const [releaseFor, setReleaseFor] = useState(null)
  // Customer whose Documents window is open. A window opened from it (agreement,
  // uploads) covers it: `back` brings it back, reloaded, when that one closes.
  const [documentsFor, setDocumentsFor] = useState(null)
  const [back, setBack] = useState(null)
  const pollingRef = useRef({})

  // What this user may do. Buttons they can't use aren't rendered at all; the
  // backend rejects the calls regardless.
  const { can } = useAuth()
  const showDocs  = can(PERM.DOCUMENTS_MANAGE)
  const canUpload = can(PERM.UPLOADS_MANAGE)
  const canSign   = can(PERM.SIGNING_SEND)
  const canEdit   = can(PERM.CUSTOMERS_UPDATE)
  const canRelease = can(PERM.RELEASE_ORDER_SEND)
  const canDelete = can(PERM.CUSTOMERS_DELETE)
  const hasDocActions = showDocs || canUpload || canSign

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
          const { doc_status: status, signing_status, signing_problem, docs_held, docs_changed, signed_by } = res.data.data
          if (status !== 'generating') {
            stop()
            onRowPatchRef.current(c.id, { doc_status: status, signing_status, signing_problem, docs_held, docs_changed, signed_by })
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

  // Esc closes the details panel (a popup opened from it handles its own Esc).
  useEffect(() => {
    if (!openId) return undefined
    const onKey = (e) => {
      if (e.key === 'Escape' && !uploadsFor && !bankLetterFor && !linkFor && !agreementFor && !releaseFor && !documentsFor) setOpenId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [openId, uploadsFor, bankLetterFor, linkFor, agreementFor, releaseFor, documentsFor])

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

  // The Documents window's own windows, and back to it with fresh values.
  function openFromDocuments(open) {
    setBack(documentsFor)
    setDocumentsFor(null)
    open(rowOf(documentsFor))
  }
  function closeToDocuments(close) {
    close(null)
    if (back) setDocumentsFor(back)
    setBack(null)
  }
  const rowOf = (c) => customers.find((x) => x.id === c.id) || c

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
  // zip is only the fallback (it costs Render bandwidth). Signed documents only:
  // the server refuses the rest (409) and says why.
  async function handleDownload(customer) {
    setLoadingId(`dl-${customer.id}`)
    const filename = `${customer.CONSUMER_NAME}_documents.zip`
    try {
      try {
        const res = await getBundleLinks(customer.id)
        const { files, datasheet, quotation } = res.data.data
        const zip = await zipFromLinks(files, datasheet, quotation, customer.CONSUMER_NAME)
        saveBlob(zip.blob, filename)
        // The quotation (drawn here from the customer's details, no date).
        if (quotation?.missing) toast(quotation.missing, { icon: '⚠️', duration: 8000 })
        else if (quotation && !zip.quotation) {
          toast('The quotation could not be added this time. Download again.', { icon: '⚠️' })
        }
        // Inverter + panel datasheet: both sheets or nothing (services/datasheets.py).
        if (datasheet?.missing) toast(datasheet.missing, { icon: '⚠️', duration: 8000 })
        else if (datasheet && !zip.datasheet) {
          toast('The datasheet could not be added this time. Download again.', { icon: '⚠️' })
        }
      } catch (err) {
        if (err.response?.status === 409) throw err
        console.warn('Direct download failed; using the server zip instead.', err)
        const res = await downloadZip(customer.id)
        saveBlob(res.data, filename)
      }
    } catch (err) {
      const detail = err.response?.status === 409 && err.response.data?.detail
      toast.error(typeof detail === 'string' ? detail : 'Failed to download documents')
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
    // Some documents still wait for their own details (docs_held).
    const partly = c.doc_status === 'complete' && c.docs_held?.length > 0
    const stale = c.docs_changed?.length > 0
    return (
      <span
        title={stale ? `Changed since: ${c.docs_changed.join(', ')}` : partly ? `Not made yet: ${c.docs_held.map((h) => `${h.document} (needs ${h.fields.join(', ')})`).join('; ')}` : undefined}
        className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-xs font-medium whitespace-nowrap ${partly || stale ? DOC_STATUS_STYLES.generating : DOC_STATUS_STYLES[c.doc_status] || DOC_STATUS_STYLES.none}`}
      >
        {c.doc_status === 'generating' && <Loader2 className="w-3 h-3 animate-spin" />}
        {stale ? 'Build again' : partly ? 'Partly made' : STATUS_LABELS[c.doc_status] || 'Not generated'}
      </span>
    )
  }

  function signBadge(c) {
    return (
      <span
        title={c.signing_status === 'incomplete' && c.signing_problem ? c.signing_problem
          : c.signing_link_sent_at ? `Link sent ${fmtLocalDay(c.signing_link_sent_at)}${c.signing_link_sent_via === 'copy' ? ' (copied)' : ' on WhatsApp'}` : undefined}
        className={`inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium whitespace-nowrap ${SIGN_STATUS_STYLES[c.signing_status] || SIGN_STATUS_STYLES.none}`}
      >
        {c.signing_status === 'signed' && c.signed_by === 'office' ? 'Signed by office' : SIGN_LABELS[c.signing_status] || 'Not sent'}
      </span>
    )
  }

  function agreementBadge(c) {
    const st = agreementStatus(c)
    if (!st) return null
    return (
      <span title={st.hint} className={`inline-flex items-center px-2 py-0.5 rounded-md text-xs font-medium whitespace-nowrap ${st.ready
        ? 'bg-indigo-50 text-indigo-700 border border-indigo-200 dark:bg-indigo-500/10 dark:text-indigo-300 dark:border-indigo-500/20'
        : DOC_STATUS_STYLES.generating}`}>
        {st.label}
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
          className="p-1.5 rounded-lg hover:bg-amber-50 dark:hover:bg-amber-500/10 text-amber-600 dark:text-amber-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          {loadingId === `details-${c.id}` ? <Loader2 className="w-4 h-4 animate-spin" /> : <ClipboardList className="w-4 h-4" />}
        </button>

        {showDocs && (<>
        {/* The agreement on its own: needs only its own details. */}
        <button
          title="Agreement: print page 1, add the stamped page and signature, download"
          onClick={() => setAgreementFor(c)}
          className="inline-flex items-center gap-1 p-1.5 2xl:h-7 2xl:px-2 2xl:mx-0.5 rounded-lg 2xl:border border-indigo-200 dark:border-indigo-500/30 hover:bg-indigo-50 dark:hover:bg-indigo-500/10 text-indigo-600 dark:text-indigo-300 transition-colors"
        >
          <FileSignature className="w-4 h-4" />
          <span className="text-[12px] font-semibold lg:hidden 2xl:inline">Agreement</span>
        </button>

        <button
          title="Documents: signature, Aadhaar, build and download"
          onClick={() => setDocumentsFor(c)}
          className="inline-flex items-center gap-1 p-1.5 2xl:h-7 2xl:px-2 2xl:mx-0.5 rounded-lg 2xl:border border-[#1a3a2a]/20 dark:border-emerald-500/30 hover:bg-[#1a3a2a]/10 dark:hover:bg-emerald-500/10 text-[#1a3a2a] dark:text-emerald-400 transition-colors"
        >
          <FileText className="w-4 h-4" />
          <span className="text-[12px] font-semibold lg:hidden 2xl:inline">Documents</span>
        </button>
        </>)}

        {canUpload && (
        <button
          title="Upload Documents (Installation Photo, Stamped NP Page, DCR)"
          onClick={() => setUploadsFor(c)}
          className={`relative p-1.5 rounded-lg hover:bg-violet-50 dark:hover:bg-violet-500/10 transition-colors ${canSendLink(c) ? 'text-violet-600 dark:text-violet-400' : 'text-violet-400 dark:text-violet-400/60'}`}
        >
          <UploadCloud className="w-4 h-4" />
          {!canSendLink(c) && (
            <span className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-amber-500" />
          )}
        </button>
        )}

        {canUpload && c.BANK_LOAN && (
        <button
          title={isBajajLoan(c)
            ? 'Bank Letter (Bajaj Finance) — work completion with panel serial numbers'
            : `Guarantee Certificate (${c.BANK_LOAN}) — with panel serial numbers`}
          onClick={() => setBankLetterFor(c)}
          className="p-1.5 rounded-lg hover:bg-sky-50 dark:hover:bg-sky-500/10 text-sky-700 dark:text-sky-400 transition-colors"
        >
          <Landmark className="w-4 h-4" />
        </button>
        )}
        {/* No bank loan: keep the icon's place, so the buttons line up down the table. */}
        {canUpload && !c.BANK_LOAN && <span aria-hidden="true" className="hidden lg:block w-7 flex-shrink-0" />}

        {canSign && (
        <button
          title={canSendLink(c) ? 'Send Signing Link on WhatsApp' : 'Upload the Stamped NP first page before sending'}
          onClick={() => handleSendLink(c)}
          disabled={c.doc_status === 'generating' || !canSendLink(c)}
          className="p-1.5 rounded-lg hover:bg-blue-50 dark:hover:bg-blue-500/10 text-blue-600 dark:text-blue-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          <Send className="w-4 h-4" />
        </button>
        )}

        {showDocs && (
        <button
          title={c.signing_status === 'signed' ? 'Download All Documents (signed)' : 'Not signed yet: documents can be downloaded once signed'}
          onClick={() => handleDownload(c)}
          disabled={loadingId === `dl-${c.id}` || c.doc_status !== 'complete' || c.signing_status !== 'signed'}
          className="p-1.5 rounded-lg hover:bg-emerald-50 dark:hover:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
        >
          {loadingId === `dl-${c.id}` ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
        </button>
        )}

        {canRelease && (
        <button
          title={c.release_order?.sent_at
            ? `Release order: sent ${fmtLocalDay(c.release_order.sent_at)}${c.release_order.sent_to ? ` to ${c.release_order.sent_to}` : ''}`
            : 'Send release order on WhatsApp'}
          onClick={() => setReleaseFor(c)}
          className="relative p-1.5 rounded-lg hover:bg-green-50 dark:hover:bg-green-500/10 text-green-700 dark:text-green-400 transition-colors"
        >
          <Gauge className="w-4 h-4" />
          {c.release_order?.sent_at && <span className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-green-500" />}
        </button>
        )}

        {hasDocActions && (canEdit || canDelete) && (
          <div className="w-px h-4 bg-gray-200 dark:bg-white/10 mx-1.5" />
        )}

        {onManage && (
        <button
          title={manageViewOnly ? 'View progress and payments' : 'Manage: steps, payments, assign workers'}
          onClick={() => onManage(c)}
          className="inline-flex items-center gap-1 h-7 px-2.5 mr-0.5 rounded-lg bg-[#1a3a2a] text-white text-[12px] font-semibold hover:bg-[#2d5a3d] transition-colors"
        >
          <Settings2 className="w-3.5 h-3.5" />
          {manageViewOnly ? 'View' : 'Manage'}
        </button>
        )}

        {canEdit && (
        <button
          title="Edit"
          onClick={() => onEdit(c)}
          className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10 text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 transition-colors"
        >
          <Pencil className="w-4 h-4" />
        </button>
        )}

        {canDelete && (
        <button
          title="Delete"
          onClick={() => handleDelete(c)}
          className="p-1.5 rounded-lg hover:bg-red-50 dark:hover:bg-red-500/10 text-gray-400 dark:text-gray-500 hover:text-red-500 dark:hover:text-red-400 transition-colors"
        >
          <Trash2 className="w-4 h-4" />
        </button>
        )}
      </div>
    )
  }

  // Everything else we know about a customer, for the details panel.
  function detailFields(c) {
    return [
      ['Phone', c.CONSUMER_PHONE],
      ['Email', c.CONSUMER_EMAIL],
      ['Address', c.CONSUMER_ADDRESS],
      ['Pin Code', c.PIN_CODE],
      ['Aadhar', formatAadhaar(c.CONSUMER_AADHAR)],
      ['Consumer No', c.CONSUMER_NO],
      ['Zone', c.ZONE],
      ['Application No', c.CONSUMER_APP_NO],
      ['Application Date', fmtDate(c.CONSUMER_APP_DATE)],
      ['Subsidy Portal App No', c.SUBSIDY_APP_NO],
      ['Subsidy Portal App Date', fmtDate(c.SUBSIDY_APP_DATE)],
      ['Dealer', c.DEALER_NAME],
      ['Bank Loan', c.BANK_LOAN],
      ['Name Change', c.NAME_CHANGE ? 'Yes' : null],
      ['Solar Capacity', fmtKw(c.SOLAR_CAPACITY)],
      ['Residential / Commercial', c.INSTALLATION_TYPE],
      ['Phase', c.PHASE],
      ['Inverter Make', c.INVERTER_MAKE],
      ['Inverter Serial No', c.INVERTER_SR_NO],
      ['Panel Company', c.PANEL_COMPANY],
      ['No of Panels', c.NO_OF_PANEL],
      ['Installation City', c.INSTALLATION_CITY],
      ['Installation District', c.INSTALLATION_DISTRICT],
      ['DISCOM Registered Office', c.DISCOM_REGISTERED_OFFICE],
      ['Installation Date', fmtDate(c.INSTALLATION_DATE)],
      ['Portal stage', c.portal_stage ? stageOf(c).label : null],
      ['System Cost', fmtINR(c.SYSTEM_COST)],
      // Only returned by the API to document users.
      ['Agreement System Cost', fmtINR(c.AGREEMENT_SYSTEM_COST)],
      ['Release order sent', c.release_order?.sent_at ? fmtLocalDay(c.release_order.sent_at) : null],
      ['Notes', c.NOTES],
    ].filter(([, val]) => val)
  }

  const place = (c) => [c.INSTALLATION_CITY, c.CONSUMER_PHONE].filter(Boolean).join(' · ')
  const panels = (c) => (c.NO_OF_PANEL && c.PANEL_WATT ? `${c.NO_OF_PANEL} × ${c.PANEL_WATT} W` : '')

  // Room for the action buttons this user gets (each ~30px), so the column
  // never squeezes them onto two lines.
  const actionCount = 1 + (showDocs ? 3 : 0) + (canUpload ? 2 : 0) + (canSign ? 1 : 0) + (canRelease ? 1 : 0) + (canEdit ? 1 : 0) + (canDelete ? 1 : 0)
  // + the admin's Manage button (~80px). The labels of Documents and Agreement
  // (another 170px) show from 2xl (1536px), so the column header adds that itself. Dealer shows
  // from 1360px: on smaller screens the name needs the room.
  const actionsWidth = actionCount * 30 + (hasDocActions && (canEdit || canDelete) ? 12 : 0) + 24 + (onManage ? 80 : 0)

  const open = customers.find((c) => c.id === openId)
  const th = 'px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400'

  return (
    <>
      {/* Computers: one table that always fits the width (no sideways
          scrolling). Less important columns drop out on narrower screens. */}
      <table className="hidden lg:table w-full table-fixed text-sm">
        <thead>
          <tr className="bg-gray-50/80 dark:bg-white/[.03] border-b border-gray-200 dark:border-white/10">
            <th className={`${th} pl-5`}>Customer</th>
            <th className={`${th} w-[125px]`}>Consumer no</th>
            <th className={`${th} w-[100px]`}>Portal date</th>
            <th className={`${th} w-[120px] hidden xl:table-cell`}>System</th>
            <th className={`${th} w-[160px] hidden min-[1360px]:table-cell`}>Dealer</th>
            {showDocs && <th className={`${th} w-[140px] xl:w-[165px] 2xl:w-[140px]`}>Documents</th>}
            <th className={`${th} text-right pr-5 w-[var(--actions)] ${showDocs ? '2xl:w-[calc(var(--actions)+170px)]' : ''}`} style={{ '--actions': `${actionsWidth}px` }}>Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100 dark:divide-white/[.06]">
          {customers.map((c) => (
            <tr
              key={c.id}
              onClick={(e) => { if (!e.target.closest('button, a, input')) setOpenId(c.id) }}
              className={`cursor-pointer transition-colors ${openId === c.id ? 'bg-emerald-50/70 dark:bg-emerald-500/[.07]' : 'hover:bg-gray-50 dark:hover:bg-white/[.03]'}`}
            >
              <td className="pl-5 pr-3 py-[7px]">
                <button onClick={() => setOpenId(c.id)} className="block max-w-full text-left group" title="Show details">
                  <span className="flex items-center gap-2 min-w-0">
                    <span title={c.CONSUMER_NAME} className="font-semibold text-gray-900 dark:text-gray-100 break-words group-hover:text-[#1a3a2a] dark:group-hover:text-emerald-300">{c.CONSUMER_NAME}</span>
                    <CommercialBadge type={c.INSTALLATION_TYPE} shape="pill" />
                    <HoldBadge c={c} />
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                    <PortalBadge customer={c} />
                    <span className="truncate">{place(c) || '—'}</span>
                  </span>
                  <SerialMatch customer={c} />
                </button>
              </td>
              <td className="px-3 py-[7px]">
                <span className="block text-[13px] text-gray-800 dark:text-gray-200 tabular-nums truncate">{c.CONSUMER_NO || '—'}</span>
              </td>
              <td className="px-3 py-[7px]">
                <span className="block text-[13px] text-gray-800 dark:text-gray-200 tabular-nums">{c.SUBSIDY_APP_DATE ? fmtDate(c.SUBSIDY_APP_DATE) : '—'}</span>
                <PortalDays date={c.SUBSIDY_APP_DATE} />
              </td>
              <td className="px-3 py-[7px] hidden xl:table-cell">
                <span className="block text-[13px] font-medium text-gray-800 dark:text-gray-200">{fmtKw(c.SOLAR_CAPACITY) || '—'}</span>
                <span className="block text-xs text-gray-500 dark:text-gray-400 truncate">{panels(c)}</span>
                {c.INVERTER_SR_NO && (
                  <span className="block text-xs text-gray-500 dark:text-gray-400 tabular-nums truncate"
                    title={`Inverter serial no: ${c.INVERTER_SR_NO}`}>Inv SR: {c.INVERTER_SR_NO}</span>
                )}
              </td>
              <td className="px-3 py-[7px] hidden min-[1360px]:table-cell">
                <span className="block text-[13px] text-gray-700 dark:text-gray-300 truncate" title={c.DEALER_NAME || ''}>{c.DEALER_NAME || '—'}</span>
              </td>
              {showDocs && (
                <td className="px-3 py-[7px]">
                  <div className="flex flex-wrap gap-1">{docBadge(c)}{signBadge(c)}{agreementBadge(c)}</div>
                </td>
              )}
              <td className="pl-3 pr-4 py-1">
                <div className="flex justify-end">{actions(c)}</div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {/* Phones and tablets: one card per customer */}
      <div className="lg:hidden divide-y divide-gray-100 dark:divide-white/10">
        {customers.map((c) => (
          <div key={c.id} className="p-4">
            <button onClick={() => setOpenId(c.id)} className="w-full text-left">
              <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                <span className="font-semibold text-gray-900 dark:text-gray-100 break-words">{c.CONSUMER_NAME}</span>
                <CommercialBadge type={c.INSTALLATION_TYPE} shape="pill" />
                    <HoldBadge c={c} />
              </span>
              <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                <PortalBadge customer={c} />
                {place(c) && <span>{place(c)}</span>}
                {c.CONSUMER_NO && <span>#{c.CONSUMER_NO}</span>}
                {c.SUBSIDY_APP_DATE && <span>Portal {fmtDate(c.SUBSIDY_APP_DATE)}</span>}
                {c.SOLAR_CAPACITY && <span>{fmtKw(c.SOLAR_CAPACITY)}</span>}
                {c.INVERTER_SR_NO && <span className="break-all">Inv SR: {c.INVERTER_SR_NO}</span>}
                <PortalDays date={c.SUBSIDY_APP_DATE} />
              </span>
              <SerialMatch customer={c} />
            </button>
            {showDocs && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {docBadge(c)}
                {signBadge(c)}
                {agreementBadge(c)}
              </div>
            )}
            <div className="mt-2 -ml-1.5 flex flex-wrap items-center gap-0.5">
              {actions(c)}
            </div>
          </div>
        ))}
      </div>

      {/* Details panel: slides in from the right over the list */}
      {open && (
        <>
          <div className="fixed inset-0 z-[44] bg-black/20 dark:bg-black/40" onClick={() => setOpenId(null)} aria-hidden="true" />
          <aside
            role="dialog"
            aria-label={`${open.CONSUMER_NAME} details`}
            className="fixed inset-y-0 right-0 z-[45] w-full sm:w-[440px] bg-white dark:bg-[#121b16] border-l border-gray-200 dark:border-white/10 shadow-2xl flex flex-col"
          >
            <div className="flex items-start gap-3 px-5 pt-5 pb-4 border-b border-gray-100 dark:border-white/10">
              <span className="w-10 h-10 rounded-full bg-[#1a3a2a]/10 dark:bg-emerald-500/15 text-[#1a3a2a] dark:text-emerald-300 flex items-center justify-center font-bold flex-shrink-0">
                {(open.CONSUMER_NAME || '?')[0].toUpperCase()}
              </span>
              <div className="flex-1 min-w-0">
                <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                  <span className="text-base font-bold text-gray-900 dark:text-gray-100 break-words">{open.CONSUMER_NAME}</span>
                  <CommercialBadge type={open.INSTALLATION_TYPE} shape="pill" />
                  <HoldBadge c={open} />
                </p>
                <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[13px] text-gray-500 dark:text-gray-400">
                  <PortalBadge customer={open} />
                  <span>{[open.INSTALLATION_CITY, open.INSTALLATION_DISTRICT].filter(Boolean).join(', ') || 'No city set'}</span>
                </p>
              </div>
              <button
                onClick={() => setOpenId(null)}
                aria-label="Close details"
                className="p-2 -mr-2 -mt-1 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-white/10"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="px-4 py-2.5 border-b border-gray-100 dark:border-white/10 flex flex-wrap items-center gap-2">
              {actions(open)}
            </div>
            {showDocs && (
              <div className="px-5 py-3 border-b border-gray-100 dark:border-white/10 flex flex-wrap items-center gap-2">
                <span className="text-xs text-gray-500 dark:text-gray-400 mr-1">Documents</span>
                {docBadge(open)}
                {signBadge(open)}
                {agreementBadge(open)}
                {open.signing_status === 'incomplete' && open.signing_problem && (
                  <p className="w-full text-xs text-red-600 dark:text-red-300">{open.signing_problem}</p>
                )}
                {open.doc_status === 'complete' && open.docs_held?.length > 0 && (
                  <p className="w-full text-xs text-amber-700 dark:text-amber-300">
                    Not made yet (signing link waits for them):{' '}
                    {open.docs_held.map((h) => `${h.document} (needs ${h.fields.join(', ')})`).join('; ')}
                  </p>
                )}
              </div>
            )}
            <dl className="flex-1 overflow-y-auto px-5 py-4 grid grid-cols-2 gap-x-5 gap-y-3.5 content-start">
              {detailFields(open).map(([label, val]) => (
                <div key={label} className={label === 'Address' || label === 'Notes' || label === 'Email' ? 'col-span-2' : ''}>
                  <dt className="text-xs text-gray-500 dark:text-gray-400">{label}</dt>
                  <dd className="mt-0.5 text-[13px] font-medium text-gray-900 dark:text-gray-100 break-words whitespace-pre-wrap tabular-nums">{val}</dd>
                </div>
              ))}
            </dl>
          </aside>
        </>
      )}

      {uploadsFor && (
        <UploadsModal
          customer={uploadsFor}
          onClose={() => closeToDocuments(setUploadsFor)}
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

      {releaseFor && (
        <ReleaseOrderModal
          customer={releaseFor}
          onPatch={(patch) => onRowPatch(releaseFor.id, patch)}
          onClose={() => setReleaseFor(null)}
        />
      )}

      {agreementFor && (
        <AgreementModal
          customer={agreementFor}
          canEdit={canEdit}
          onSaved={onRowReplace}
          onPatch={(patch) => onRowPatch(agreementFor.id, patch)}
          onClose={() => closeToDocuments(setAgreementFor)}
        />
      )}

      {documentsFor && (
        <DocumentsModal
          key={documentsFor.id}
          customer={rowOf(documentsFor)}
          canEdit={canEdit} canSign={canSign} canUpload={canUpload}
          onSaved={onRowReplace}
          onPatch={(patch) => onRowPatch(documentsFor.id, patch)}
          onDownload={() => handleDownload(rowOf(documentsFor))}
          onAgreement={() => openFromDocuments(setAgreementFor)}
          onUploads={() => openFromDocuments(setUploadsFor)}
          onSendLink={() => { handleSendLink(rowOf(documentsFor)); setDocumentsFor(null) }}
          onClose={() => setDocumentsFor(null)}
        />
      )}
    </>
  )
}
