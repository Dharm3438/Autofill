import { useState, useEffect, useRef } from 'react'
import { X, Upload, Check, Eye, Trash2, Loader2, Image, FileText, Stamp, Camera, MessageCircle } from 'lucide-react'
import { getUploadStatus, uploadDocument, previewUpload, getUploadLink, deleteUpload } from '../api/uploads'
import toast from 'react-hot-toast'
import { shrinkPhoto } from '../utils/shrinkImage'
import { openWhatsApp } from '../utils/share'
import { agreementOptional } from '../utils/customerFields'
import FullScreenCamera from './FullScreenCamera'

const SLOTS = [
  {
    kind: 'np_stamp',
    title: 'Stamped NP Agreement First Page',
    hint: 'Print the first page on ₹100 stamp paper, then upload it back as a PDF or a clear photo.',
    accept: 'application/pdf,image/png,image/jpeg',
    icon: Stamp,
    required: true,
  },
  {
    kind: 'installation',
    title: 'Customer Installation Photo',
    hint: 'Take a photo of the panels on the terrace, or upload one (JPG/PNG). Saved as a PDF under 300 KB. The customer can also add it from the signing link.',
    accept: 'image/png,image/jpeg',
    icon: Image,
    required: false,
  },
  {
    kind: 'dcr',
    title: 'DCR Document',
    hint: 'Upload the official DCR PDF downloaded from the government portal. Its panel serial numbers are read for the bank letter. Compressed to under 300 KB.',
    accept: 'application/pdf',
    icon: FileText,
    required: false,
  },
]

// Does a dropped file fit the slot's `accept` list ("application/pdf",
// "image/png,image/jpeg")? Falls back to the extension when the browser gives
// no type.
const EXT_TYPES = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' }
function fitsSlot(file, accept) {
  const type = file.type || EXT_TYPES[(file.name.split('.').pop() || '').toLowerCase()] || ''
  return accept.split(',').includes(type)
}
const dragHasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files')

// `only` = show just those slots (e.g. ['dcr'] from the Site work review).
// `dcrMessage` = once the DCR is uploaded, a button shares this text on
// WhatsApp (Site work only).
export default function UploadsModal({ customer, onClose, onChanged, only, dcrMessage }) {
  const slots = only ? SLOTS.filter((s) => only.includes(s.kind)) : SLOTS
  const [status, setStatus] = useState({ installation: false, np_stamp: false, dcr: false })
  // False until the first status load succeeds — until then `status` is a
  // placeholder and must not be reported to the list.
  const [loaded, setLoaded] = useState(false)
  // Map of `${kind}:${action}` → true; each slot/action tracked independently
  const [busy, setBusy] = useState({})
  const fileRefs = useRef({})
  const [cameraOpen, setCameraOpen] = useState(false)
  // The slot a file is being dragged over (highlighted as a drop target).
  const [dragKind, setDragKind] = useState(null)
  // Discard stale refresh responses when multiple uploads complete concurrently
  const refreshIdRef = useRef(0)

  async function refresh() {
    const id = ++refreshIdRef.current
    try {
      const res = await getUploadStatus(customer.id)
      if (id === refreshIdRef.current) {
        setStatus(res.data.data)
        setLoaded(true)
      }
    } catch {
      if (id === refreshIdRef.current) toast.error('Failed to load upload status')
    }
  }

  useEffect(() => {
    refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customer.id])

  function handleClose() {
    // On close, hand the parent the upload flags we already hold so it can
    // update this customer's row (Send-link gating) without refetching the
    // list — and only when they differ from what the row shows. Just looking
    // at the uploads costs no list request.
    const before = customer.uploads || {}
    const changed = loaded && Object.keys(status).some(k => Boolean(status[k]) !== Boolean(before[k]))
    if (changed) onChanged?.(status)
    onClose()
  }

  function setKey(key, active) {
    setBusy(prev => {
      const next = { ...prev }
      if (active) next[key] = true
      else delete next[key]
      return next
    })
  }

  async function handleFile(kind, file) {
    if (!file) return
    const key = `${kind}:upload`
    setKey(key, true)
    try {
      // Photos are shrunk on this device first (the stamped page stays bigger: it is text).
      const res = await uploadDocument(customer.id, kind, kind === 'installation' ? await shrinkPhoto(file) : await shrinkPhoto(file, 2000))
      toast.success(res?.data?.message || 'Uploaded')
      // The DCR's panel serial numbers are read on upload (for the bank letter):
      // say what to check.
      for (const w of res?.data?.data?.warnings || []) toast(w, { icon: '⚠️', duration: 8000 })
      await refresh()
    } catch (err) {
      // No answer at all: the server may have restarted midway, before or after saving it.
      toast.error(err.response?.data?.detail || (err.response ? 'Upload failed'
        : 'The server didn\u2019t answer. Wait a minute, open this window again and check if the file is there before uploading it again.'),
      { duration: err.response ? 3000 : 10000 })
    } finally {
      setKey(key, false)
      if (fileRefs.current[kind]) fileRefs.current[kind].value = ''
    }
  }

  // Drag and drop a file straight onto a slot (computers).
  function dropProps(kind, accept, label) {
    return {
      onDragEnter: (e) => { if (dragHasFiles(e)) { e.preventDefault(); setDragKind(kind) } },
      onDragOver: (e) => {
        if (!dragHasFiles(e)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = busy[`${kind}:upload`] ? 'none' : 'copy'
        if (dragKind !== kind) setDragKind(kind)
      },
      onDragLeave: (e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setDragKind((k) => (k === kind ? null : k))
      },
      onDrop: (e) => {
        if (!dragHasFiles(e)) return
        e.preventDefault()
        e.stopPropagation()
        setDragKind(null)
        if (busy[`${kind}:upload`]) return
        const files = Array.from(e.dataTransfer.files || [])
        if (files.length !== 1) {
          toast.error('Drop one file at a time')
          return
        }
        if (!fitsSlot(files[0], accept)) {
          toast.error(`${label} takes ${!accept.includes('image') ? 'a PDF' : accept.includes('pdf') ? 'a PDF or a JPG/PNG photo' : 'a JPG or PNG photo'} only`)
          return
        }
        handleFile(kind, files[0])
      },
    }
  }

  // A file dropped on the window but outside a slot must not open in the tab.
  function swallowDrop(e) {
    if (!dragHasFiles(e)) return
    e.preventDefault()
    if (e.type === 'drop') setDragKind(null)
  }

  async function handleView(kind) {
    const key = `${kind}:view`
    setKey(key, true)
    try {
      // A direct R2 link (free); the server-streamed copy is only the fallback.
      let url
      try {
        url = (await getUploadLink(customer.id, kind)).data.data.url
      } catch (err) {
        console.warn('No direct link; using the server copy instead.', err)
        url = URL.createObjectURL((await previewUpload(customer.id, kind)).data)
        setTimeout(() => URL.revokeObjectURL(url), 60000)
      }
      const win = window.open(url, '_blank')
      if (!win) toast.error('Allow pop-ups to preview the document')
    } catch {
      toast.error('Failed to open document')
    } finally {
      setKey(key, false)
    }
  }

  async function handleDelete(kind) {
    if (!confirm('Remove this uploaded document?')) return
    const key = `${kind}:delete`
    setKey(key, true)
    try {
      await deleteUpload(customer.id, kind)
      toast.success('Removed')
      await refresh()
    } catch {
      toast.error('Failed to remove document')
    } finally {
      setKey(key, false)
    }
  }

  const optional = agreementOptional(customer)
  const canSend = status.np_stamp || optional
  const allDone = status.installation && status.np_stamp && status.dcr

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={handleClose}
      onDragOver={swallowDrop} onDrop={swallowDrop}>
      <div
        className="bg-white dark:bg-[#16201b] rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between px-6 py-5 border-b border-gray-100 dark:border-white/10">
          <div>
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">Upload Documents</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">{customer.CONSUMER_NAME}</p>
          </div>
          <button onClick={handleClose} className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Slots */}
        <div className="p-6 space-y-4">
          {slots.map(({ kind, title, hint, accept, icon: Icon, required: always }) => {
            const required = always && !(kind === 'np_stamp' && optional)
            const uploaded = status[kind]
            const isUploading = !!busy[`${kind}:upload`]
            const isViewing = !!busy[`${kind}:view`]
            const isDeleting = !!busy[`${kind}:delete`]
            const dragging = dragKind === kind
            return (
              <div
                key={kind}
                {...dropProps(kind, accept, title)}
                className={`relative rounded-xl border p-4 transition-colors ${dragging
                  ? 'border-2 border-dashed border-[#1a3a2a] bg-emerald-50 dark:border-emerald-400 dark:bg-emerald-500/15'
                  : uploaded ? 'border-emerald-200 bg-emerald-50/40 dark:border-emerald-500/20 dark:bg-emerald-500/10' : 'border-gray-200 bg-gray-50/60 dark:border-white/10 dark:bg-white/5'}`}
              >
                {dragging && (
                  <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-emerald-50 dark:bg-[#173026]">
                    <span className="inline-flex items-center gap-2 text-sm font-semibold text-[#1a3a2a] dark:text-emerald-300">
                      <Upload className="w-4 h-4" />
                      Drop to {uploaded ? 'replace' : 'upload'} {accept.includes('pdf') ? 'PDF' : 'photo'}
                    </span>
                  </div>
                )}
                <div className="flex items-start gap-3">
                  <div className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${uploaded ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300' : 'bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400'}`}>
                    {uploaded ? <Check className="w-5 h-5" /> : <Icon className="w-5 h-5" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-semibold text-gray-800 dark:text-gray-100">{title}</p>
                      <span className={`text-[10px] font-semibold uppercase tracking-wide px-1.5 py-0.5 rounded ${required ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300' : 'bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400'}`}>
                        {required ? 'Required' : 'Optional'}
                      </span>
                    </div>
                    <p className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{hint}</p>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <input
                        ref={(el) => (fileRefs.current[kind] = el)}
                        type="file"
                        accept={accept}
                        className="hidden"
                        onChange={(e) => handleFile(kind, e.target.files?.[0])}
                      />
                      <button
                        onClick={() => fileRefs.current[kind]?.click()}
                        disabled={isUploading}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 transition-colors"
                      >
                        {isUploading
                          ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          : <Upload className="w-3.5 h-3.5" />}
                        {uploaded ? 'Replace' : 'Upload'}
                      </button>
                      {kind === 'installation' && (
                        <button
                          onClick={() => setCameraOpen(true)}
                          disabled={isUploading}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#1a3a2a] text-[#1a3a2a] dark:border-emerald-400/40 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-white/10 disabled:opacity-50 transition-colors"
                        >
                          <Camera className="w-3.5 h-3.5" />
                          Take photo
                        </button>
                      )}

                      {uploaded && (
                        <>
                          <button
                            onClick={() => handleView(kind)}
                            disabled={isViewing}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-white dark:hover:bg-white/10 disabled:opacity-50 transition-colors"
                          >
                            {isViewing
                              ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              : <Eye className="w-3.5 h-3.5" />}
                            View
                          </button>
                          <button
                            onClick={() => handleDelete(kind)}
                            disabled={isDeleting}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-200 dark:border-white/10 text-red-500 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-50 transition-colors"
                          >
                            {isDeleting
                              ? <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              : <Trash2 className="w-3.5 h-3.5" />}
                          </button>
                        </>
                      )}
                      <span className="hidden md:inline text-[11px] text-gray-400 dark:text-gray-500">
                        or drag {accept.includes('pdf') ? 'a PDF' : 'a photo'} here
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            )
          })}
          {/* Text only, no file: WhatsApp opens and asks which chat or group */}
          {dcrMessage && status.dcr && !busy['dcr:upload'] && (
            <button type="button" onClick={() => openWhatsApp('', dcrMessage)}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 text-sm font-semibold rounded-xl bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] dark:bg-emerald-600 dark:hover:bg-emerald-500 transition-colors">
              <MessageCircle className="w-4 h-4" /> Share on WhatsApp: DCR done
            </button>
          )}
        </div>

        {cameraOpen && (
          <FullScreenCamera
            title="Installation photo — panels on the terrace"
            onClose={() => setCameraOpen(false)}
            onCapture={(file) => { setCameraOpen(false); handleFile('installation', file) }}
          />
        )}

        {/* Footer */}
        <div className="px-6 py-4 border-t border-gray-100 dark:border-white/10 flex items-center justify-between">
          {only ? <span /> : <p className={`text-sm font-medium ${canSend ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
            {canSend
              ? (allDone
                  ? 'All documents uploaded — ready to send signing link.'
                  : status.np_stamp ? 'Stamped NP page uploaded — ready to send signing link.'
                    : 'Ready to send signing link. The agreement is optional for Commercial.')
              : 'Upload the Stamped NP first page before sending the link.'}
          </p>}
          <button
            onClick={handleClose}
            className="px-4 py-2 text-sm font-medium rounded-xl border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/10 transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  )
}
