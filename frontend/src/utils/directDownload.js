// Documents come straight from Cloudflare R2, not through the API server.
//
// Render bills every byte the server sends out; R2 downloads are free. So the
// server only hands out short-lived links (it still decides who may see what),
// and the browser fetches the files, puts the first page in front of the NP
// Agreement (the stamped upload, or the generated page until one is uploaded),
// and builds the zip itself. pdf-lib and fflate load only
// when a download starts.

async function fetchBytes(url) {
  // Plain fetch, not the API client: no sign-in header goes to R2 — the
  // signed link is the permission.
  const res = await fetch(url)
  if (!res.ok) throw new Error(`Storage answered ${res.status} for a document`)
  return new Uint8Array(await res.arrayBuffer())
}

// Several PDFs as one. `firstPageOnly` keeps just page 1 of the first of them.
async function joinPdfs(files, firstPageOnly = false) {
  const { PDFDocument } = await import('pdf-lib')
  const out = await PDFDocument.create()
  for (const [i, bytes] of files.entries()) {
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true })
    const pages = await out.copyPages(src, firstPageOnly && i === 0 ? [0] : src.getPageIndices())
    pages.forEach((page) => out.addPage(page))
  }
  return out.save()
}

// Page 1 (stamped upload or generated), then the agreement: the same result as
// the server's merge_pdf_front. Only the first page of `stamp` is used, since an
// older upload may hold the whole agreement.
export const stampInFront = (stamp, base) => joinPdfs([stamp, base], true)

// The inverter + panel datasheet ({ name, urls } from /links, inverter first)
// joined into one PDF. Its own step: if R2 can't give it, the rest of the
// bundle still downloads (null = left out).
async function datasheetEntry(sheet) {
  if (!sheet?.urls?.length) return null
  try {
    return [sheet.name, await joinPdfs(await Promise.all(sheet.urls.map(fetchBytes)))]
  } catch (err) {
    console.warn('Datasheet left out of the download.', err)
    return null
  }
}

// The customer's quotation (bank loans): drawn here from the values /links
// sends (`quotation`, models/quotation.py customer_quotation), with the same
// layout as the Quotations page. Like the datasheet, a failure only leaves it out.
async function quotationEntry(quotation, name) {
  if (!quotation || quotation.missing) return null
  try {
    const { buildQuotationPdf } = await import('./quotationPdf')
    return [name, await buildQuotationPdf(quotation)]
  } catch (err) {
    console.warn('Quotation left out of the download.', err)
    return null
  }
}

// "8_<Name>_Quotation.pdf", named and numbered like the other files in the zip
// (sanitize() and ZIP_ORDER in services/doc_generation.py: change both).
export function quotationZipName(customerName) {
  const name = String(customerName || '').replace(/[\\/*?:"<>|]/g, '_').trim()
  return name ? `8_${name}_Quotation.pdf` : '8_Quotation.pdf'
}

// The quotation on its own, before the customer has signed (nothing else can be
// downloaded then).
export async function saveQuotation(quotation, customerName) {
  const { buildQuotationPdf } = await import('./quotationPdf')
  const bytes = await buildQuotationPdf(quotation)
  saveBlob(new Blob([bytes], { type: 'application/pdf' }), quotationZipName(customerName).slice(2))
}

// files: [{ name, url, stamp_url? }] from a /links endpoint (+ its datasheet and
// quotation) → { blob: the zip, datasheet / quotation: true when it went in }.
export async function zipFromLinks(files, datasheet = null, quotation = null, customerName = '') {
  const { zipSync } = await import('fflate')
  const stamps = new Map()
  const stamp = (url) => {
    if (!stamps.has(url)) stamps.set(url, fetchBytes(url))
    return stamps.get(url)
  }
  const [entries, sheet, quote] = await Promise.all([
    Promise.all(files.map(async (f) => {
      let data = await fetchBytes(f.url)
      if (f.stamp_url) data = await stampInFront(await stamp(f.stamp_url), data)
      return [f.name, data]
    })),
    datasheetEntry(datasheet),
    quotationEntry(quotation, quotationZipName(customerName)),
  ])
  if (sheet) entries.push(sheet)
  if (quote) entries.push(quote)
  entries.sort(([a], [b]) => (a < b ? -1 : 1)) // the number in front leads
  // PDFs are already compressed: store them as they are, like the server zip.
  const blob = new Blob([zipSync(Object.fromEntries(entries), { level: 0 })], { type: 'application/zip' })
  return { blob, datasheet: Boolean(sheet), quotation: Boolean(quote) }
}

// One ready-made PDF from its R2 link (the agreement, api/agreement.js).
export async function fetchPdfBlob(url) {
  return new Blob([await fetchBytes(url)], { type: 'application/pdf' })
}

export function saveBlob(blob, filename) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}
