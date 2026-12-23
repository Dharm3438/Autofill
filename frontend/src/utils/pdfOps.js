// Shared plumbing for pages laid out once as drawing operations and replayed
// into a PDF (pdf-lib) or onto a <canvas> (preview / print), so the two always
// match. Coordinates are PDF points, origin bottom-left, text y = baseline.
// Ops: {op:'rect', x, y, w, h, color, stroke?, lineWidth?}, {op:'line', x1, y1,
// x2, y2, thickness, color}, {op:'text', s, x, y, font:'reg'|'bold', size, color},
// {op:'image', key, x, y, w, h} (key → an image passed to the replay).

export const A4 = { w: 595.28, h: 841.89 }

export async function newPdfDoc() {
  const lib = await import('pdf-lib')
  const pdf = await lib.PDFDocument.create()
  const reg = await pdf.embedFont(lib.StandardFonts.Helvetica)
  const bold = await pdf.embedFont(lib.StandardFonts.HelveticaBold)
  return { lib, pdf, reg, bold }
}

// Fonts used only to measure text (preview / print); never saved.
let measureFonts = null
export function getMeasureFonts() {
  if (!measureFonts) measureFonts = newPdfDoc().catch((err) => { measureFonts = null; throw err })
  return measureFonts
}

// images: {key: embedded pdf-lib image}
export function replayToPdf(lib, page, ops, fonts, images = {}) {
  const color = (c) => lib.rgb(c[0], c[1], c[2])
  for (const o of ops) {
    if (o.op === 'rect') {
      page.drawRectangle({
        x: o.x, y: o.y, width: o.w, height: o.h,
        ...(o.color ? { color: color(o.color) } : {}),
        ...(o.stroke ? { borderColor: color(o.stroke), borderWidth: o.lineWidth || 0.75 } : {}),
      })
    } else if (o.op === 'image') {
      if (images[o.key]) page.drawImage(images[o.key], { x: o.x, y: o.y, width: o.w, height: o.h })
    } else if (o.op === 'line') {
      page.drawLine({ start: { x: o.x1, y: o.y1 }, end: { x: o.x2, y: o.y2 }, thickness: o.thickness, color: color(o.color) })
    } else {
      page.drawText(o.s, { x: o.x, y: o.y, font: fonts[o.font], size: o.size, color: color(o.color) })
    }
  }
}

// images: {key: loaded HTMLImageElement}
export function replayToCanvas(canvas, ops, scale = 2, size = A4, images = {}) {
  canvas.width = Math.round(size.w * scale)
  canvas.height = Math.round(size.h * scale)
  const H = size.h
  const ctx = canvas.getContext('2d')
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, size.w, size.h)
  const css = (c) => `rgb(${c.map((v) => Math.round(v * 255)).join(',')})`
  // Arial / Liberation Sans have Helvetica's widths, so text lands where it does in the PDF.
  const family = 'Helvetica, Arial, "Liberation Sans", sans-serif'
  ctx.textBaseline = 'alphabetic'
  for (const o of ops) {
    if (o.op === 'rect') {
      if (o.color) {
        ctx.fillStyle = css(o.color)
        ctx.fillRect(o.x, H - o.y - o.h, o.w, o.h)
      }
      if (o.stroke) {
        ctx.strokeStyle = css(o.stroke)
        ctx.lineWidth = o.lineWidth || 0.75
        ctx.strokeRect(o.x, H - o.y - o.h, o.w, o.h)
      }
    } else if (o.op === 'image') {
      if (images[o.key]) ctx.drawImage(images[o.key], o.x, H - o.y - o.h, o.w, o.h)
    } else if (o.op === 'line') {
      ctx.strokeStyle = css(o.color)
      ctx.lineWidth = o.thickness
      ctx.beginPath()
      ctx.moveTo(o.x1, H - o.y1)
      ctx.lineTo(o.x2, H - o.y2)
      ctx.stroke()
    } else {
      ctx.fillStyle = css(o.color)
      ctx.font = `${o.font === 'bold' ? 'bold ' : ''}${o.size}px ${family}`
      ctx.fillText(o.s, o.x, H - o.y)
    }
  }
}

// Text helpers bound to a pair of measured fonts, pushing into `ops`.
export function textTools(ops, reg, bold) {
  // The standard PDF fonts can't draw every character (Devanagari, ₹): drop
  // what they can't instead of failing the whole PDF.
  const supported = new Set(reg.getCharacterSet())
  const clean = (s) => Array.from(String(s ?? '')).filter((c) => supported.has(c.codePointAt(0))).join('')
  const fontOf = (name) => (name === 'bold' ? bold : reg)
  const widthOf = (s, font = 'reg', size = 10) => fontOf(font).widthOfTextAtSize(clean(s), size)
  const text = (s, x, y, { font = 'reg', size = 10, color = [0.1, 0.1, 0.1] } = {}) =>
    ops.push({ op: 'text', s: clean(s), x, y, font, size, color })
  const centered = (s, cx, y, opts = {}) => text(s, cx - widthOf(s, opts.font, opts.size) / 2, y, opts)
  const right = (s, rx, y, opts = {}) => text(s, rx - widthOf(s, opts.font, opts.size), y, opts)
  const fitSize = (s, font, max, min, width) => {
    const w = widthOf(s, font, max)
    return w <= width ? max : Math.max(min, (max * width) / w)
  }
  // Wrap runs of [{s, font}] into lines no wider than maxWidth. Each line is a
  // list of runs; words keep their run's font (for bold names inside a sentence).
  function wrapRuns(runs, size, maxWidth) {
    const words = []
    for (const r of runs) {
      for (const w of clean(r.s).split(/\s+/).filter(Boolean)) words.push({ s: w, font: r.font || 'reg' })
    }
    const lines = []
    let line = []
    let width = 0
    const space = widthOf(' ', 'reg', size)
    for (const w of words) {
      const ww = widthOf(w.s, w.font, size)
      if (line.length && width + space + ww > maxWidth) {
        lines.push(line)
        line = []
        width = 0
      }
      width += (line.length ? space : 0) + ww
      line.push(w)
    }
    if (line.length) lines.push(line)
    return lines
  }
  // Draws wrapped runs; `justify` spreads every line but the last to the full width.
  function paragraph(runs, x, y, { size = 10.5, maxWidth, leading = 1.5, color, justify = true } = {}) {
    const lines = wrapRuns(runs, size, maxWidth)
    const space = widthOf(' ', 'reg', size)
    lines.forEach((line, i) => {
      const wordsW = line.reduce((a, w) => a + widthOf(w.s, w.font, size), 0)
      const gap = justify && i < lines.length - 1 && line.length > 1
        ? (maxWidth - wordsW) / (line.length - 1)
        : space
      let cx = x
      for (const w of line) {
        text(w.s, cx, y, { font: w.font, size, color })
        cx += widthOf(w.s, w.font, size) + gap
      }
      y -= size * leading
    })
    return y
  }
  return { clean, widthOf, text, centered, right, fitSize, wrapRuns, paragraph }
}

// How a list of serial numbers is set out so that none runs into the next one:
// {cols, rows, size}. Makers' serials differ a lot in length (12 to 20+
// letters), so the widest one is measured: up to 3 columns, fewer when they
// don't fit at full size, and a smaller font only when fewer columns would need
// more than `maxRows` rows. `room(cols)` = the width a serial has in its column;
// `sizeFor(rows)` = the font size wanted with that many rows.
export function serialGrid(t, serials, { room, sizeFor, maxRows }) {
  const n = serials.length
  if (!n) return { cols: 1, rows: 1, size: sizeFor(1) }
  const order = n === 4 ? [2, 3, 1] : [3, 2, 1].filter((c) => c <= n)
  const options = order.map((cols) => {
    const rows = Math.ceil(n / cols)
    const wanted = sizeFor(rows)
    const widest = Math.max(...serials.map((s) => t.widthOf(s, 'bold', wanted)))
    return { cols, rows, size: Math.min(wanted, (wanted * room(cols)) / widest) }
  })
  const fitting = options.filter((o) => o.rows <= maxRows)
  // The biggest font wins; the same size keeps the first (preferred) one.
  return (fitting.length ? fitting : options.slice(0, 1)).reduce((best, o) => (o.size > best.size + 0.01 ? o : best))
}

// An image file (a bundled asset URL) as bytes for pdf-lib and as an <img>
// for the canvas, each loaded once.
const imageCache = new Map()
export function loadImage(url) {
  if (!imageCache.has(url)) {
    const p = (async () => {
      const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer())
      const el = await new Promise((resolve, reject) => {
        const img = new Image()
        img.onload = () => resolve(img)
        img.onerror = reject
        img.src = url
      })
      return { bytes, el }
    })()
    p.catch(() => imageCache.delete(url))
    imageCache.set(url, p)
  }
  return imageCache.get(url)
}
