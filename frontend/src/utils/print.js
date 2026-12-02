// Printing pages drawn in the browser (payment receipts, quotations) on A4.
//
// Each page is a canvas turned into a PNG and placed in a print-only block;
// the page's own print rules hide everything else and the browser's print
// dialog does the rest (a printer or "Save as PDF"). This is the one way that
// works on Windows/Android Chrome and iPhone Safari alike: printing a hidden
// iframe or a PDF blob fails on phones. Nothing goes through the server.

const ROOT_ID = 'print-root'
const STYLE_ID = 'print-root-style'

// @page margin 0 keeps the browser's own header/footer (URL, date) off the
// paper; the block pads itself instead, since most printers can't print to
// the edge. Heights stay a little under 297 mm so nothing spills onto a
// blank second page.
const CSS = `
@media screen { #${ROOT_ID} { display: none !important; } }
@media print {
  @page { size: A4 portrait; margin: 0; }
  html, body { margin: 0 !important; padding: 0 !important; background: #fff !important; }
  body > *:not(#${ROOT_ID}) { display: none !important; }
  #${ROOT_ID} { display: block !important; }
  #${ROOT_ID} .sheet { width: 210mm; height: 296mm; overflow: hidden; box-sizing: border-box; }
  #${ROOT_ID} .sheet.halves { padding: 8mm; }
  #${ROOT_ID} img { display: block; }
  #${ROOT_ID} .full img { width: 210mm; height: 296mm; object-fit: contain; }
  #${ROOT_ID} .half img { width: 194mm; height: 138mm; }
  #${ROOT_ID} .cut { height: 3mm; display: flex; align-items: center; gap: 2mm;
    font: 8pt sans-serif; color: #888; }
  #${ROOT_ID} .cut::before, #${ROOT_ID} .cut::after { content: ''; flex: 1; border-top: 0.3mm dashed #999; }
  * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
}`

let urls = []

function canvasBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Could not draw the page'))), 'image/png')
  })
}

// Prints canvases on one A4 sheet. layout 'full': one canvas fills the page
// (it must have A4's proportions). layout 'halves': two canvases one above the
// other (each 194 × 138 mm) with a dashed cut line between them.
// `title` becomes the file name when the user picks "Save as PDF".
export async function printCanvases(canvases, { layout = 'full', title } = {}) {
  if (!document.getElementById(STYLE_ID)) {
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    document.head.appendChild(style)
  }
  document.getElementById(ROOT_ID)?.remove()
  urls.forEach((u) => URL.revokeObjectURL(u))
  urls = (await Promise.all(canvases.map(canvasBlob))).map((b) => URL.createObjectURL(b))

  const root = document.createElement('div')
  root.id = ROOT_ID
  const sheet = document.createElement('div')
  sheet.className = `sheet ${layout}`
  const imgs = urls.map((src) => {
    const box = document.createElement('div')
    box.className = layout === 'halves' ? 'half' : 'full'
    const img = document.createElement('img')
    img.src = src
    img.alt = ''
    box.appendChild(img)
    return box
  })
  imgs.forEach((box, i) => {
    if (i > 0 && layout === 'halves') {
      const cut = document.createElement('div')
      cut.className = 'cut'
      cut.textContent = '✂'
      sheet.appendChild(cut)
    }
    sheet.appendChild(box)
  })
  root.appendChild(sheet)
  document.body.appendChild(root)
  // The images must be decoded before the dialog takes its snapshot.
  await Promise.all([...root.querySelectorAll('img')].map((img) => img.decode().catch(() => {})))

  const oldTitle = document.title
  if (title) document.title = title
  const restore = () => { document.title = oldTitle; window.removeEventListener('afterprint', restore) }
  window.addEventListener('afterprint', restore)
  // The block stays (hidden on screen) until the next print: on phones the
  // dialog may still be reading it after print() returns.
  window.print()
}
