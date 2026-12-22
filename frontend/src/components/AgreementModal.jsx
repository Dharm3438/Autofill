import { useCallback, useEffect, useRef, useState } from 'react'
import { X, FileSignature, Loader2, Check, ImagePlus, RotateCw, Printer, Download, Trash2, Upload, Eye, AlertTriangle } from 'lucide-react'
import toast from 'react-hot-toast'
import { getAgreement, saveAgreementSignature, removeAgreementSignature, makeAgreement } from '../api/agreement'
import { updateCustomer } from '../api/customers'
import { uploadDocument, getUploadLink, deleteUpload } from '../api/uploads'
import { fetchPdfBlob, saveBlob } from '../utils/directDownload'
import { FIELDS_BY_KEY } from '../utils/customerFields'
import { cleanSignature, loadPicture, rotatePicture } from '../utils/signatureImage'
import { shrinkPhoto } from '../utils/shrinkImage'
import { fmtLocalDay } from '../utils/format'
import { useConfirm } from '../utils/useConfirm'
import CustomerFieldInput, { readFields } from './CustomerFieldInput'

const errorText = (err, fallback) => {
  const detail = err.response?.data?.detail
  return (typeof detail === 'string' && detail) || detail?.message || fallback
}

const outlineBtn =
  'inline-flex items-center justify-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-white/10 disabled:opacity-50 disabled:cursor-not-allowed transition-colors'
const solidBtn =
  'inline-flex items-center justify-center gap-1.5 px-4 py-2 text-sm font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 disabled:cursor-not-allowed transition-colors'

// Big enough for the print on the stamp paper to stay readable.
const STAMP_PHOTO_PX = 2000

// Tap to choose a file, or drop one here.
function DropBox({ icon: Icon, title, hint, busy, onClick, onFile }) {
  const [over, setOver] = useState(false)
  return (
    <button
      type="button" onClick={onClick} disabled={busy}
      onDragOver={(e) => { e.preventDefault(); setOver(true) }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); if (!busy) onFile(e.dataTransfer.files[0]) }}
      className={`w-full flex flex-col items-center gap-1 rounded-xl border-2 border-dashed px-4 py-4 text-center transition-colors ${over
        ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-500/10'
        : 'border-gray-300 dark:border-white/15 hover:border-[#1a3a2a]/50 hover:bg-gray-50 dark:hover:bg-white/5'}`}
    >
      {busy ? <Loader2 className="w-5 h-5 animate-spin text-[#1a3a2a] dark:text-emerald-300" />
        : <Icon className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-300" />}
      <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{title}</span>
      <span className="text-xs text-gray-500 dark:text-gray-400">{hint}</span>
    </button>
  )
}

function Section({ title, done, children }) {
  return (
    <section>
      <h3 className="flex items-center gap-2 mb-2.5 text-sm font-semibold text-gray-900 dark:text-gray-100">
        {title}
        {done && (
          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-700 dark:text-emerald-300">
            <Check className="w-3.5 h-3.5" /> {done}
          </span>
        )}
      </h3>
      {children}
    </section>
  )
}

// The chosen photo: drag a box around the signature when the photo shows more
// than the signature, turn it if it is sideways, and see what will be printed.
function SignaturePicker({ picture, onPicture, onUse, onCancel, saving }) {
  const canvasRef = useRef(null)
  const startRef = useRef(null)
  const [box, setBox] = useState(null)      // in picture pixels
  const [result, setResult] = useState(null)

  useEffect(() => {
    const el = canvasRef.current
    el.width = picture.width
    el.height = picture.height
    el.getContext('2d').drawImage(picture, 0, 0)
    setBox(null)
    setResult(cleanSignature(picture))
  }, [picture])

  const at = (e) => {
    const r = canvasRef.current.getBoundingClientRect()
    const clamp = (v, max) => Math.min(max, Math.max(0, v))
    return {
      x: clamp(((e.clientX - r.left) / r.width) * picture.width, picture.width),
      y: clamp(((e.clientY - r.top) / r.height) * picture.height, picture.height),
    }
  }
  const boxTo = (e) => {
    const a = startRef.current, b = at(e)
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) }
  }
  function finish(e) {
    if (!startRef.current) return
    const b = boxTo(e)
    startRef.current = null
    // A tap, not a drag: back to the whole picture.
    const real = b.w > picture.width * 0.03 && b.h > picture.height * 0.03
    setBox(real ? b : null)
    setResult(cleanSignature(picture, real ? b : null))
  }
  const pct = (v, total) => `${(v / total) * 100}%`

  return (
    <div className="rounded-xl border border-gray-200 dark:border-white/10 p-3">
      <p className="mb-2 text-xs text-gray-600 dark:text-gray-300">
        If the photo shows more than the signature, drag a box around the signature.
      </p>
      <div className="flex justify-center rounded-lg bg-gray-100 dark:bg-black/30 p-2">
        <div
          className="relative cursor-crosshair touch-none select-none"
          onPointerDown={(e) => { e.currentTarget.setPointerCapture(e.pointerId); startRef.current = at(e); setBox(null) }}
          onPointerMove={(e) => { if (startRef.current) setBox(boxTo(e)) }}
          onPointerUp={finish}
          onPointerCancel={() => { startRef.current = null }}
        >
          <canvas ref={canvasRef} aria-label="Signature photo" className="block max-w-full max-h-56" />
          {box && (
            <span
              className="absolute border-2 border-emerald-500 bg-emerald-400/10 pointer-events-none"
              style={{
                left: pct(box.x, picture.width), top: pct(box.y, picture.height),
                width: pct(box.w, picture.width), height: pct(box.h, picture.height),
              }}
            />
          )}
        </div>
      </div>
      <div className="mt-3 flex items-center gap-3">
        <span className="text-xs text-gray-500 dark:text-gray-400 flex-shrink-0">Will print as</span>
        {result
          ? <img src={result} alt="Signature as it will print" className="h-14 max-w-[220px] object-contain rounded border border-gray-200 bg-white px-2" />
          : <span className="text-xs text-red-600 dark:text-red-300">No signature found here. Try a clearer photo or a closer box.</span>}
      </div>
      <div className="mt-3 flex flex-wrap justify-end gap-2">
        <button type="button" onClick={() => onPicture(rotatePicture(picture))} className={`${outlineBtn} mr-auto`}>
          <RotateCw className="w-4 h-4" /> Rotate
        </button>
        <button type="button" onClick={onCancel} className={outlineBtn}>Cancel</button>
        <button type="button" onClick={() => onUse(result)} disabled={!result || saving} className={solidBtn}>
          {saving && <Loader2 className="w-4 h-4 animate-spin" />} Use this signature
        </button>
      </div>
    </div>
  )
}

/**
 * The NP Agreement on its own: fill what is missing, print page 1 on stamp
 * paper and add it back, add the signature the customer sent on WhatsApp, then
 * download the complete agreement. The stamped page and the signature can come
 * in either order. Nothing else (application no, Aadhaar, serials…) is needed,
 * and nothing is filled in by itself: a blank detail stays an empty box.
 */
export default function AgreementModal({ customer, canEdit, onClose, onSaved, onPatch }) {
  const [state, setState] = useState(null)
  const [failed, setFailed] = useState(false)
  const [values, setValues] = useState({})
  const [errors, setErrors] = useState({})
  const [picture, setPicture] = useState(null)
  const [busy, setBusy] = useState(null)   // save | signature | remove | print | stamp | view | unstamp | complete
  const fileRef = useRef(null)
  const stampRef = useRef(null)
  const [confirm, dialog] = useConfirm()

  const load = useCallback(async () => {
    setFailed(false)
    try {
      const { data } = (await getAgreement(customer.id)).data
      setState(data)
      return data
    } catch {
      setFailed(true)
    }
  }, [customer.id])
  useEffect(() => { load() }, [load])

  const pick = useCallback(async (file) => {
    if (!file) return
    try {
      setPicture(await loadPicture(file))
    } catch {
      toast.error("Couldn't read that picture. Use a JPG or PNG photo.")
    }
  }, [])

  // Copy the photo in WhatsApp Web, then Ctrl+V here.
  useEffect(() => {
    const onPaste = (e) => {
      const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'))
      if (file) { e.preventDefault(); pick(file) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [pick])

  const missing = (state?.missing_fields || []).map((f) => FIELDS_BY_KEY[f.key]).filter(Boolean)
  const ready = state && missing.length === 0
  const signature = state?.signature
  // Page 1 needs only its own details (not the agreement cost, for one).
  const pageMissing = missing.filter((f) => state.first_page_fields.includes(f.key))
  const changed = state?.changed_since_print || []

  async function saveDetails(e) {
    e.preventDefault()
    // Save what is known now (page 1 doesn't need the cost); the rest can wait.
    const { data, errors: errs } = readFields(missing, values, () => false)
    setErrors(errs)
    if (Object.keys(errs).length) return
    if (!Object.keys(data).length) return toast.error('Fill in at least one detail')
    setBusy('save')
    try {
      // `base`: these were blank when shown, so a value someone else typed
      // meanwhile is never overwritten.
      const base = Object.fromEntries(Object.keys(data).map((k) => [k, null]))
      const res = await updateCustomer(customer.id, { ...data, base })
      onSaved?.(res.data.data)
      setValues({})
      await load()
      toast.success('Details saved')
    } catch (err) {
      if (err.response?.status === 409) {
        toast.error('Someone else just filled in these details. Check them and try again.')
        await load()
      } else toast.error(errorText(err, 'Failed to save'))
    } finally {
      setBusy(null)
    }
  }

  async function saveSignature(image) {
    setBusy('signature')
    try {
      const { data } = (await saveAgreementSignature(customer.id, image)).data
      setState(data)
      setPicture(null)
      onPatch?.({ agreement_signature: { at: data.signature.at } })
      toast.success('Signature saved')
    } catch (err) {
      toast.error(errorText(err, 'Failed to save the signature'))
    } finally {
      setBusy(null)
    }
  }

  async function removeSignature() {
    if (!await confirm({
      title: 'Remove this signature?', body: 'The complete agreement can be downloaded again once a new signature is added.',
      tone: 'danger', confirmLabel: 'Remove',
    })) return
    setBusy('remove')
    try {
      setState((await removeAgreementSignature(customer.id)).data.data)
      onPatch?.({ agreement_signature: null })
    } catch (err) {
      toast.error(errorText(err, 'Failed to remove the signature'))
    } finally {
      setBusy(null)
    }
  }

  async function downloadComplete() {
    setBusy('complete')
    try {
      const { name, url } = (await makeAgreement(customer.id, 'complete')).data.data
      saveBlob(await fetchPdfBlob(url), name)
      toast.success('Agreement downloaded')
    } catch (err) {
      toast.error(errorText(err, 'Failed to make the agreement'))
    } finally {
      setBusy(null)
    }
  }

  // The tab opens on the tap, before the PDF is ready, so pop-up blockers allow it.
  async function openTab(what, getUrl, failure) {
    setBusy(what)
    const win = window.open('', '_blank')
    if (win) win.document.write('<p style="font-family:sans-serif;padding:2rem">Opening…</p>')
    try {
      const blobUrl = URL.createObjectURL(await fetchPdfBlob(await getUrl()))
      setTimeout(() => URL.revokeObjectURL(blobUrl), 10 * 60000)
      if (win) win.location.href = blobUrl
      else toast.error('Allow pop-ups to open the page')
    } catch (err) {
      win?.close()
      toast.error(errorText(err, failure))
    } finally {
      setBusy(null)
    }
  }
  const printPage = () => openTab('print', async () => {
    const { url, state: next } = (await makeAgreement(customer.id, 'first_page')).data.data
    setState(next)
    onPatch?.({ agreement_reprint: next.changed_since_print.length > 0 })
    return url
  }, 'Failed to make page 1')
  const viewStamped = () => openTab('view', async () => (await getUploadLink(customer.id, 'np_stamp')).data.data.url,
    'Failed to open the stamped page')

  // The row's badge follows: page in or out, and whether it is out of date.
  async function stampChanged(np_stamp) {
    const next = await load()
    onPatch?.({
      uploads: { ...(customer.uploads || {}), np_stamp },
      ...(next && { agreement_reprint: next.changed_since_print.length > 0 }),
    })
  }

  async function addStamped(file) {
    if (!file) return
    setBusy('stamp')
    try {
      await uploadDocument(customer.id, 'np_stamp', await shrinkPhoto(file, STAMP_PHOTO_PX))
      await stampChanged(true)
      toast.success('Stamped page added')
    } catch (err) {
      toast.error(errorText(err, 'Failed to upload the stamped page'))
    } finally {
      setBusy(null)
    }
  }

  async function removeStamped() {
    if (!await confirm({
      title: 'Remove the stamped page?', body: 'The complete agreement can be downloaded again once a stamped page is added.',
      tone: 'danger', confirmLabel: 'Remove',
    })) return
    setBusy('unstamp')
    try {
      await deleteUpload(customer.id, 'np_stamp')
      await stampChanged(false)
    } catch (err) {
      toast.error(errorText(err, 'Failed to remove the stamped page'))
    } finally {
      setBusy(null)
    }
  }

  const waiting = !state ? [] : [
    missing.length > 0 && 'the missing details',
    !state.stamped && 'the stamped page',
    !signature && 'the signature',
  ].filter(Boolean)
  const hint = waiting.length ? `Still needs ${waiting.join(', ').replace(/, ([^,]*)$/, ' and $1')}.` : ''

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-2 sm:p-4">
      <div role="dialog" aria-label="Agreement" className="bg-white dark:bg-[#16201b] rounded-2xl shadow-xl w-full max-w-xl max-h-[94vh] flex flex-col">
        <div className="flex items-start gap-3 px-5 py-4 border-b border-gray-100 dark:border-white/10">
          <span className="w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 bg-[#1a3a2a]/10 text-[#1a3a2a] dark:bg-emerald-500/15 dark:text-emerald-300">
            <FileSignature className="w-5 h-5" />
          </span>
          <div className="flex-1 min-w-0">
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">Agreement</h2>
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
            <Section title="1. Details" done={ready && 'All filled in'}>
              {missing.length > 0 && (
                <form onSubmit={saveDetails} noValidate className="mb-4 rounded-xl border border-amber-300 bg-amber-50/60 dark:border-amber-500/30 dark:bg-amber-500/10 p-4">
                  <p className="mb-3 text-sm font-medium text-amber-900 dark:text-amber-200">
                    {missing.length === 1 ? '1 detail is missing' : `${missing.length} details are missing`}
                  </p>
                  <div className="grid sm:grid-cols-2 gap-3">
                    {missing.map((field) => (
                      <div key={field.key}>
                        <label htmlFor={`agr-${field.key}`} className="block mb-1 text-xs font-semibold text-gray-700 dark:text-gray-200">{field.label}</label>
                        <CustomerFieldInput
                          id={`agr-${field.key}`} field={field} values={values} error={errors[field.key]}
                          value={values[field.key] ?? ''}
                          onChange={(v) => { setValues((p) => ({ ...p, [field.key]: v })); setErrors((p) => ({ ...p, [field.key]: '' })) }}
                        />
                        {errors[field.key] && <p className="mt-1 text-xs text-red-600 dark:text-red-300">{errors[field.key]}</p>}
                      </div>
                    ))}
                  </div>
                  <div className="mt-3 flex justify-end">
                    {canEdit
                      ? <button type="submit" disabled={busy === 'save'} className={solidBtn}>{busy === 'save' && <Loader2 className="w-4 h-4 animate-spin" />} Save details</button>
                      : <p className="text-xs text-gray-600 dark:text-gray-300">Ask someone who can edit customers to fill these in.</p>}
                  </div>
                </form>
              )}
              <dl className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-2.5">
                {state.fields.filter((f) => f.value).map((f) => (
                  <div key={f.key} className="min-w-0">
                    <dt className="text-xs text-gray-500 dark:text-gray-400">{FIELDS_BY_KEY[f.key]?.label || f.label}</dt>
                    <dd className="text-[13px] font-medium text-gray-900 dark:text-gray-100 break-words tabular-nums">{f.value}</dd>
                  </div>
                ))}
              </dl>
            </Section>

            <Section title="2. Page 1 on stamp paper" done={state.stamped && !changed.length && (state.stamped_at ? `Added ${fmtLocalDay(state.stamped_at)}` : 'Added')}>
              <input ref={stampRef} type="file" accept="application/pdf,image/png,image/jpeg" className="hidden" data-testid="stamp-file"
                onChange={(e) => { addStamped(e.target.files[0]); e.target.value = '' }} />
              {changed.length > 0 && (
                <p className="mb-3 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 dark:border-amber-500/30 dark:bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200">
                  <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                  <span>{changed.map((f) => FIELDS_BY_KEY[f.key]?.label || f.label).join(', ')} changed after page 1 was printed. Print page 1 again on a new stamp paper{state.stamped ? ' and replace the stamped page' : ''}.</span>
                </p>
              )}
              <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
                <button type="button" onClick={printPage} disabled={pageMissing.length > 0 || Boolean(busy)} className={outlineBtn}>
                  {busy === 'print' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />} Print page 1
                </button>
                <span className="text-xs text-gray-500 dark:text-gray-400">
                  {pageMissing.length > 0 ? `Needs ${pageMissing.map((f) => f.label).join(', ')}`
                    : state.printed_at ? `Last printed ${fmtLocalDay(state.printed_at)}`
                      : 'Check the details above first: they go on the stamp paper.'}
                </span>
              </div>
              {state.stamped ? (
                <div className="flex flex-wrap items-center gap-2 rounded-xl border border-gray-200 dark:border-white/10 p-3">
                  <span className="text-sm font-medium text-gray-900 dark:text-gray-100">Stamped page</span>
                  <span className="ml-auto flex gap-2">
                    <button type="button" onClick={viewStamped} disabled={Boolean(busy)} className={outlineBtn}><Eye className="w-4 h-4" /> View</button>
                    <button type="button" onClick={() => stampRef.current.click()} disabled={Boolean(busy)} className={outlineBtn}>
                      {busy === 'stamp' && <Loader2 className="w-4 h-4 animate-spin" />} Replace
                    </button>
                    <button type="button" onClick={removeStamped} disabled={Boolean(busy)} aria-label="Remove stamped page" className={outlineBtn}>
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </span>
                </div>
              ) : (
                <DropBox icon={Upload} title="Add the stamped page" hint="A scan (PDF) or a clear photo of the printed stamp paper"
                  busy={busy === 'stamp'} onClick={() => stampRef.current.click()} onFile={addStamped} />
              )}
            </Section>

            <Section title="3. Customer's signature" done={signature && !picture && `Added ${fmtLocalDay(signature.at)}`}>
              <input ref={fileRef} type="file" accept="image/*" className="hidden" data-testid="signature-file"
                onChange={(e) => { pick(e.target.files[0]); e.target.value = '' }} />
              {picture ? (
                <SignaturePicker picture={picture} onPicture={setPicture} onUse={saveSignature}
                  onCancel={() => setPicture(null)} saving={busy === 'signature'} />
              ) : signature ? (
                <div className="flex flex-wrap items-center gap-3 rounded-xl border border-gray-200 dark:border-white/10 p-3">
                  <img src={signature.url} alt="Customer's signature" className="h-16 max-w-[220px] object-contain rounded bg-white border border-gray-200 px-2" />
                  {signature.from_link && <span className="text-xs text-gray-500 dark:text-gray-400">From the signing link</span>}
                  <span className="ml-auto flex gap-2">
                    <button type="button" onClick={() => fileRef.current.click()} className={outlineBtn}>Replace</button>
                    {!signature.from_link && (
                      <button type="button" onClick={removeSignature} disabled={busy === 'remove'} aria-label="Remove signature" className={outlineBtn}>
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </span>
                </div>
              ) : (
                <DropBox icon={ImagePlus} title="Add the signature photo" hint="Choose the photo from WhatsApp, drop it here, or paste it (Ctrl+V)"
                  onClick={() => fileRef.current.click()} onFile={pick} />
              )}
            </Section>
          </>)}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 px-5 py-4 border-t border-gray-100 dark:border-white/10">
          {hint && <p className="w-full sm:w-auto sm:flex-1 sm:min-w-0 text-xs text-gray-500 dark:text-gray-400">{hint}</p>}
          <button onClick={downloadComplete} disabled={!state || waiting.length > 0 || Boolean(picture) || Boolean(busy)} className={solidBtn}>
            {busy === 'complete' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />} Download agreement
          </button>
        </div>
      </div>
      {dialog}
    </div>
  )
}
