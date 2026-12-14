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

// The first page(s) (stamped upload or generated), then the agreement — the same
// result as the server's merge_pdf_front.
export async function stampInFront(stamp, base) {
  const { PDFDocument } = await import('pdf-lib')
  const out = await PDFDocument.create()
  for (const bytes of [stamp, base]) {
    const src = await PDFDocument.load(bytes, { ignoreEncryption: true })
    const pages = await out.copyPages(src, src.getPageIndices())
    pages.forEach((page) => out.addPage(page))
  }
  return out.save()
}

// The inverter + panel datasheet ({ name, urls } from /links, inverter first)
// joined into one PDF. Its own step: if R2 can't give it, the rest of the
// bundle still downloads (null = left out).
async function datasheetEntry(sheet) {
  if (!sheet?.urls?.length) return null
  try {
    const [first, ...rest] = await Promise.all(sheet.urls.map(fetchBytes))
    let bytes = first
    for (const next of rest) bytes = await stampInFront(bytes, next)
    return [sheet.name, bytes]
  } catch (err) {
    console.warn('Datasheet left out of the download.', err)
    return null
  }
}

// files: [{ name, url, stamp_url? }] from a /links endpoint (+ its datasheet)
// → { blob: the zip, datasheet: true when the datasheet went in }.
export async function zipFromLinks(files, datasheet = null) {
  const { zipSync } = await import('fflate')
  const stamps = new Map()
  const stamp = (url) => {
    if (!stamps.has(url)) stamps.set(url, fetchBytes(url))
    return stamps.get(url)
  }
  const [entries, sheet] = await Promise.all([
    Promise.all(files.map(async (f) => {
      let data = await fetchBytes(f.url)
      if (f.stamp_url) data = await stampInFront(await stamp(f.stamp_url), data)
      return [f.name, data]
    })),
    datasheetEntry(datasheet),
  ])
  if (sheet) entries.push(sheet)
  // PDFs are already compressed: store them as they are, like the server zip.
  const blob = new Blob([zipSync(Object.fromEntries(entries), { level: 0 })], { type: 'application/zip' })
  return { blob, datasheet: Boolean(sheet) }
}

// { url, first_page_url? } from /np-agreement/links → the whole agreement as a PDF Blob.
export async function npAgreementFromLinks({ url, first_page_url: firstUrl }) {
  const [first, rest] = await Promise.all([firstUrl ? fetchBytes(firstUrl) : null, fetchBytes(url)])
  const bytes = first ? await stampInFront(first, rest) : rest
  return new Blob([bytes], { type: 'application/pdf' })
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
