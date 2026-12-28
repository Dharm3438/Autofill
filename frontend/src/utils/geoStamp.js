// The geo-tag badge on every photo taken for a customer (site link, customer
// photo link). It is added **below** the photo, so nothing in the photo is
// covered: place, address, latitude / longitude, day and time (IST) and
// "Note : <customer name>", like a GPS camera app prints it. The same place and
// time are also written inside the JPEG (utils/exifWrite.js).
//
// Only a location a phone measured is ever printed: never a typed or copied one.
//
//   startLocating()   GPS runs while the section is open, so one reading is
//                     ready for every photo taken there.
//   placeOf()         the address, from OpenStreetMap's Nominatim (free, no key).
//   makeGeoPhoto()    one photo with its badge → {blob, geo}. geo.address is
//                     missing when there was no signal: make it again later.
//   joinPhotos()      photos side by side in one JPEG (the portal takes one file).
import { writeExif } from './exifWrite'

const MAX_PX = 1600
// Every photo, the two joined ones too, stays under 300 KB (EXIF is added after).
export const MAX_PHOTO_BYTES = 290 * 1024
const COMPANY = 'Rajlaxmi Agency'
const TZ = 'Asia/Kolkata'
const GOOD_M = 100          // a reading this exact is taken at once…
const SETTLE_MS = 4000      // …a rougher one is given this long to get better

// ── location ─────────────────────────────────────────────────────────────────

function why(e) {
  if (e?.code === 1) return 'Location permission refused'
  if (e?.code === 3) return 'Location took too long'
  return 'Location not available (turn on GPS)'
}

// The browser's own record of this page's location permission (state
// granted | prompt | denied, with a change event), or null where it can't say.
// "denied" = it was refused before: the browser then answers no by itself and
// never asks again until the worker allows it in the browser's settings.
// **iPhone**: Safari may go on saying "prompt" after Allow and after Don't Allow
// (WebKit bugs 275479, 275950), so never wait for "granted" alone: watch
// startLocating's answered() / refused() too. After a No, Safari doesn't ask
// again until the page is reloaded.
export async function locationPermission() {
  try {
    return await navigator.permissions.query({ name: 'geolocation' })
  } catch {
    return null
  }
}

// The phone has given this page its location since it was opened: no need to ask.
let worked = false
export const locationWorked = () => worked

// onDenied(bool): the phone refuses location to this page / allows it.
export function startLocating(onDenied) {
  let best = null
  let error = navigator.geolocation ? null : 'This phone gives no location'
  let denied = false
  let answered = false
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
        denied = false
        answered = true
        worked = true
        onDenied?.(false)
        wake()
      },
      (e) => {
        error = why(e)
        if (e?.code === 1) { denied = true; worked = false; best = null; onDenied?.(true); wake() } else answered = true
      },
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 30000 },
    )
  }
  return {
    // The best fix: waits up to waitMs for a first one, and a moment more
    // while it is rough.
    async fix(waitMs = 12000) {
      const start = Date.now()
      while (id != null && !denied && !(best && best.accuracy <= GOOD_M)) {
        const left = start + (best ? Math.min(SETTLE_MS, waitMs) : waitMs) - Date.now()
        if (left <= 0) break
        await new Promise((resolve) => { waiters.push(resolve); setTimeout(resolve, left) })
      }
      return best ? { ...best } : { error: error || 'Location not available (turn on GPS)' }
    },
    refused: () => denied,
    // Allowed: a location came, or it only couldn't be found (no GPS, too slow).
    answered: () => answered && !denied,
    stop() {
      if (id != null) navigator.geolocation.clearWatch(id)
      id = null
      wake()
    },
  }
}

// ── the address ──────────────────────────────────────────────────────────────

// Google's "plus code" of a point (F258+944), worked out here: no request.
export function plusCode(lat, lng) {
  const A = '23456789CFGHJMPQRVWX'
  let y = Math.floor((lat + 90) * 40000 + 1e-6)
  let x = Math.floor((lng + 180) * 32000 + 1e-6)
  const last = A[(y % 5) * 4 + (x % 4)]
  y = Math.floor(y / 5)
  x = Math.floor(x / 4)
  let code = ''
  for (let i = 0; i < 5; i++) {
    code = A[y % 20] + A[x % 20] + code
    y = Math.floor(y / 20)
    x = Math.floor(x / 20)
  }
  return `${code.slice(4, 8)}+${code.slice(8)}${last}`
}

export function placeText(a = {}) {
  const town = a.city || a.town || a.village || a.hamlet || a.municipality || a.suburb || a.county || ''
  const near = [a.road, a.neighbourhood || a.residential || a.quarter, a.suburb, a.village || a.hamlet, town, a.county, a.state_district]
  const parts = near.filter((x, i) => x && near.indexOf(x) === i)
  return {
    place: [town, a.state, a.country].filter(Boolean).join(', '),
    // No PIN code: OpenStreetMap's is often a neighbouring one.
    address: [...parts, a.state, a.country].filter(Boolean).join(', '),
    postcode: a.postcode || '',
  }
}

const places = new Map()   // photos taken at one spot share one request

export function placeOf(lat, lng, timeoutMs = 6000) {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`
  if (!places.has(key)) {
    places.set(key, (async () => {
      const ctl = new AbortController()
      const t = setTimeout(() => ctl.abort(), timeoutMs)
      try {
        const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat.toFixed(6)}&lon=${lng.toFixed(6)}&zoom=18&addressdetails=1&accept-language=en`, { signal: ctl.signal })
        const found = r.ok ? placeText((await r.json()).address) : null
        if (found?.place) return found
      } catch { /* no signal */ } finally {
        clearTimeout(t)
      }
      places.delete(key)   // asked again for the next photo
      return null
    })())
  }
  return places.get(key)
}

// ── the badge ────────────────────────────────────────────────────────────────

function drawPin(g, x, y, r) {
  g.fillStyle = '#e53935'
  g.beginPath()
  g.moveTo(x - r * 0.85, y + r * 0.5)
  g.lineTo(x + r * 0.85, y + r * 0.5)
  g.lineTo(x, y + r * 2)
  g.closePath()
  g.fill()
  g.beginPath()
  g.arc(x, y, r, 0, Math.PI * 2)
  g.fill()
  g.fillStyle = '#ffffff'
  g.beginPath()
  g.arc(x, y, r * 0.38, 0, Math.PI * 2)
  g.fill()
}

// Drawn, because Windows has no flag emoji.
function drawFlag(g, x, y, h) {
  const w = h * 1.5
  for (const [i, colour] of ['#ff9933', '#ffffff', '#138808'].entries()) {
    g.fillStyle = colour
    g.fillRect(x, y + (h / 3) * i, w, h / 3 + 0.5)
  }
  g.strokeStyle = '#000080'
  g.lineWidth = Math.max(1, h * 0.05)
  g.beginPath()
  g.arc(x + w / 2, y + h / 2, h * 0.13, 0, Math.PI * 2)
  g.stroke()
}

// "Saturday, 26/12/2026 01:05 PM GMT +05:30", in India
export function stampTime(ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
  }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]))
  return `${parts.weekday}, ${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute} ${(parts.dayPeriod || '').toUpperCase()} GMT +05:30`
}

function wrap(g, text, width, maxLines) {
  const lines = []
  let line = ''
  for (const w of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${w}` : w
    if (!line || g.measureText(next).width <= width) line = next
    else { lines.push(line); line = w }
  }
  if (line) lines.push(line)
  const kept = lines.slice(0, maxLines)
  return kept.map((l, i) => {
    const cut = i === maxLines - 1 && lines.length > maxLines
    let t = l
    while (t && g.measureText(cut || t !== l ? `${t}…` : t).width > width) t = t.slice(0, -1)
    return cut || t !== l ? `${t}…` : t
  })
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

async function toJpeg(canvas, maxBytes = MAX_PHOTO_BYTES) {
  let c = canvas
  let blob = null
  for (let round = 0; round < 12; round++) {
    for (const q of [0.86, 0.78, 0.7]) {
      blob = await new Promise((resolve) => c.toBlob(resolve, 'image/jpeg', q))
      if (blob && blob.size <= maxBytes) return blob
    }
    const s = document.createElement('canvas')
    s.width = Math.round(c.width * 0.88)
    s.height = Math.round(c.height * 0.88)
    s.getContext('2d').drawImage(c, 0, 0, s.width, s.height)
    c = s
  }
  return blob
}

const sizeOf = (img) => [img.naturalWidth || img.width, img.naturalHeight || img.height]

// The photo (an <img>) with the badge below it, on a canvas.
function drawBadge(img, geo, name) {
  const [iw, ih] = sizeOf(img)
  const k = Math.min(1, MAX_PX / Math.max(iw, ih))
  // A small picture (the frame a barcode was read from) is widened, so its badge can be read.
  const W = Math.max(720, Math.round(iw * k))
  const H = Math.round((ih * W) / iw)
  const fs = Math.round(W * (W >= H ? 0.0225 : 0.03))
  const big = Math.round(fs * 1.4)
  const small = Math.round(fs * 0.72)
  const pad = Math.round(fs * 0.9)
  const step = Math.round(fs * 1.36)
  const width = W - pad * 2
  const c = document.createElement('canvas')
  const g = c.getContext('2d')
  const font = (size, weight = '') => { g.font = `${weight} ${size}px Roboto, "Segoe UI", "Noto Sans", "Noto Sans Devanagari", sans-serif` }

  const flagW = geo.place && /India$/.test(geo.place) ? big * 1.25 + pad * 0.5 : 0
  font(big, 'bold')
  const title = wrap(g, geo.place || 'Location', width - flagW, 1)[0]
  const titleW = g.measureText(title).width
  font(fs)
  const code = plusCode(geo.lat, geo.lng)
  const taken = Date.parse(geo.taken_at)
  const lines = [
    ...wrap(g, geo.address ? `${code}, ${geo.address}` : `Plus code ${code}`, width, 3),
    `Lat ${geo.lat.toFixed(6)}°  Long ${geo.lng.toFixed(6)}°`,
    ...(taken ? wrap(g, stampTime(taken), width, 1) : []),
    ...(name ? wrap(g, `Note : ${name}`, width, 2) : []),
  ]
  font(small, 'bold')
  const tabW = g.measureText(COMPANY).width + small * 2.6
  const tabH = Math.round(small * 1.9)
  const top = Math.round(pad * 0.7) + tabH
  c.width = W
  c.height = H + top + Math.round(big * 1.35) + step * lines.length + pad

  g.fillStyle = '#ffffff'
  g.fillRect(0, 0, W, H)
  g.drawImage(img, 0, 0, W, H)
  g.fillStyle = '#26292b'
  g.fillRect(0, H, W, c.height - H)
  g.textBaseline = 'middle'
  // who took it: our own name, never another app's
  g.fillStyle = '#3b4043'
  g.fillRect(W - tabW, H, tabW, tabH)
  drawPin(g, W - tabW + small * 1.05, H + tabH * 0.42, small * 0.4)
  font(small, 'bold')
  g.fillStyle = '#ffffff'
  g.fillText(COMPANY, W - tabW + small * 1.9, H + tabH / 2)
  if (geo.address) {
    font(Math.round(small * 0.8))
    g.fillStyle = '#9aa0a3'
    g.fillText('Address © OpenStreetMap', pad, H + tabH / 2)
  }
  let y = H + top + (big * 1.35) / 2
  font(big, 'bold')
  g.fillStyle = '#ffffff'
  g.fillText(title, pad, y)
  if (flagW) drawFlag(g, pad + titleW + pad * 0.5, y - big * 0.42, big * 0.78)
  y = H + top + big * 1.35 + step / 2
  font(fs)
  g.fillStyle = '#ffffff'
  for (const line of lines) { g.fillText(line, pad, y); y += step }
  return c
}

// One photo with its badge: {blob, geo}, geo with the address added when there
// is signal. geo = {lat, lng, accuracy, taken_at (ISO), …}; camera = {make,
// model} of the phone, when the photo file said so.
export async function makeGeoPhoto(raw, geo, name, camera) {
  const full = { ...geo, ...(geo.address ? {} : await placeOf(geo.lat, geo.lng)), badge: true }
  const canvas = drawBadge(await loadPhoto(raw), full, name)
  return { blob: await writeExif(await toJpeg(canvas), full, camera), geo: full }
}

// Photos side by side, the same height, as one JPEG. Each item is {raw, geo,
// camera}: its badge is added when geo has a location; {blob} = already has it.
export async function joinPhotos(items, name) {
  const drawn = await Promise.all(items.map(async (it) => {
    if (it.blob) return loadPhoto(it.blob)
    const img = await loadPhoto(it.raw)
    if (it.geo?.lat == null) return img
    return drawBadge(img, { ...it.geo, ...(it.geo.address ? {} : await placeOf(it.geo.lat, it.geo.lng)) }, name)
  }))
  const height = Math.min(1900, Math.max(...drawn.map((d) => sizeOf(d)[1])))
  // A wide, low picture (a barcode frame) isn't blown up past this width.
  const boxes = drawn.map((d) => {
    const [w, h] = sizeOf(d)
    const k = Math.min(height / h, (height * 1.35) / w)
    return [d, Math.round(w * k), Math.round(h * k)]
  })
  const gap = Math.round(height * 0.012)
  const c = document.createElement('canvas')
  c.height = height
  c.width = boxes.reduce((sum, b) => sum + b[1], gap * (boxes.length - 1))
  const g = c.getContext('2d')
  g.fillStyle = '#ffffff'
  g.fillRect(0, 0, c.width, c.height)
  let x = 0
  for (const [d, w, h] of boxes) {
    g.drawImage(d, x, Math.round((height - h) / 2), w, h)
    x += w + gap
  }
  const first = items.find((it) => it.geo?.lat != null)
  const blob = await toJpeg(c)
  return first ? writeExif(blob, first.geo, first.camera) : blob
}
