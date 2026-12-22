// A photo of a signature → a clean picture for the documents: turned upright,
// the blank paper around the ink cut off, near-white paper made white. The ink
// itself is never changed. Same rules as the signing page's uploaded signature
// (signatureAsUploaded in public/signing.html): change both.

const MAX_W = 480   // ~430 dpi in the documents' 90 × 40 pt box
const MAX_H = 240
const PAPER_GAP = 30
const WORK_MAX = 1600   // enough detail to find the ink; keeps phones quick

// A picture file → a canvas (upright, on white). Throws when it isn't a picture.
export async function loadPicture(file) {
  const src = await createImageBitmap(file, { imageOrientation: 'from-image' })
  const scale = Math.min(1, WORK_MAX / Math.max(src.width, src.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(src.width * scale))
  canvas.height = Math.max(1, Math.round(src.height * scale))
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(src, 0, 0, canvas.width, canvas.height)
  return canvas
}

// The picture turned a quarter to the right.
export function rotatePicture(canvas) {
  const out = document.createElement('canvas')
  out.width = canvas.height
  out.height = canvas.width
  const ctx = out.getContext('2d')
  ctx.translate(out.width, 0)
  ctx.rotate(Math.PI / 2)
  ctx.drawImage(canvas, 0, 0)
  return out
}

function otsu(hist, total) {
  let sum = 0
  for (let i = 0; i < 256; i++) sum += i * hist[i]
  let sumB = 0, wB = 0, best = 0, threshold = 127
  for (let i = 0; i < 256; i++) {
    wB += hist[i]
    if (wB === 0) continue
    const wF = total - wB
    if (wF === 0) break
    sumB += i * hist[i]
    const diff = sumB / wB - (sum - sumB) / wF
    const between = wB * wF * diff * diff
    if (between > best) { best = between; threshold = i }
  }
  return threshold
}

// Where the ink is (clearly darker than the paper), ignoring stray specks;
// null when there is none.
function inkBounds({ data, width: W, height: H }) {
  const hist = new Array(256).fill(0)
  const gray = new Uint8Array(W * H)
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const g = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) | 0
    gray[p] = g
    hist[g]++
  }
  let paper = 255, best = -1
  for (let i = 128; i < 256; i++) if (hist[i] > best) { best = hist[i]; paper = i }
  const cut = Math.min(otsu(hist, W * H), paper - 60)
  if (cut <= 0) return null
  const cols = new Uint32Array(W), rows = new Uint32Array(H)
  let n = 0
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) if (gray[y * W + x] < cut) { cols[x]++; rows[y]++; n++ }
  }
  if (n < 20) return null
  const span = (counts) => {
    const skip = n * 0.001
    let a = 0, acc = 0
    while (a < counts.length - 1 && acc + counts[a] <= skip) acc += counts[a++]
    let b = counts.length - 1
    acc = 0
    while (b > a && acc + counts[b] <= skip) acc += counts[b--]
    return [a, b]
  }
  const [x0, x1] = span(cols), [y0, y1] = span(rows)
  const pad = Math.round(0.04 * Math.max(x1 - x0 + 1, y1 - y0 + 1))
  const x = Math.max(0, x0 - pad), y = Math.max(0, y0 - pad)
  return { x, y, w: Math.min(W, x1 + 1 + pad) - x, h: Math.min(H, y1 + 1 + pad) - y, paper }
}

// The signature inside `box` ({x, y, w, h} in canvas pixels; none = the whole
// picture) as a data URL, or null when there is no ink there.
export function cleanSignature(canvas, box = null) {
  const b = box || { x: 0, y: 0, w: canvas.width, h: canvas.height }
  const bx = Math.max(0, Math.round(b.x)), by = Math.max(0, Math.round(b.y))
  const bw = Math.min(canvas.width - bx, Math.round(b.w)), bh = Math.min(canvas.height - by, Math.round(b.h))
  if (bw < 5 || bh < 5) return null
  const r = inkBounds(canvas.getContext('2d').getImageData(bx, by, bw, bh))
  if (!r) return null
  const scale = Math.min(1, MAX_W / r.w, MAX_H / r.h)
  const out = document.createElement('canvas')
  out.width = Math.max(1, Math.round(r.w * scale))
  out.height = Math.max(1, Math.round(r.h * scale))
  const ctx = out.getContext('2d')
  ctx.imageSmoothingQuality = 'high'
  ctx.drawImage(canvas, bx + r.x, by + r.y, r.w, r.h, 0, 0, out.width, out.height)
  const img = ctx.getImageData(0, 0, out.width, out.height), d = img.data
  for (let i = 0; i < d.length; i += 4) {
    if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] >= r.paper - PAPER_GAP) d[i] = d[i + 1] = d[i + 2] = 255
  }
  ctx.putImageData(img, 0, 0)
  return out.toDataURL('image/png')
}
