// "Send to dealers" for the dealer-wise printouts (Installations: 45-day plan
// with "Each dealer on own pages" ticked; Request payments: Print). The print window
// gets a button beside Print that lists every dealer in the report; each is
// sent in two WhatsApp taps, like receipts and quotations (utils/share.js):
//   1 · Message  opens wa.me/<dealer mobile> with a short summary,
//   2 · PDF      opens the share menu with that dealer's own pages as a PDF
//                (downloads it where the browser can't share files).
// Only the dealer's own section goes: never the summary page or another
// dealer's customers.
//
// The PDF is a picture of the printed section: it is laid out off-screen at
// the A4-landscape width, drawn to a canvas (html2canvas-pro, loaded on
// demand), cut into pages only between table rows (`pageBreaks`) and put in a
// PDF with pdf-lib, a "dealer · page n of m" footer on each page. Nothing goes
// through the server.

import { waNumber } from './share.js'

// A4 landscape with 10 mm margins: 277 × 190 mm. At 96 CSS px per inch the
// content is 1047 px wide (1 CSS px = 0.75 pt); a report may be laid out wider
// (`width`) and is then scaled down to fit.
const PAGE_W_PT = 841.89
const PAGE_H_PT = 595.28
const MARGIN_PT = 28.35
const FOOTER_PT = 14
export const REPORT_WIDTH_PX = 1047
/** How many CSS px of a section fit on one page when laid out `width` px wide. */
export function pageHeightPx(width = REPORT_WIDTH_PX) {
  const ptPerPx = (PAGE_W_PT - 2 * MARGIN_PT) / width
  return Math.floor((PAGE_H_PT - 2 * MARGIN_PT - FOOTER_PT) / ptPerPx)
}
export const REPORT_PAGE_PX = pageHeightPx()
// Canvas pixels per CSS px (~150 dpi on paper), lowered for very long
// sections so the canvas stays under iPhone Safari's ~16.7 M pixel limit.
const SCALE = 1.5
const JPEG_QUALITY = 0.72
const MAX_CANVAS_PIXELS = 14_000_000
const COMPANY = 'Rajlaxmi Agency'

/**
 * Where to cut a section `height` px tall into pages of at most `pageH` px.
 * `cuts` = y positions where a cut is allowed (between table rows, before a
 * heading). Takes the lowest allowed cut that fits; a cut that would leave the
 * page less than a quarter full is not used, and with none the page is cut at
 * its full height. `heads` = [{top, bottom, height}] per table: a page that
 * starts inside a table's rows (between its header's bottom and the table's
 * bottom) repeats that header on top, so it has `height` px less room.
 * Returns [[top, bottom], ...]. Pure.
 */
export function pageBreaks(height, pageH, cuts = [], heads = []) {
  const allowed = [...new Set(cuts.map((c) => Math.round(c)))]
    .filter((c) => c > 0 && c < height).sort((a, b) => a - b)
  const pages = []
  let start = 0
  const room = (at) => pageH - (headAt(heads, at)?.height || 0)
  while (height - start > room(start)) {
    const limit = start + room(start)
    let end = -1
    for (const c of allowed) {
      if (c > start + pageH / 4 && c <= limit) end = c
    }
    if (end < 0) end = limit
    pages.push([start, end])
    start = end
  }
  pages.push([start, height])
  return pages
}

/** The table header to repeat on a page starting at `y` (see pageBreaks). */
export function headAt(heads, y) {
  return heads.find((h) => y >= h.top && y < h.bottom && y > h.headBottom) || null
}

/** The WhatsApp message that goes before the PDF. */
export function dealerMessage({ dealer, title, dateText, lines = [] }) {
  return [
    `Namaste ${dealer},`,
    `*${COMPANY} — ${title}* (${dateText})`,
    '',
    ...lines.filter(Boolean),
    '',
    'The full list follows as a PDF.',
  ].join('\n')
}

/** "Pending work by dealer" + "A B" → "A_B_Pending_work_by_dealer_15-12-2026.pdf" */
export function reportFileName(dealer, title, now = new Date()) {
  const part = (s) => String(s || '').normalize('NFKD').replace(/[^\w\s-]/g, '')
    .trim().replace(/\s+/g, '_') || 'Dealer'
  const d = `${String(now.getDate()).padStart(2, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${now.getFullYear()}`
  return `${part(dealer)}_${part(title)}_${d}.pdf`
}

// The standard PDF fonts draw only WinAnsi characters: drop the rest
// (Devanagari, ₹) from the footer.
function footerText(s) {
  return String(s || '').replace(/[^\x20-\x7E\u00A0-\u00FF\u2013\u2014\u2022]/g, '').replace(/\s+/g, ' ').trim()
}

const CSS = `
  .toolbar { flex-wrap: wrap; }
  @media (max-width: 700px) {
    body { margin: 12px; }
    .toolbar { justify-content: flex-start; gap: 8px; margin: -12px -12px 12px; padding: 8px 12px; }
    .toolbar > span { display: none; }
    .toolbar button { padding: 8px 12px; }
    .ds-back { padding: 12px 8px; }
    body > section { overflow-x: auto; } /* wide tables scroll inside, the page stays screen-wide */
  }
  .ds-render section { overflow: visible !important; }
  .toolbar button.ds-open { background: #1f7a4d; }
  .ds-back { position: fixed; inset: 0; z-index: 50; background: rgba(15, 30, 22, .45);
    display: flex; align-items: flex-start; justify-content: center; padding: 40px 12px; overflow-y: auto; }
  .ds-panel { width: 100%; max-width: 640px; background: #fff; border-radius: 12px;
    box-shadow: 0 12px 40px rgba(0,0,0,.25); font-size: 13px; }
  .ds-top { display: flex; align-items: flex-start; gap: 12px; padding: 14px 16px 10px;
    border-bottom: 1px solid #e4ebe7; }
  .ds-top h2 { margin: 0; font-size: 16px; color: #1a3a2a; }
  .ds-top p { margin: 4px 0 0; font-size: 12px; color: #5a6b62; }
  .ds-top .ds-x { margin-left: auto; border: 0; background: none; font-size: 22px; line-height: 1;
    color: #5a6b62; cursor: pointer; padding: 0 4px; }
  .ds-list { padding: 4px 16px 10px; }
  .ds-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 0;
    border-bottom: 1px solid #eef2ef; }
  .ds-row:last-child { border-bottom: 0; }
  .ds-who { flex: 1; min-width: 180px; }
  .ds-who b { display: block; font-size: 13.5px; color: #1a2520; }
  .ds-who span { display: block; font-size: 11.5px; color: #5a6b62; }
  .ds-who .ds-state { color: #1f7a4d; font-weight: 600; }
  .ds-who .ds-state.err { color: #b91c1c; }
  .ds-who .ds-state.wait { color: #b45309; }
  .ds-acts { display: flex; gap: 6px; }
  .ds-acts button { font: inherit; font-size: 12.5px; font-weight: 600; border-radius: 8px;
    padding: 7px 12px; cursor: pointer; border: 1px solid #1f7a4d; background: #fff; color: #1f7a4d; }
  .ds-acts button.ds-pdf { background: #1f7a4d; color: #fff; }
  .ds-acts button:disabled { opacity: .45; cursor: default; }
  .ds-foot { padding: 8px 16px 14px; font-size: 11.5px; color: #5a6b62; }
  .ds-foot button { font: inherit; font-size: 12px; border: 0; background: none; color: #1f7a4d;
    font-weight: 600; cursor: pointer; padding: 0; text-decoration: underline; }
  .ds-render { position: absolute; left: 0; top: 0; background: #fff;
    opacity: 0; pointer-events: none; z-index: -1; }
  .ds-render section { margin: 0 !important; }
  @media print { .ds-back, .ds-render { display: none !important; } }
`

function el(doc, tag, props = {}, children = []) {
  const node = doc.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v
    else if (k === 'text') node.textContent = v
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v)
    else node.setAttribute(k, v)
  }
  for (const c of children) if (c) node.appendChild(c)
  return node
}

function blobBytes(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? b.arrayBuffer().then(resolve, reject) : reject(new Error('Could not draw the page'))),
      'image/jpeg', JPEG_QUALITY)
  })
}

// Where a page may end inside the off-screen copy (px from its top): under
// each table row (not inside a nested table, not a header row), above each
// heading / group block, and above a group's sub-heading row.
function cutPoints(wrap) {
  const top = wrap.getBoundingClientRect().top
  const cuts = []
  const heads = []
  for (const table of wrap.querySelectorAll('table')) {
    const thead = table.tHead
    if (!thead || table.parentElement.closest('td')) continue
    const t = table.getBoundingClientRect()
    const h = thead.getBoundingClientRect()
    heads.push({
      top: t.top - top, bottom: t.bottom - top,
      headTop: h.top - top, headBottom: h.bottom - top, height: h.height,
    })
  }
  for (const tr of wrap.querySelectorAll('tr')) {
    if (tr.closest('thead') || tr.parentElement.closest('td')) continue
    const r = tr.getBoundingClientRect()
    cuts.push(tr.classList.contains('gsub') ? r.top - top : r.bottom - top)
  }
  for (const node of wrap.querySelectorAll('h3, section.dgroup, .sign, p.legend')) {
    cuts.push(node.getBoundingClientRect().top - top)
  }
  return { cuts, heads }
}

/**
 * One dealer's section of the report in `win`, as PDF bytes.
 * @returns {Promise<Uint8Array>}
 */
export async function dealerPdfBytes(win, dealer, { title, dateText, width = REPORT_WIDTH_PX }) {
  const doc = win.document
  const section = [...doc.querySelectorAll('section.dealer')]
    .find((s) => s.getAttribute('data-dealer') === dealer)
  if (!section) throw new Error(`${dealer} is not in this report`)
  const [{ default: html2canvas }, { PDFDocument, StandardFonts, rgb }] = await Promise.all([
    import('html2canvas-pro'), import('pdf-lib'),
  ])

  const wrap = el(doc, 'div', { class: 'ds-render', style: `width:${width}px` })
  const copy = section.cloneNode(true)
  copy.classList.remove('hidden')
  wrap.appendChild(copy)
  doc.body.appendChild(wrap)
  let canvas
  let pages
  let heads
  try {
    if (doc.fonts?.ready) await doc.fonts.ready
    const height = Math.ceil(wrap.getBoundingClientRect().height)
    const points = cutPoints(wrap)
    heads = points.heads
    pages = pageBreaks(height, pageHeightPx(width), points.cuts, heads)
    // ~150 dpi on paper whatever the layout width.
    const scale = Math.min(SCALE * (REPORT_WIDTH_PX / width), Math.sqrt(MAX_CANVAS_PIXELS / (width * height)))
    canvas = await html2canvas(wrap, {
      scale,
      backgroundColor: '#ffffff',
      logging: false,
      useCORS: true,
      scrollX: 0,
      scrollY: 0,
      windowWidth: width + 48,
      onclone: (cloned) => {
        const w = cloned.querySelector('.ds-render')
        if (w) { w.style.opacity = '1'; w.style.zIndex = '0' }
      },
    })
  } finally {
    wrap.remove()
  }

  const pdf = await PDFDocument.create()
  pdf.setTitle(footerText(`${title} — ${dealer}`))
  pdf.setAuthor(COMPANY)
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  const grey = rgb(0.37, 0.42, 0.39)
  const left = footerText(`${COMPANY} · ${title} · ${dealer} · ${dateText}`)
  const ratio = canvas.height / (pages[pages.length - 1][1] || 1) // canvas px per CSS px
  for (let i = 0; i < pages.length; i++) {
    const [a, b] = pages[i]
    const sy = Math.round(a * ratio)
    const sh = Math.max(1, Math.min(canvas.height, Math.round(b * ratio)) - sy)
    // A page that starts inside a table gets that table's header again.
    const head = headAt(heads, a)
    const hy = head ? Math.round(head.headTop * ratio) : 0
    const hh = head ? Math.max(1, Math.round(head.headBottom * ratio) - hy) : 0
    const slice = doc.createElement('canvas')
    slice.width = canvas.width
    slice.height = hh + sh
    const ctx = slice.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, slice.width, slice.height)
    if (head) ctx.drawImage(canvas, 0, hy, canvas.width, hh, 0, 0, canvas.width, hh)
    ctx.drawImage(canvas, 0, sy, canvas.width, sh, 0, hh, canvas.width, sh)
    const img = await pdf.embedJpg(await blobBytes(slice))
    const w = PAGE_W_PT - 2 * MARGIN_PT
    const h = (slice.height / canvas.width) * w
    const page = pdf.addPage([PAGE_W_PT, PAGE_H_PT])
    page.drawImage(img, { x: MARGIN_PT, y: PAGE_H_PT - MARGIN_PT - h, width: w, height: h })
    const right = `Page ${i + 1} of ${pages.length}`
    page.drawText(left, { x: MARGIN_PT, y: MARGIN_PT - 12, size: 8, font, color: grey })
    page.drawText(right, {
      x: PAGE_W_PT - MARGIN_PT - font.widthOfTextAtSize(right, 8), y: MARGIN_PT - 12, size: 8, font, color: grey,
    })
  }
  canvas.width = 0 // free the memory now (phones)
  return pdf.save()
}

/**
 * Add "Send to dealers" to a dealer-wise report written into `win`.
 * @param {Window} win  the print window (its toolbar has a Print button and,
 *                      optionally, the Show picker; each dealer is a
 *                      <section class="dealer" data-dealer="…">)
 * @param {Object} opts { title (e.g. "Payment status"), dateText, width (layout px, default 1047),
 *                        dealers: [{dealer, phone, count (text), lines: [message lines]}],
 *                        picker (CSS selector of the dealer picker; default the toolbar's first select) }
 * @returns {null | ((next: {title?, dealers}) => void)} call it after the report
 *          was redrawn (filters changed): the list is rebuilt, PDFs made from the
 *          old report are thrown away, and the button hides while `dealers` is empty.
 */
export function addDealerSend(win, { title, dateText, width, dealers = [], picker: pickerSel } = {}) {
  const doc = win?.document
  if (!doc || !doc.body) return null
  const toolbar = doc.querySelector('.toolbar')
  if (!toolbar) return null
  doc.head.appendChild(el(doc, 'style', { text: CSS }))
  // Phones: lay the window out at the screen's width so the toolbar (Send,
  // Print) and the dealer list fit on screen; the wide tables scroll sideways.
  // The PDF is always laid out at A4 width, whatever this says.
  if (!doc.querySelector('meta[name="viewport"]')) {
    doc.head.appendChild(el(doc, 'meta', { name: 'viewport', content: 'width=device-width, initial-scale=1' }))
  }

  const probe = (() => {
    try {
      const f = new win.File(['x'], 'x.pdf', { type: 'application/pdf' })
      return !!win.navigator.canShare && win.navigator.canShare({ files: [f] })
    } catch { return false }
  })()
  const pdfLabel = probe ? '2 · Send PDF' : '2 · Download PDF'

  // PDFs are made one at a time (one off-screen copy, less memory on phones)
  // and kept for the window's life.
  let files = new Map()
  let queue = Promise.resolve()
  function makeFile(dealer) {
    if (!files.has(dealer)) {
      const mine = files
      const job = queue.then(async () => {
        const bytes = await dealerPdfBytes(win, dealer, { title, dateText, width })
        return new win.File([bytes], reportFileName(dealer, title), { type: 'application/pdf' })
      })
      queue = job.catch(() => {})
      files.set(dealer, job)
      job.catch(() => mine.delete(dealer))
    }
    return files.get(dealer)
  }

  function download(file) {
    const url = win.URL.createObjectURL(file)
    const a = el(doc, 'a', { href: url, download: file.name })
    doc.body.appendChild(a)
    a.click()
    a.remove()
    win.setTimeout(() => win.URL.revokeObjectURL(url), 10_000)
  }

  const makeRow = (d) => {
    const state = el(doc, 'span', { class: 'ds-state' })
    const setState = (text, cls = '') => { state.textContent = text; state.className = `ds-state ${cls}` }
    const sendable = !!waNumber(d.phone)
    const msgBtn = el(doc, 'button', {
      type: 'button',
      text: '1 · Message',
      title: 'Open the dealer\'s WhatsApp chat with a short summary',
      onclick: () => {
        win.open(`https://wa.me/${waNumber(d.phone)}?text=${encodeURIComponent(dealerMessage({ ...d, title, dateText }))}`,
          '_blank', 'noopener')
        setState('Message opened · now tap 2 for the PDF')
        makeFile(d.dealer).catch(() => {}) // ready by the time they come back
      },
    })
    const pdfBtn = el(doc, 'button', {
      type: 'button',
      class: 'ds-pdf',
      text: pdfLabel,
      title: probe ? 'Share this dealer\'s pages as a PDF: pick their chat in WhatsApp' : 'Save this dealer\'s pages as a PDF',
    })
    pdfBtn.addEventListener('click', async () => {
      const ready = files.has(d.dealer)
      pdfBtn.disabled = true
      if (!ready) setState('Making the PDF…', 'wait')
      try {
        const file = await makeFile(d.dealer)
        if (probe) {
          await win.navigator.share({ files: [file] })
          setState('✓ PDF shared')
        } else {
          download(file)
          setState('✓ PDF downloaded · attach it in their WhatsApp chat')
        }
      } catch (err) {
        if (err?.name === 'AbortError') setState('Share cancelled')
        else if (err?.name === 'NotAllowedError') setState('PDF ready · tap 2 again to share it', 'wait')
        else setState(`Couldn't make the PDF: ${err?.message || err}`, 'err')
      } finally {
        pdfBtn.disabled = false
      }
    })
    if (!sendable) msgBtn.disabled = true
    const who = el(doc, 'div', { class: 'ds-who' }, [
      el(doc, 'b', { text: d.dealer }),
      el(doc, 'span', {
        text: [sendable ? `Mobile ${d.phone}` : 'No mobile — add it in Dropdown Lists → Dealers', d.count]
          .filter(Boolean).join(' · '),
      }),
      state,
    ])
    const row = el(doc, 'div', { class: 'ds-row' }, [who, el(doc, 'div', { class: 'ds-acts' }, [msgBtn, pdfBtn])])
    return { dealer: d.dealer, row }
  }
  let rows = []
  const list = el(doc, 'div', { class: 'ds-list' })
  const heading = el(doc, 'h2')

  const showAll = el(doc, 'button', { type: 'button', text: 'Show every dealer' })
  const foot = el(doc, 'div', { class: 'ds-foot' }, [
    el(doc, 'span', { text: 'Showing the picked dealer only. ' }),
    showAll,
  ])
  const back = el(doc, 'div', { class: 'ds-back', style: 'display:none' })
  const close = () => { back.style.display = 'none' }
  back.appendChild(el(doc, 'div', { class: 'ds-panel', role: 'dialog', 'aria-label': 'Send to dealers' }, [
    el(doc, 'div', { class: 'ds-top' }, [
      el(doc, 'div', {}, [
        heading,
        el(doc, 'p', {
          text: probe
            ? 'Two taps per dealer: 1 opens their WhatsApp chat with a short summary; 2 shares their own pages as a PDF — pick their chat in the share menu. No other dealer\'s customers are in it.'
            : 'Two taps per dealer: 1 opens their WhatsApp chat with a short summary; 2 saves their own pages as a PDF — attach it in that chat. No other dealer\'s customers are in it.',
        }),
      ]),
      el(doc, 'button', { type: 'button', class: 'ds-x', 'aria-label': 'Close', text: '×', onclick: close }),
    ]),
    list,
    foot,
  ]))
  back.addEventListener('click', (e) => { if (e.target === back) close() })
  doc.addEventListener('keydown', (e) => { if (e.key === 'Escape') close() })
  doc.body.appendChild(back)

  const picker = pickerSel ? doc.querySelector(pickerSel) : toolbar.querySelector('select')
  const picked = () => (picker && picker.value) || ''
  let showEveryone = false
  function render() {
    const one = picked()
    const only = !showEveryone && one && rows.length > 1 && rows.some((r) => r.dealer === one)
    for (const r of rows) r.row.style.display = only && r.dealer !== one ? 'none' : ''
    foot.style.display = only ? '' : 'none'
  }
  showAll.addEventListener('click', () => { showEveryone = true; render() })

  const openBtn = el(doc, 'button', {
    type: 'button',
    class: 'ds-open',
    title: 'Send each dealer their own pages on WhatsApp',
    onclick: () => { showEveryone = false; render(); back.style.display = 'flex' },
  })
  const label = () => {
    const one = picked()
    openBtn.textContent = one ? `WhatsApp to ${one}` : 'Send to dealers'
  }
  label()
  picker?.addEventListener('change', label)
  const printBtn = [...toolbar.querySelectorAll('button')].pop()
  toolbar.insertBefore(openBtn, printBtn || null)

  function update(next) {
    if (next.title) title = next.title
    files = new Map() // the report changed: PDFs from before are stale
    rows = (next.dealers || []).map(makeRow)
    list.replaceChildren(...rows.map((r) => r.row))
    heading.textContent = `Send ${title} to dealers`
    openBtn.style.display = rows.length ? '' : 'none'
    if (!rows.length) close()
    label()
    render()
  }
  update({ dealers })
  return update
}
