import { useCallback, useEffect, useRef, useState } from 'react'
import { X, FileText, Loader2, ImagePlus, Download, Send, FileSignature, AlertTriangle, IdCard, Check, UploadCloud } from 'lucide-react'
import toast from 'react-hot-toast'
import { saveAgreementSignature } from '../api/agreement'
import { getOfficeDocs, saveAadhaar, buildOfficeDocs } from '../api/officeDocs'
import { getQuotationValues } from '../api/documents'
import { saveQuotation } from '../utils/directDownload'
import { FIELDS_BY_KEY } from '../utils/customerFields'
import { loadPicture } from '../utils/signatureImage'
import { fmtLocalDay } from '../utils/format'
import { DropBox, MissingDetailsForm, Section, errorText, outlineBtn, solidBtn } from './DocumentWindow'
import SignaturePicker, { AADHAAR } from './SignaturePicker'

const SIDES = [['front', 'Aadhaar front'], ['back', 'Aadhaar back']]
const POLL_MS = 3000
const typable = (key) => { const f = FIELDS_BY_KEY[key]; return f && !f.derived ? f : null }
const listed = (items) => items.join(', ').replace(/, ([^,]*)$/, ' and $1')

/**
 * All of a customer's documents, signed in the office: the missing details, the
 * signature (the agreement's, when there is one), both Aadhaar photos and the
 * agreement, then Build and download. The signing link does the same job from
 * the customer's phone, and what they give there is used instead of this
 * (backend: services/office_docs.py). Nothing unsigned can be
 * downloaded; only a bank loan customer's quotation, which carries no signature.
 */
export default function DocumentsModal({ customer, canEdit, canSign, canUpload, onClose, onSaved, onPatch, onDownload, onAgreement, onUploads, onSendLink }) {
  const [state, setState] = useState(null)
  const [failed, setFailed] = useState(false)
  const [picking, setPicking] = useState(null)   // { what: signature | front | back, picture }
  const [saving, setSaving] = useState(false)
  const [agreed, setAgreed] = useState(false)
  const [busy, setBusy] = useState('')           // what the footer is doing
  const fileRef = useRef(null)
  const target = useRef('signature')             // what the chosen file is for
  const live = useRef(true)
  const patchRef = useRef(onPatch)
  useEffect(() => { patchRef.current = onPatch }, [onPatch])

  // Every answer also brings the row up to date.
  const take = useCallback((data) => {
    setState(data)
    patchRef.current(data.row)
    return data
  }, [])
  const load = useCallback(async () => {
    setFailed(false)
    try {
      const { data } = (await getOfficeDocs(customer.id)).data
      return live.current ? take(data) : data
    } catch {
      setFailed(true)
      return null
    }
  }, [customer.id, take])
  useEffect(() => { live.current = true; load(); return () => { live.current = false } }, [load])

  const pick = useCallback(async (what, file) => {
    if (!file) return
    try {
      setPicking({ what, picture: await loadPicture(file) })
    } catch {
      toast.error("Couldn't read that picture. Use a JPG or PNG photo.")
    }
  }, [])
  const choose = (what) => { target.current = what; fileRef.current.click() }

  const signature = state?.signature

  // Ctrl+V fills the first empty photo: signature, Aadhaar front, back.
  useEffect(() => {
    const onPaste = (e) => {
      const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'))
      const what = state && (!state.signature ? 'signature' : SIDES.map(([s]) => s).find((s) => !state.aadhaar[s]))
      if (file && what && !picking && !busy) { e.preventDefault(); pick(what, file) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [state, picking, busy, pick])

  async function savePicture(image) {
    const { what } = picking
    setSaving(true)
    try {
      if (what === 'signature') {
        const { data } = (await saveAgreementSignature(customer.id, image)).data
        onPatch({ agreement_signature: { at: data.signature.at } })
        setAgreed(false)
        await load()
      } else {
        take((await saveAadhaar(customer.id, what, image)).data.data)
      }
      setPicking(null)
      toast.success(what === 'signature' ? 'Signature saved' : 'Aadhaar photo saved')
    } catch (err) {
      toast.error(errorText(err, 'Failed to save the photo'))
    } finally {
      setSaving(false)
    }
  }

  // Wait for the documents being made. Null when the window was closed meanwhile
  // (the row keeps following them).
  async function finished() {
    for (;;) {
      await new Promise((r) => { setTimeout(r, POLL_MS) })
      if (!live.current) return null
      try {
        const { data } = (await getOfficeDocs(customer.id)).data
        if (!live.current) return null
        take(data)
        if (data.row.doc_status !== 'generating') return data
      } catch { /* the server may be waking up: ask again */ }
    }
  }

  async function makeAndDownload(what, start, ok) {
    setBusy(what)
    try {
      if (start) {
        await start()
        onPatch({ doc_status: 'generating' })
        const done = await finished()
        if (!done) return
        if (!ok(done.row)) {
          toast.error(done.row.signing_problem || "The documents couldn't be made. Please try again.")
          return
        }
      }
      await onDownload()
    } catch (err) {
      const detail = err.response?.data?.detail
      toast.error(detail?.missing_fields
        ? `Fill in ${listed(detail.missing_fields.map((f) => f.label))} first.`
        : errorText(err, 'Failed to make the documents'))
      await load()
    } finally {
      if (live.current) setBusy('')
    }
  }

  const row = state?.row
  const making = row?.doc_status === 'generating'
  const signed = row?.signing_status === 'signed'
  const changed = row?.docs_changed || []
  const current = row?.doc_status === 'complete' && !changed.length
  const needs = state?.still_needs || []
  const missing = state?.missing_fields || []
  // The blank details are listed above already: only their number here.
  const others = needs.filter((n) => !missing.some((f) => f.label === n))
  const shortNeeds = [missing.length && `${missing.length} detail${missing.length > 1 ? 's' : ''}`,
    ...others.map((n) => (n.startsWith('Aadhaar') ? n : n[0].toLowerCase() + n.slice(1)))].filter(Boolean)
  const fields = missing.map((f) => typable(f.key)).filter(Boolean)
  const notes = missing.filter((f) => !typable(f.key) && !(f.key === 'TOTAL_PANEL_CAPACITY' && fields.some((x) => x.key === 'PANEL_WATT' || x.key === 'NO_OF_PANEL')))
  const usedIn = Object.fromEntries(missing.map((f) => [f.key, f.documents]))
  const upToDate = signed && current
  const askAgreed = state && !state.agreed && !needs.length

  const build = () => makeAndDownload('build',
    upToDate ? null : () => buildOfficeDocs(customer.id, agreed), (r) => r.doc_status === 'complete' && r.signing_status === 'signed')
  async function quotation() {
    setBusy('quotation')
    try {
      const { data } = (await getQuotationValues(customer.id)).data
      if (data.missing) toast(data.missing, { icon: '⚠️', duration: 8000 })
      else await saveQuotation(data, customer.CONSUMER_NAME)
    } catch (err) {
      toast.error(errorText(err, 'Failed to make the quotation'))
    } finally {
      if (live.current) setBusy('')
    }
  }

  function photoCard(what, title, image) {
    if (picking?.what === what) {
      return (
        <SignaturePicker
          picture={picking.picture} onPicture={(picture) => setPicking({ what, picture })} onUse={savePicture}
          onCancel={() => setPicking(null)} saving={saving} {...(what !== 'signature' && { kind: AADHAAR })}
        />
      )
    }
    if (!image) {
      return (
        <DropBox icon={what === 'signature' ? ImagePlus : IdCard} title={`Add ${title}`} hint="Choose the photo, drop it here, or paste it (Ctrl+V)"
          busy={false} onClick={() => choose(what)} onFile={(f) => pick(what, f)} />
      )
    }
    return (
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 dark:border-white/10 p-3">
        <img src={image.url} alt={title} className={`max-w-[220px] object-contain rounded bg-white border border-gray-200 ${what === 'signature' ? 'h-16 px-2' : 'h-24'}`} />
        <span className="min-w-0 text-xs text-gray-500 dark:text-gray-400">
          {what !== 'signature' && <span className="block text-sm font-medium text-gray-900 dark:text-gray-100">{title}</span>}
          {image.from_link ? 'From the signing link' : image.at ? `Added ${fmtLocalDay(image.at)}` : ''}
        </span>
        {!image.from_link && (
          <button type="button" onClick={() => choose(what)} disabled={Boolean(busy) || making} className={`${outlineBtn} ml-auto`}>Change</button>
        )}
      </div>
    )
  }

  const agreement = state?.agreement
  const agreementNeeds = !agreement ? [] : [
    agreement.missing.length > 0 && 'some details', !agreement.stamped && 'the stamped page 1', !signature && 'the signature',
  ].filter(Boolean)
  // Commercial: left out of the set until its stamped page 1 is uploaded.
  const agreementLeftOut = Boolean(agreement?.optional && !agreement.stamped)
  const locked = Boolean(busy) || making || Boolean(picking)

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4">
      <div role="dialog" aria-label="Documents" className="bg-white dark:bg-[#16201b] rounded-2xl shadow-xl w-full max-w-xl max-h-[94vh] flex flex-col">
        <div className="flex items-start gap-3 px-5 py-4 border-b border-gray-100 dark:border-white/10">
          <span className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 bg-[#1a3a2a]/10 text-[#1a3a2a] dark:bg-emerald-500/15 dark:text-emerald-300">
            <FileText className="w-5 h-5" />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">Documents</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 break-words">
              {customer.CONSUMER_NAME}{customer.DEALER_NAME ? ` · ${customer.DEALER_NAME}` : ''}
            </p>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-1.5 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-white/10">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div data-scroll-container className="p-5 space-y-6 overflow-y-auto">
          {!state && (failed
            ? <p className="text-sm text-gray-600 dark:text-gray-300">Couldn&apos;t load this. <button onClick={load} className="font-semibold underline">Try again</button></p>
            : <Loader2 className="w-6 h-6 mx-auto my-8 animate-spin text-[#1a3a2a] dark:text-emerald-300" />)}

          {state && (<>
            <input ref={fileRef} type="file" accept="image/*" className="hidden" data-testid="photo-file"
              onChange={(e) => { pick(target.current, e.target.files[0]); e.target.value = '' }} />
            {signed && !making && (
              <p className="flex items-start gap-2 rounded-lg border border-emerald-300 bg-emerald-50 dark:border-emerald-500/30 dark:bg-emerald-500/10 px-3 py-2 text-xs text-emerald-900 dark:text-emerald-200">
                <Check className="w-4 h-4 flex-shrink-0" />
                <span>{row.signed_by === 'office' ? 'Signed set built by the office.' : 'Signed by the customer on the signing link.'}</span>
              </p>
            )}
            {changed.length > 0 && !making && (
              <p className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-500/30 dark:bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                <span>{listed(changed)} changed after the documents were made. Build them again.</span>
              </p>
            )}

            <Section title="1. Details" done={!missing.length && 'All filled in'}>
              <MissingDetailsForm customer={customer} fields={fields} notes={notes} usedIn={usedIn} canEdit={canEdit} onSaved={onSaved} reload={load} />
              {!missing.length && <p className="text-xs text-gray-500 dark:text-gray-400">Every detail the documents print is in.</p>}
            </Section>

            <Section title="2. Customer's signature" done={signature && 'Added'}>
              {photoCard('signature', 'the signature photo', signature)}
            </Section>

            <Section title="3. Aadhaar card" done={state.aadhaar.front && state.aadhaar.back && 'Added'}>
              <div className="space-y-2.5">
                {SIDES.map(([side, title]) => <div key={side}>{photoCard(side, title, state.aadhaar[side])}</div>)}
              </div>
            </Section>

            <Section title="4. Agreement" done={!agreementNeeds.length && !agreement.changed.length && 'Ready'}>
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 dark:border-white/10 p-3">
                <span className="flex-1 min-w-0 text-xs text-gray-600 dark:text-gray-300">
                  {agreementLeftOut ? 'Optional for Commercial. The documents are built without it unless its stamped page 1 is uploaded.'
                    : agreementNeeds.length > 0 ? `Still needs ${listed(agreementNeeds)}.`
                    : agreement.changed.length > 0 ? `${listed(agreement.changed)} changed after page 1 was printed. Print it again on a new stamp paper.`
                      : 'The stamped page and the signature are in. Download the signed agreement from its window.'}
                </span>
                <button type="button" onClick={onAgreement} disabled={locked} className={outlineBtn}><FileSignature className="w-4 h-4" /> Open agreement</button>
              </div>
            </Section>

            <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs text-gray-500 dark:text-gray-400">
              <span className="flex-1 min-w-0">
                Optional: installation photo {state.uploads.installation ? 'added' : 'not added'}, DCR {state.uploads.dcr ? 'added' : 'not added'}.
              </span>
              {canUpload && <button type="button" onClick={onUploads} disabled={locked} className={outlineBtn}><UploadCloud className="w-4 h-4" /> Upload</button>}
            </div>
          </>)}
        </div>

        <div className="px-5 py-4 border-t border-gray-100 dark:border-white/10 space-y-3">
          {askAgreed && (
            <label className="flex items-start gap-2.5 text-sm text-gray-800 dark:text-gray-100 cursor-pointer">
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} className="mt-0.5 w-4 h-4 accent-[#1a3a2a]" />
              <span>The customer has agreed to use this signature on all documents.</span>
            </label>
          )}
          {needs.length > 0 && <p className="text-xs text-gray-500 dark:text-gray-400">The signed set still needs {listed(shortNeeds)}.</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {canSign && (
              <button type="button" onClick={onSendLink} disabled={!state || locked || (!agreement.stamped && !agreement.optional)} className={`${outlineBtn} sm:mr-auto`}
                title={agreement && !agreement.stamped && !agreement.optional ? 'Add the stamped page 1 of the agreement first' : undefined}>
                <Send className="w-4 h-4" /> Send signing link
              </button>
            )}
            {!signed && customer.BANK_LOAN && (
              <button type="button" onClick={quotation} disabled={!state || locked} className={outlineBtn}>
                {busy === 'quotation' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />} Quotation
              </button>
            )}
            <button type="button" onClick={build} disabled={!state || locked || (!upToDate && (needs.length > 0 || (askAgreed && !agreed)))} className={solidBtn}>
              {busy === 'build' || (making && !busy) ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
              {making || (busy === 'build' && !upToDate) ? 'Making the documents…' : upToDate ? 'Download' : signed ? 'Build again and download' : 'Build and download'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
