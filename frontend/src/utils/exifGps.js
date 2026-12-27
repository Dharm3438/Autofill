// Reads the GPS position and the "taken" time from a JPEG's EXIF block (GPS
// camera apps write both). Used for an installation photo picked from the
// gallery when the phone had no location: the photo already carries its own
// stamp, and this gives the office its coordinates and date when the file has
// them. Must run on the original file: shrinking the photo drops EXIF.

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 }

function ifdEntries(view, start, little, tiff) {
  if (start + 2 > view.byteLength) return {}
  const n = view.getUint16(start, little)
  const out = {}
  for (let i = 0; i < n; i++) {
    const at = start + 2 + i * 12
    if (at + 12 > view.byteLength) break
    const tag = view.getUint16(at, little)
    const type = view.getUint16(at + 2, little)
    const count = view.getUint32(at + 4, little)
    const size = (TYPE_SIZE[type] || 1) * count
    const ptr = size > 4 ? tiff + view.getUint32(at + 8, little) : at + 8
    out[tag] = { type, count, ptr }
  }
  return out
}

function ascii(view, e) {
  let s = ''
  for (let i = 0; i < e.count && e.ptr + i < view.byteLength; i++) {
    const c = view.getUint8(e.ptr + i)
    if (!c) break
    s += String.fromCharCode(c)
  }
  return s
}

function rationals(view, e, little) {
  const out = []
  for (let i = 0; i < e.count; i++) {
    const p = e.ptr + i * 8
    if (p + 8 > view.byteLength) break
    const den = view.getUint32(p + 4, little)
    out.push(den ? view.getUint32(p, little) / den : 0)
  }
  return out
}

function degrees(view, e, ref, little) {
  if (!e) return null
  const [d = 0, m = 0, s = 0] = rationals(view, e, little)
  const v = d + m / 60 + s / 3600
  return /[SW]/i.test(ref) ? -v : v
}

// {lat, lng, taken_at (ISO, India time assumed), make, model} — any part may be missing.
export async function readExifGps(file) {
  try {
    const buf = await file.slice(0, 256 * 1024).arrayBuffer()
    const view = new DataView(buf)
    if (view.getUint16(0) !== 0xffd8) return {}
    let off = 2
    while (off + 4 < view.byteLength) {
      const marker = view.getUint16(off)
      const len = view.getUint16(off + 2)
      if (marker === 0xffe1 && view.getUint32(off + 4) === 0x45786966) {   // "Exif"
        const tiff = off + 10
        const little = view.getUint16(tiff) === 0x4949
        const ifd0 = ifdEntries(view, tiff + view.getUint32(tiff + 4, little), little, tiff)
        const out = {}
        if (ifd0[0x010f]) out.make = ascii(view, ifd0[0x010f]).trim()
        if (ifd0[0x0110]) out.model = ascii(view, ifd0[0x0110]).trim()
        const exifPtr = ifd0[0x8769]
        if (exifPtr) {
          const exif = ifdEntries(view, tiff + view.getUint32(exifPtr.ptr, little), little, tiff)
          const when = exif[0x9003] ? ascii(view, exif[0x9003]) : ifd0[0x0132] ? ascii(view, ifd0[0x0132]) : ''
          const m = when.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/)
          if (m) out.taken_at = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+05:30`
        }
        const gpsPtr = ifd0[0x8825]
        if (gpsPtr) {
          const gps = ifdEntries(view, tiff + view.getUint32(gpsPtr.ptr, little), little, tiff)
          const latRef = gps[1] ? ascii(view, gps[1]) : 'N'
          const lngRef = gps[3] ? ascii(view, gps[3]) : 'E'
          const lat = degrees(view, gps[2], latRef, little)
          const lng = degrees(view, gps[4], lngRef, little)
          if (lat != null && lng != null && (lat || lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
            out.lat = lat
            out.lng = lng
          }
        }
        return out
      }
      if ((marker & 0xff00) !== 0xff00 || marker === 0xffda) break
      off += 2 + len
    }
  } catch { /* not a JPEG we can read */ }
  return {}
}
