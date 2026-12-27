// Geo-tagged site photos (site link): the customer installation photo and the
// inverter photos (inverter + serial label). A thin strip is added **below**
// the photo — nothing in the photo is covered — with a pin, latitude /
// longitude, date and time (IST) and the customer's name. No address and no
// map: nothing is downloaded, so it is instant and works without signal.
// (scripts/stamp_inverter_photos.py draws the same strip on older photos:
// change both.)
//
//   startLocating()   GPS runs while the section is open, so one reading is
//                     ready for every photo taken there.
//   makeGeoPhoto()    draws the strip and returns the JPEG.

const MAX_PX = 1600
const MAX_BYTES = 300 * 1024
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
export async function locationPermission() {
  try {
    return await navigator.permissions.query({ name: 'geolocation' })
  } catch {
    return null
  }
}

// onDenied(bool): the phone refuses location to this page / allows it.
export function startLocating(onDenied) {
  let best = null
  let error = navigator.geolocation ? null : 'This phone gives no location'
  let denied = false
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
        onDenied?.(false)
        wake()
      },
      (e) => {
        error = why(e)
        if (e?.code === 1) { denied = true; best = null; onDenied?.(true); wake() }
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
    stop() {
      if (id != null) navigator.geolocation.clearWatch(id)
      id = null
      wake()
    },
  }
}

// ── the strip ────────────────────────────────────────────────────────────────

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

// "14/12/2026 11:42 AM", in India
export function stampTime(ms) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
  }).formatToParts(new Date(ms)).map((p) => [p.type, p.value]))
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute} ${(parts.dayPeriod || '').toUpperCase()}`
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

// photo: the raw JPEG. geo: {lat, lng}. takenAt: ms (none = no time printed). name: the customer's.
async function stampPhoto(photo, { geo, takenAt, name }) {
  const img = await loadPhoto(photo)
  const k = Math.min(1, MAX_PX / Math.max(img.naturalWidth, img.naturalHeight))
  const W = Math.round(img.naturalWidth * k)
  const H = Math.round(img.naturalHeight * k)
  const fs = Math.max(11, Math.round(Math.min(W, H) * 0.029))
  const pad = Math.round(fs * 0.6)
  const step = Math.round(fs * 1.25)
  const textX = pad * 2 + fs
  const c = document.createElement('canvas')
  c.width = W
  c.height = H + pad * 2 + step * 2
  const g = c.getContext('2d')
  g.fillStyle = '#181c1a'
  g.fillRect(0, 0, c.width, c.height)
  g.drawImage(img, 0, 0, W, H)
  drawPin(g, pad + fs * 0.5, H + pad + step * 0.75, fs * 0.5)
  g.fillStyle = '#ffffff'
  g.textBaseline = 'middle'
  const lines = [
    `Lat ${geo.lat.toFixed(6)}   Long ${geo.lng.toFixed(6)}`,
    [takenAt ? stampTime(takenAt) : '', name].filter(Boolean).join('   '),
  ]
  lines.forEach((line, i) => {
    let size = fs
    do g.font = `bold ${size}px sans-serif`
    while (size > 8 && g.measureText(line).width > W - textX - pad && size--)
    g.fillText(line, textX, H + pad + step * i + step / 2)
  })
  return toJpeg(c)
}

// The JPEG with its strip. geo = {lat, lng, accuracy, taken_at (ISO), …}.
export function makeGeoPhoto(raw, geo, name) {
  return stampPhoto(raw, { geo, takenAt: Date.parse(geo.taken_at), name })
}
