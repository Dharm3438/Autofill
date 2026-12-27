// Write the place and time of a photo inside its JPEG (EXIF), as a phone's
// camera does: a photo drawn on a canvas has none. Only what is true goes in:
// the measured location, when it was taken, the phone's make / model when its
// own file named them, and our own page as the software.

const SOFTWARE = 'Rajlaxmi Agency Geotag Camera'
const ASCII = 2
const LONG = 4
const RATIONAL = 5
const BYTE = 1

const ascii = (text) => [ASCII, [...`${text}\0`].map((ch) => (ch.charCodeAt(0) < 128 ? ch.charCodeAt(0) : 63))]
const rationals = (list) => [RATIONAL, list]   // [[num, den], …]
const SIZE = { [BYTE]: 1, [ASCII]: 1, [LONG]: 4, [RATIONAL]: 8 }

function dms(value) {
  const v = Math.abs(value)
  const d = Math.floor(v)
  const m = Math.floor((v - d) * 60)
  return [[d, 1], [m, 1], [Math.round(((v - d) * 60 - m) * 60 * 10000), 10000]]
}

// One directory (tags in order) at `offset` of the TIFF block, its long values after it.
function ifd(tags, offset) {
  const out = new Uint8Array(2 + tags.length * 12 + 4 + tags.reduce((n, [, [type, v]]) => n + v.length * SIZE[type] + 1, 0))
  const view = new DataView(out.buffer)
  view.setUint16(0, tags.length)
  let end = 2 + tags.length * 12 + 4
  tags.forEach(([tag, [type, values]], i) => {
    const at = 2 + i * 12
    view.setUint16(at, tag)
    view.setUint16(at + 2, type)
    view.setUint32(at + 4, values.length)
    const bytes = values.length * SIZE[type]
    let p = at + 8
    if (bytes > 4) { p = end; view.setUint32(at + 8, offset + end); end += bytes + (bytes % 2) }
    for (const v of values) {
      if (type === RATIONAL) { view.setUint32(p, v[0]); view.setUint32(p + 4, v[1]) }
      else if (type === LONG) view.setUint32(p, v)
      else view.setUint8(p, v)
      p += SIZE[type]
    }
  })
  return out.subarray(0, end)
}

// geo = {lat, lng, accuracy, taken_at (ISO)}; camera = {make, model}. A JPEG blob back.
export async function writeExif(jpeg, geo, camera) {
  const src = new Uint8Array(await jpeg.arrayBuffer())
  if (src[0] !== 0xff || src[1] !== 0xd8) return jpeg
  const ms = Date.parse(geo.taken_at)
  const utc = Number.isNaN(ms) ? null : new Date(ms)
  const local = utc && new Date(ms + 330 * 60000).toISOString().slice(0, 19).replace('T', ' ').replace(/^(\d+)-(\d+)-/, '$1:$2:')

  const main = (exifAt, gpsAt) => [
    ...(camera?.make ? [[0x010f, ascii(camera.make)]] : []),
    ...(camera?.model ? [[0x0110, ascii(camera.model)]] : []),
    [0x0131, ascii(SOFTWARE)],
    ...(local ? [[0x0132, ascii(local)]] : []),
    [0x8769, [LONG, [exifAt]]],
    [0x8825, [LONG, [gpsAt]]],
  ]
  const exifTags = local ? [[0x9003, ascii(local)], [0x9004, ascii(local)], [0x9011, ascii('+05:30')], [0x9012, ascii('+05:30')]] : []
  const gpsTags = [
    [0, [BYTE, [2, 3, 0, 0]]],
    [1, ascii(geo.lat < 0 ? 'S' : 'N')], [2, rationals(dms(geo.lat))],
    [3, ascii(geo.lng < 0 ? 'W' : 'E')], [4, rationals(dms(geo.lng))],
    ...(utc ? [[7, rationals([[utc.getUTCHours(), 1], [utc.getUTCMinutes(), 1], [utc.getUTCSeconds(), 1]])]] : []),
    [0x12, ascii('WGS-84')],
    ...(utc ? [[0x1d, ascii(utc.toISOString().slice(0, 10).replace(/-/g, ':'))]] : []),
    ...(geo.accuracy ? [[0x1f, rationals([[Math.round(geo.accuracy * 10), 10]])]] : []),
  ]
  const exifAt = 8 + ifd(main(0, 0), 8).length
  const exif = ifd(exifTags, exifAt)
  const gpsAt = exifAt + exif.length
  const parts = [ifd(main(exifAt, gpsAt), 8), exif, ifd(gpsTags, gpsAt)]
  const tiff = 8 + parts.reduce((n, p) => n + p.length, 0)
  const head = new Uint8Array(4 + 6 + 8)
  const view = new DataView(head.buffer)
  view.setUint16(0, 0xffe1)
  view.setUint16(2, 2 + 6 + tiff)
  head.set([0x45, 0x78, 0x69, 0x66, 0, 0, 0x4d, 0x4d, 0, 42, 0, 0, 0, 8], 4)   // "Exif", big-endian TIFF
  return new Blob([src.subarray(0, 2), head, ...parts, src.subarray(2)], { type: 'image/jpeg' })
}
