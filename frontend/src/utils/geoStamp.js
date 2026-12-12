// Geo-tagged customer installation photo (site link, Panels part). Like a "GPS
// map camera" app, drawn in the browser on the photo itself: a dark strip at
// the bottom with a small street map + pin, the place and address, latitude /
// longitude, date and time (IST) and the customer's name.
//
//   startLocating()   GPS starts when the camera opens, so a fix is ready by
//                     the time the photo is taken (fix() waits a little more).
//   placeOf()         address from OpenStreetMap's Nominatim (free, no key).
//   mapOf()           a small map from OpenStreetMap tiles (free, no key;
//                     "© OpenStreetMap" is printed on it, as their terms ask).
//   stampPhoto()      draws it all and returns the JPEG.
//
// Rooftops often have no signal: the photo is then stamped with what the
// phone knows (lat / long, time) and `geo.pending` is set; the page stamps it
// again from the raw photo, with the address and map, before it uploads.

const TILE = 256
const ZOOM = 17
const MAX_PX = 1600
const MAX_BYTES = 300 * 1024
const TZ = 'Asia/Kolkata'

// ── location ─────────────────────────────────────────────────────────────────

function why(e) {
  if (e?.code === 1) return 'Location permission refused'
  if (e?.code === 3) return 'Location took too long'
  return 'Location not available (turn on GPS)'
}

export function startLocating() {
  let best = null
  let error = navigator.geolocation ? null : 'This phone gives no location'
  let id = null
  const waiters = []
  const wake = () => waiters.splice(0).forEach((w) => w())
  if (navigator.geolocation) {
    id = navigator.geolocation.watchPosition(
      (p) => {
        const fix = { lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, at: p.timestamp || Date.now() }
        // Keep the most accurate fix, unless it has gone stale.
        if (!best || fix.accuracy <= best.accuracy || fix.at - best.at > 20000) best = fix
        error = null
        wake()
      },
      (e) => { error = why(e); if (e?.code === 1) wake() },
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 },
    )
  }
  return {
    // The best fix so far, waiting up to waitMs for a first one.
    async fix(waitMs = 12000) {
      if (!best && id != null && !/permission/i.test(error || '')) {
        await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, waitMs) })
      }
      return best ? { ...best } : { error: error || 'Location not available (turn on GPS)' }
    },
    stop() {
      if (id != null) navigator.geolocation.clearWatch(id)
      id = null
    },
  }
}

async function withTimeout(ms, fn) {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), ms)
  try {
    return await fn(ctl.signal)
  } finally {
    clearTimeout(t)
  }
}

export async function placeOf(lat, lng, timeoutMs = 8000) {
  try {
    return await withTimeout(timeoutMs, async (signal) => {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1&accept-language=en`
      const r = await fetch(url, { signal })
      if (!r.ok) return null
      const j = await r.json()
      const a = j.address || {}
      const town = a.village || a.town || a.city || a.hamlet || a.suburb || a.municipality || a.county
      return {
        place: [town, a.state, a.country].filter(Boolean).join(', '),
        address: j.display_name || '',
        postcode: a.postcode || '',
      }
    })
  } catch {
    return null
  }
}

// ── map ──────────────────────────────────────────────────────────────────────

function tilePoint(lat, lng, z) {
  const n = 2 ** z
  const r = (lat * Math.PI) / 180
  return {
    x: ((lng + 180) / 360) * n * TILE,
    y: ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n * TILE,
  }
}

function loadImage(src, timeoutMs) {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.crossOrigin = 'anonymous'   // else the canvas can't be saved
    const t = setTimeout(() => { img.src = ''; reject(new Error('timeout')) }, timeoutMs)
    img.onload = () => { clearTimeout(t); resolve(img) }
    img.onerror = () => { clearTimeout(t); reject(new Error('tile')) }
    img.src = src
  })
}

function drawPin(g, x, y, r) {
  g.save()
  g.fillStyle = '#e53935'
  g.strokeStyle = '#ffffff'
  g.lineWidth = Math.max(2, r / 4)
  g.beginPath()
  g.moveTo(x, y)
  g.bezierCurveTo(x - r * 1.2, y - r * 1.4, x - r, y - r * 2.6, x, y - r * 2.6)
  g.bezierCurveTo(x + r, y - r * 2.6, x + r * 1.2, y - r * 1.4, x, y)
  g.fill()
  g.stroke()
  g.fillStyle = '#ffffff'
  g.beginPath()
  g.arc(x, y - r * 1.75, r * 0.38, 0, Math.PI * 2)
  g.fill()
  g.restore()
}

// A square street map centred on the point, or null (no signal / blocked).
export async function mapOf(lat, lng, size = 384, timeoutMs = 8000) {
  const p = tilePoint(lat, lng, ZOOM)
  const left = p.x - size / 2
  const top = p.y - size / 2
  const c = document.createElement('canvas')
  c.width = c.height = size
  const g = c.getContext('2d')
  g.fillStyle = '#e5e3df'
  g.fillRect(0, 0, size, size)
  const jobs = []
  for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + size - 1) / TILE); tx++) {
    for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + size - 1) / TILE); ty++) {
      jobs.push(loadImage(`https://tile.openstreetmap.org/${ZOOM}/${tx}/${ty}.png`, timeoutMs)
        .then((img) => g.drawImage(img, tx * TILE - left, ty * TILE - top)))
    }
  }
  try {
    await Promise.all(jobs)
  } catch {
    return null
  }
  drawPin(g, size / 2, size / 2, size / 14)
  const fs = Math.round(size / 18)
  g.font = `${fs}px sans-serif`
  const text = '© OpenStreetMap'
  const w = g.measureText(text).width
  g.fillStyle = 'rgba(255,255,255,0.8)'
  g.fillRect(size - w - fs * 0.6, size - fs * 1.4, w + fs * 0.6, fs * 1.4)
  g.fillStyle = '#333'
  g.fillText(text, size - w - fs * 0.3, size - fs * 0.4)
  return c
}

// ── the stamp ────────────────────────────────────────────────────────────────

export function stampTime(ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]))
  return `${parts.weekday}, ${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute} ${(parts.dayPeriod || '').toUpperCase()} GMT +05:30`
}

function wrap(g, text, width, maxLines) {
  const words = String(text || '').split(/\s+/).filter(Boolean)
  const lines = []
  let line = ''
  for (const w of words) {
    const next = line ? `${line} ${w}` : w
    if (g.measureText(next).width <= width || !line) line = next
    else { lines.push(line); line = w }
  }
  if (line) lines.push(line)
  if (lines.length > maxLines) {
    const kept = lines.slice(0, maxLines)
    let last = kept[maxLines - 1]
    while (last && g.measureText(`${last}…`).width > width) last = last.slice(0, -1)
    kept[maxLines - 1] = `${last}…`
    return kept
  }
  return lines
}

function fitOne(g, text, width) {
  return wrap(g, text, width, 1)[0] || ''
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath()
  g.moveTo(x + r, y)
  g.arcTo(x + w, y, x + w, y + h, r)
  g.arcTo(x + w, y + h, x, y + h, r)
  g.arcTo(x, y + h, x, y, r)
  g.arcTo(x, y, x + w, y, r)
  g.closePath()
}

async function loadPhoto(blob) {
  const url = URL.createObjectURL(blob)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    return img
  } finally {
    URL.revokeObjectURL(url)
  }
}

async function toJpeg(canvas) {
  let c = canvas
  let blob = null
  for (let round = 0; round < 5; round++) {
    for (const q of [0.82, 0.72, 0.62]) {
      blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', q))
      if (blob && blob.size <= MAX_BYTES) return blob
    }
    const s = document.createElement('canvas')
    s.width = Math.round(c.width * 0.85)
    s.height = Math.round(c.height * 0.85)
    s.getContext('2d').drawImage(c, 0, 0, s.width, s.height)
    c = s
  }
  return blob
}

// photo: the raw JPEG/File. geo: {lat, lng, accuracy, error}. place: from
// placeOf (or null). map: from mapOf (or null). takenAt: ms. footer: an
// extra last line (the customer).
export async function stampPhoto(photo, { geo, place, map, takenAt, footer }) {
  const img = await loadPhoto(photo)
  const k = Math.min(1, MAX_PX / Math.max(img.naturalWidth, img.naturalHeight))
  const W = Math.round(img.naturalWidth * k)
  const H = Math.round(img.naturalHeight * k)
  const c = document.createElement('canvas')
  c.width = W
  c.height = H
  const g = c.getContext('2d')
  g.drawImage(img, 0, 0, W, H)

  const u = Math.min(W, H) / 100
  const m = 1.6 * u
  const pad = 1.6 * u
  const mapSize = Math.round(24 * u)
  const titleFs = Math.round(3.6 * u)
  const fs = Math.round(2.5 * u)
  const gap = 1.35
  const textX = m + pad + mapSize + pad
  const textW = W - textX - m - pad

  const has = geo && geo.lat != null
  g.font = `bold ${titleFs}px sans-serif`
  const title = fitOne(g, has ? (place?.place || 'Location') : 'Location not available', textW)
  g.font = `${fs}px sans-serif`
  const lines = []
  if (has) {
    if (place?.address) lines.push(...wrap(g, place.address, textW, 2))
    const acc = geo.accuracy != null ? `  (±${Math.round(geo.accuracy)} m)` : ''
    lines.push(fitOne(g, `Lat ${geo.lat.toFixed(6)}°  Long ${geo.lng.toFixed(6)}°${acc}`, textW))
  } else {
    lines.push(fitOne(g, geo?.error || 'GPS was off', textW))
  }
  lines.push(fitOne(g, stampTime(takenAt), textW))
  if (footer) lines.push(fitOne(g, footer, textW))

  const textH = titleFs * gap + lines.length * fs * gap
  const boxH = Math.max(mapSize, textH) + 2 * pad
  const boxY = H - m - boxH

  // the strip
  g.fillStyle = 'rgba(0,0,0,0.58)'
  roundRect(g, m, boxY, W - 2 * m, boxH, 1.4 * u)
  g.fill()

  // badge above it, right
  const badgeFs = Math.round(2.1 * u)
  g.font = `${badgeFs}px sans-serif`
  const badge = 'Geo-tagged · Rajlaxmi Agency'
  const bw = g.measureText(badge).width + badgeFs * 2.4
  const bh = badgeFs * 1.8
  g.fillStyle = 'rgba(0,0,0,0.58)'
  roundRect(g, W - m - bw, boxY - bh - 0.6 * u, bw, bh, 0.8 * u)
  g.fill()
  drawPin(g, W - m - bw + badgeFs * 0.9, boxY - 0.6 * u - bh * 0.22, badgeFs * 0.32)
  g.fillStyle = '#fff'
  g.textBaseline = 'middle'
  g.fillText(badge, W - m - bw + badgeFs * 1.7, boxY - 0.6 * u - bh / 2)

  // map
  const mapY = boxY + (boxH - mapSize) / 2
  g.save()
  roundRect(g, m + pad, mapY, mapSize, mapSize, u)
  g.clip()
  if (map) {
    g.drawImage(map, m + pad, mapY, mapSize, mapSize)
  } else {
    g.fillStyle = '#3a3f3c'
    g.fillRect(m + pad, mapY, mapSize, mapSize)
    drawPin(g, m + pad + mapSize / 2, mapY + mapSize * 0.6, mapSize / 12)
  }
  g.restore()

  // text
  g.textBaseline = 'alphabetic'
  g.fillStyle = '#fff'
  let y = boxY + pad + (boxH - 2 * pad - textH) / 2 + titleFs
  g.font = `bold ${titleFs}px sans-serif`
  g.fillText(title, textX, y)
  y += titleFs * (gap - 1)
  g.font = `${fs}px sans-serif`
  for (const line of lines) {
    y += fs * gap
    g.fillText(line, textX, y)
  }
  return toJpeg(c)
}

// The whole job for one photo: address + map when there is signal, then the
// stamp. geo = {lat, lng, accuracy} or {error}, plus taken_at (ISO) and
// whatever else the caller keeps. Returns {blob, geo} with the place added and
// `pending` set when the place / map couldn't be fetched (stamp again later).
export async function makeGeoPhoto(raw, geo, customerName) {
  let place = null
  let map = null
  if (geo.lat != null) [place, map] = await Promise.all([placeOf(geo.lat, geo.lng), mapOf(geo.lat, geo.lng)])
  const takenAt = geo.taken_at ? Date.parse(geo.taken_at) : Date.now()
  const blob = await stampPhoto(raw, {
    geo, place, map, takenAt, footer: customerName ? `Customer: ${customerName}` : '',
  })
  return { blob, geo: { ...geo, ...(place || {}), pending: geo.lat != null && (!place || !map) } }
}
