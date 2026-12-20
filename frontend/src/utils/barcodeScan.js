// Read barcodes and QR codes from the live camera. Android Chrome has a
// built-in reader (BarcodeDetector); iPhones and others use zxing-wasm, loaded
// only when needed and served from our own site (no CDN). Both read QR,
// Code-128, Code-39, Data Matrix and EAN, so the worker never picks a type.

const NATIVE_FORMATS = ['qr_code', 'code_128', 'code_39', 'code_93', 'data_matrix', 'ean_13', 'ean_8', 'itf', 'codabar', 'upc_a']
const ZXING_FORMATS = ['QRCode', 'Code128', 'Code39', 'Code93', 'DataMatrix', 'EAN13', 'EAN8', 'ITF', 'Codabar', 'UPCA']

let readerPromise = null

async function nativeReader() {
  if (typeof window === 'undefined' || !('BarcodeDetector' in window)) return null
  try {
    const supported = await window.BarcodeDetector.getSupportedFormats()
    const formats = NATIVE_FORMATS.filter((f) => supported.includes(f))
    if (!formats.includes('qr_code') || !formats.includes('code_128')) return null
    const detector = new window.BarcodeDetector({ formats })
    return async (source) => {
      const found = await detector.detect(source)
      return found.map((b) => ({ text: b.rawValue, format: b.format }))
    }
  } catch {
    return null
  }
}

async function zxingReader() {
  const [{ prepareZXingModule, readBarcodes }, { default: wasmUrl }] = await Promise.all([
    import('zxing-wasm/reader'),
    import('zxing-wasm/reader/zxing_reader.wasm?url'),
  ])
  prepareZXingModule({
    overrides: { locateFile: (path, prefix) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) },
  })
  const canvas = document.createElement('canvas')
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  // `source`: the live video, a copied frame or a still photo (a canvas).
  return async (source) => {
    const w = source.videoWidth || source.width
    const h = source.videoHeight || source.height
    if (!w || !h) return []
    // Scan at most ~1280 px wide: enough for thin bars, quick on a phone.
    const scale = Math.min(1, 1280 / Math.max(w, h))
    canvas.width = Math.round(w * scale)
    canvas.height = Math.round(h * scale)
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
    const results = await readBarcodes(ctx.getImageData(0, 0, canvas.width, canvas.height), {
      formats: ZXING_FORMATS, tryHarder: true, maxNumberOfSymbols: 4,
    })
    return results.filter((r) => r.isValid).map((r) => ({ text: r.text, format: r.format }))
  }
}

// A function (video or canvas) → [{text, format}]. Reused for the whole visit.
export function getBarcodeReader() {
  if (!readerPromise) {
    readerPromise = (async () => (await nativeReader()) || (await zxingReader()))()
    readerPromise.catch(() => { readerPromise = null })
  }
  return readerPromise
}

// Same cleaning as the server (services/site_capture.clean_serial): codes end
// with a stray line break; spaces dropped; upper case.
export function cleanSerial(value) {
  // Drop control characters (char codes below 32, and 127) and spaces.
  const printable = Array.from(String(value || '')).filter((ch) => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 127).join('')
  return printable.replace(/\s+/g, '').toUpperCase()
}

const SERIAL_RE = /^[A-Z0-9][A-Z0-9/-]{4,29}$/

export function serialProblem(value) {
  if (!value) return 'Serial number is empty'
  if (!SERIAL_RE.test(value)) return `“${value}” doesn't look like a serial number`
  return null
}

// The make's usual shape, learned by the server from earlier customers
// ({length, prefix}); a warning, never a refusal.
export function shapeWarning(value, shape) {
  if (!shape || !value) return null
  if (value.length !== shape.length || (shape.prefix && !value.startsWith(shape.prefix))) {
    return `Other serials of this make ${shape.prefix ? `start with ${shape.prefix}, ` : ''}${shape.length} characters long`
  }
  return null
}
