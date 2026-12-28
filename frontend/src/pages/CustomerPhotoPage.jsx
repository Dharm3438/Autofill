import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Camera, Check, Images, Loader2, MapPin, RotateCcw, Send } from 'lucide-react'
import { customerPhotoUrls, openPhotoLink, sendCustomerPhoto } from '../api/inverterPhotos'
import { makeGeoPhoto, startLocating } from '../utils/geoStamp'
import { readExifGps } from '../utils/exifGps'
import { PARTS, RETAKE, shrinkInverterPhoto, uploadInverterPhotos } from '../utils/inverterPhoto'
import { isIOS } from '../utils/siteShare'
import { clearDraft, loadDraft, saveDraft } from '../utils/siteStore'

// The customer's page (/photo/<token>, opened from WhatsApp, no login): two
// photos of their inverter, one after the other: the front, then the serial
// number sticker. All in Marathi, one button at a time, always light. The
// phone's own camera app is used, so the only question the phone asks is the
// location, after the first photo. The location strip is put on each photo right
// away and shown, with "Location जोडले" (added) or what to do, before anything is
// sent; the photos may still go without it (the office sees "No location"). After a No an iPhone asks
// again only when the page is reloaded (the photos are kept), so it gets that
// button and its own steps.

const FRESH_MS = 10 * 60 * 1000
const IOS = isIOS()
const IOS_CHROME = /CriOS/.test(navigator.userAgent)
const KEEP_MS = 24 * 60 * 60 * 1000
const big = 'w-full min-h-[64px] rounded-2xl text-[21px] font-bold flex items-center justify-center gap-3 px-4 disabled:opacity-60'

const TEXT = {
  front: { step: 'फोटो 1', title: 'इन्व्हर्टरचा समोरून फोटो काढा', hint: 'कंपनीचे नाव दिसले पाहिजे', short: 'समोरून' },
  serial: { step: 'फोटो 2', title: 'सिरीयल नंबरच्या स्टिकरचा जवळून फोटो काढा', hint: 'नंबर स्पष्ट वाचता आला पाहिजे', short: 'सिरीयल नंबर' },
}

// Drawn, not real photos: the whole box on the wall, then its sticker close up.
function Sample({ part }) {
  if (part === 'front') {
    return (
      <svg viewBox="0 0 320 200" className="w-full rounded-2xl" role="img" aria-label="नमुना: भिंतीवरील पूर्ण इन्व्हर्टर, कंपनीचे नाव दिसते">
        <rect width="320" height="200" fill="#dfe7e1" />
        <rect x="84" y="20" width="156" height="142" rx="12" fill="#c3cec6" />
        <rect x="80" y="15" width="156" height="142" rx="12" fill="#ffffff" stroke="#aab7ae" strokeWidth="2" />
        <text x="158" y="49" fontSize="20" fontWeight="700" textAnchor="middle" fill="#1a3a2a">कंपनीचे नाव</text>
        <ellipse cx="158" cy="43" rx="68" ry="20" fill="none" stroke="#e02424" strokeWidth="4" />
        <rect x="126" y="78" width="64" height="32" rx="4" fill="#26332c" />
        <text x="158" y="100" fontSize="15" fontWeight="700" textAnchor="middle" fill="#8df0b4">3.2 kW</text>
        <path d="M112 157v30M158 157v30M202 157v30" stroke="#55625a" strokeWidth="6" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 320 200" className="w-full rounded-2xl" role="img" aria-label="नमुना: सिरीयल नंबरचे स्टिकर जवळून">
      <rect width="320" height="200" fill="#eef1ef" />
      <rect x="36" y="26" width="248" height="148" rx="8" fill="#ffffff" stroke="#9aa59d" strokeWidth="2" />
      <text x="52" y="52" fontSize="14" fontWeight="700" fill="#444">MODEL: 3.2 kW</text>
      {Array.from({ length: 34 }, (_, i) => <rect key={i} x={54 + i * 6.3} y="66" width={i % 3 ? 2 : 3.8} height="44" fill="#222" />)}
      <text x="160" y="143" fontSize="21" fontWeight="700" textAnchor="middle" fill="#111">S/N: AB12345678</text>
      <ellipse cx="160" cy="136" rx="116" ry="22" fill="none" stroke="#e02424" strokeWidth="4" />
    </svg>
  )
}

function Shell({ children }) {
  return (
    <div lang="mr" className="min-h-screen bg-[#f4f7f5] text-[#16241c]" style={{ colorScheme: 'light' }}>
      <header className="bg-[#1a3a2a] text-white text-center py-3 text-[18px] font-bold">राजलक्ष्मी एजन्सी</header>
      <main className="max-w-md mx-auto px-4 py-5 space-y-4">{children}</main>
    </div>
  )
}

function Note({ children }) {
  return <Shell><p className="text-center text-[19px] leading-relaxed pt-10">{children}</p></Shell>
}

const hasPlace = (photo) => !!photo?.fix || photo?.exif?.lat != null

// Under each photo: is the location on it?
function PlaceMark({ photo, finding }) {
  const line = 'rounded-xl px-2 py-2 text-[17px] font-bold flex items-center justify-center gap-2 text-center'
  if (hasPlace(photo) && (photo.shown || !finding)) return <p role="status" className={`${line} bg-emerald-100 text-emerald-900`}><Check className="w-5 h-5 shrink-0" strokeWidth={3} />Location जोडले</p>
  if (finding) return <p role="status" className={`${line} bg-white text-[#4b5b52]`}><Loader2 className="w-5 h-5 shrink-0 animate-spin" />Location जोडत आहे…</p>
  return <p role="status" className={`${line} bg-red-100 text-red-800`}><MapPin className="w-5 h-5 shrink-0" />Location नाही</p>
}

// No location on a photo: how to turn it on, or go on without it.
function NoPlace({ kind, busy, onRetry, onSkip, skip }) {
  return (
    <div role="alert" className="rounded-2xl bg-amber-100 border-2 border-amber-400 p-4 space-y-3">
      <p className="text-[19px] font-bold flex items-center gap-2"><MapPin className="w-7 h-7 shrink-0 text-red-600" />{kind === 'old' ? 'फोटोला Location मिळाले नाही' : 'Location बंद आहे'}</p>
      {kind === 'old' ? (
        <p className="text-[17px] leading-relaxed">इन्व्हर्टरजवळ असाल तर वरील &quot;पुन्हा काढा&quot; दाबून कॅमेऱ्याने फोटो पुन्हा काढा.</p>
      ) : IOS && kind === 'denied' ? (
        <>
          <ol className="list-decimal pl-6 space-y-2 text-[17px] leading-relaxed">
            <li>खालील हिरवे बटण दाबा. फोनने विचारल्यास <b>Allow</b> दाबा.</li>
            <li>फोन विचारत नसेल तर: Settings → Privacy &amp; Security → Location Services चालू करा → {IOS_CHROME ? 'Chrome' : 'Safari Websites'} → While Using the App.</li>
            {!IOS_CHROME && <li>Settings → Apps → Safari → Location → <b>Allow</b>.</li>}
            <li>इथे परत या आणि हिरवे बटण पुन्हा दाबा. फोटो तसेच राहतील.</li>
          </ol>
          <button type="button" onClick={() => window.location.reload()} disabled={busy} className={`${big} bg-emerald-700 text-white`}><RotateCcw className="w-7 h-7" />पेज पुन्हा उघडा</button>
        </>
      ) : (
        <>
          <p className="text-[17px] leading-relaxed">मोबाईलचे Location चालू करा. फोनने विचारल्यास <b>Allow</b> दाबा.{!IOS && ' विचारत नसेल तर वरच्या वेब पत्त्याच्या डावीकडील चिन्ह दाबा → Permissions → Location → Allow.'}</p>
          <button type="button" onClick={onRetry} disabled={busy} className={`${big} bg-emerald-700 text-white`}><MapPin className="w-7 h-7" />Location चालू केले, जोडा</button>
        </>
      )}
      <button type="button" onClick={onSkip} disabled={busy} className="w-full py-2 text-[16px] underline">{skip}</button>
    </div>
  )
}

export default function CustomerPhotoPage() {
  const { token } = useParams()
  const takingKey = `photo.taking.${token}`
  const [info, setInfo] = useState(null)
  const [error, setError] = useState(null)      // 'invalid' | 'network'
  const [photos, setPhotos] = useState({})      // part -> {raw, url, fresh, exif, at, fix, shown (url of it with the location strip)}
  const [busy, setBusy] = useState(null)        // 'reading' | 'sending'
  const [problem, setProblem] = useState('')
  const [finding, setFinding] = useState(0)     // the location is being added now
  const [checked, setChecked] = useState(false) // photo 1 was seen with its location: on to photo 2
  const [noPlace, setNoPlace] = useState(null) // a photo has no location: 'off' | 'denied' | 'old' (not taken just now)
  const [again, setAgain] = useState(false)     // sent, but taking them again
  const [done, setDone] = useState(false)
  const locating = useRef(null)
  const reason = useRef(null)                   // why there was no location, for the office
  const name = useRef('')                       // printed on the strip
  const start = useRef(null)
  const inputs = { camera: useRef(null), gallery: useRef(null) }
  const taking = useRef('front')                // the photo being taken now
  const current = useRef({})                    // `photos`, for work that finishes later

  const load = useCallback(async () => {
    setError(null)
    try {
      const { data } = await openPhotoLink(token)
      // A phone short of memory may close this page while its camera is open:
      // the first photo is kept on the phone.
      name.current = data.data.name || ''
      const kept = await loadDraft(token, 'photo')
      if (kept && Date.now() - kept.saved < KEEP_MS && data.data.state !== 'closed') {
        current.current = Object.fromEntries(Object.entries(kept.photos).map(([p, v]) => [p, { ...v, url: URL.createObjectURL(v.raw) }]))
        setPhotos(current.current)
        setAgain(true)
        start.current?.()   // reopened (an iPhone asks for the location again now)
      }
      setInfo(data.data)
      try {
        if (sessionStorage.getItem(takingKey)) setProblem('फोटो आला नाही. कृपया पुन्हा फोटो काढा किंवा गॅलरीतून निवडा.')
        sessionStorage.removeItem(takingKey)
      } catch { /* private window */ }
    } catch (e) {
      setError(e.response?.status === 404 ? 'invalid' : 'network')
    }
  }, [token, takingKey])

  useEffect(() => {
    document.title = 'इन्व्हर्टर फोटो - राजलक्ष्मी एजन्सी'
    load()
    return () => locating.current?.stop()
  }, [load])

  useEffect(() => { start.current = () => addLocation() })

  function keep(next) {
    current.current = next
    setPhotos(next)
    const plain = Object.fromEntries(Object.entries(next).map(([p, { url, shown, ...v }]) => [p, v])) // eslint-disable-line no-unused-vars
    if (Object.keys(plain).length) saveDraft(token, 'photo', { saved: Date.now(), photos: plain })
    else clearDraft(token, 'photo')
  }

  function take(part, how = 'camera') {
    setProblem('')
    taking.current = part
    try { sessionStorage.setItem(takingKey, '1') } catch { /* private window */ }
    inputs[how].current.click()
  }

  // This phone's location for photos taken just now (never for older ones).
  // Answers why there is none, or null.
  async function locate(restart) {
    if (restart || !locating.current) {
      locating.current?.stop()
      locating.current = startLocating()
    }
    const fix = await locating.current.fix(15000)
    if (fix.lat == null) return fix.error
    const next = { ...current.current }
    for (const p of PARTS) {
      if (next[p]?.fresh && !next[p].fix && Date.now() - next[p].at < FRESH_MS) next[p] = { ...next[p], fix }
    }
    keep(next)
    return null
  }

  // The photo with its location strip, as it will be sent: shown before sending.
  async function stamp(part) {
    const photo = current.current[part]
    if (!photo || photo.shown) return
    const { raw, geo, camera } = described(photo)
    if (geo.lat == null) return
    const made = await makeGeoPhoto(raw, geo, name.current, camera).catch(() => null)
    const now = current.current[part]
    if (made && now?.raw === raw && !now.shown) keep({ ...current.current, [part]: { ...now, shown: URL.createObjectURL(made.blob) } })
  }

  // Right after each photo (and Try again): find the location, put it on the
  // photos, and say what is wrong when there is none.
  async function addLocation(restart) {
    setNoPlace(null)
    setFinding((n) => n + 1)
    try {
      if (PARTS.some((p) => current.current[p]?.fresh && !hasPlace(current.current[p]))) reason.current = await locate(restart)
      else reason.current = null
      await Promise.all(PARTS.map(stamp))
    } finally {
      setFinding((n) => n - 1)
    }
    const without = PARTS.some((p) => current.current[p] && !hasPlace(current.current[p]))
    setNoPlace(!without ? null : !reason.current ? 'old' : locating.current?.refused() ? 'denied' : 'off')
    return !without
  }

  async function picked(e, fromCamera) {
    const file = e.target.files?.[0]
    e.target.value = ''
    try { sessionStorage.removeItem(takingKey) } catch { /* private window */ }
    if (!file) return
    const part = taking.current
    setBusy('reading')
    setProblem('')
    try {
      const exif = await readExifGps(file)   // before shrinking: that drops it
      const raw = await shrinkInverterPhoto(file)
      const at = file.lastModified || Date.now()
      const fresh = fromCamera && Date.now() - at < FRESH_MS
      for (const u of [current.current[part]?.url, current.current[part]?.shown]) if (u) URL.revokeObjectURL(u)
      keep({ ...current.current, [part]: { raw, url: URL.createObjectURL(raw), fresh, exif, at } })
      setChecked(false)
      window.scrollTo(0, 0)
      addLocation()   // not waited for: the page says how it goes
    } catch {
      setProblem('हा फोटो उघडता आला नाही. कृपया पुन्हा फोटो काढा.')
    } finally {
      setBusy(null)
    }
  }

  // What the badge says about one photo: measured here, or by the phone's camera app.
  function described({ raw, fix, exif, fresh, at }, why) {
    const taken_at = exif.taken_at || (fresh ? new Date(at).toISOString() : null)
    const geo = fix ? { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy, source: 'camera', fresh: true, taken_at }
      : exif.lat != null ? { lat: exif.lat, lng: exif.lng, source: 'gallery', fresh, taken_at }
        : { missing: true, reason: (fresh && why) || 'Picked from the gallery', source: fresh ? 'camera' : 'gallery', fresh, taken_at }
    return { raw, geo, taken_at, camera: { make: exif.make, model: exif.model } }
  }

  async function send(evenWithout) {
    setBusy('sending')
    setProblem('')
    try {
      if (!evenWithout && !PARTS.every((p) => hasPlace(current.current[p])) && !await addLocation()) return
      const both = Object.fromEntries(PARTS.map((p) => [p, described(current.current[p], reason.current || 'Location not allowed on the phone')]))
      const body = await uploadInverterPhotos(both, info.name, async () => (await customerPhotoUrls(token)).data.data)
      await sendCustomerPhoto(token, body)
      locating.current?.stop()
      locating.current = null
      keep({})
      setNoPlace(null)
      setAgain(false)
      setDone(true)
      window.scrollTo(0, 0)
    } catch (e) {
      const status = e.response?.status
      if (status === 409) { keep({}); setAgain(false); load() }
      else setProblem(status === 429 ? 'थोड्या वेळाने पुन्हा प्रयत्न करा.' : 'फोटो पाठवता आले नाहीत. इंटरनेट तपासा आणि पुन्हा "पाठवा" दाबा.')
    } finally {
      setBusy(null)
    }
  }

  if (error === 'invalid') return <Note>ही लिंक बरोबर नाही. कृपया राजलक्ष्मी एजन्सीशी संपर्क साधा.</Note>
  if (error) {
    return (
      <Shell>
        <p className="text-center text-[19px] pt-10">इंटरनेट मिळत नाही.</p>
        <button type="button" onClick={load} className={`${big} bg-[#1a3a2a] text-white`}>पुन्हा प्रयत्न करा</button>
      </Shell>
    )
  }
  if (!info) return <Shell><div className="pt-16 flex flex-col items-center gap-3 text-[18px]"><Loader2 className="w-9 h-9 animate-spin" />थांबा, लिंक उघडत आहे…</div></Shell>

  const files = (
    <>
      <input ref={inputs.camera} type="file" accept="image/*" capture="environment" className="hidden" data-testid="camera" onChange={(e) => picked(e, true)} />
      <input ref={inputs.gallery} type="file" accept="image/*" className="hidden" data-testid="gallery" onChange={(e) => picked(e, false)} />
    </>
  )
  const received = done || info.state === 'received'

  if ((received || info.state === 'closed') && !again) {
    return (
      <Shell>
        <div className="pt-8 text-center space-y-3">
          <div className="mx-auto w-24 h-24 rounded-full bg-emerald-600 text-white flex items-center justify-center"><Check className="w-14 h-14" strokeWidth={3} /></div>
          <h1 className="text-[28px] font-bold">धन्यवाद!</h1>
          <p className="text-[19px]">{info.name}</p>
          <p className="text-[19px]">आपले फोटो मिळाले आहेत. आता काही करायची गरज नाही.</p>
        </div>
        {info.state !== 'closed' && (
          <button type="button" onClick={() => setAgain(true)} className="w-full py-4 text-[17px] underline text-[#1a3a2a]">फोटो चुकले? पुन्हा काढा</button>
        )}
      </Shell>
    )
  }

  const next = PARTS.find((p) => !photos[p])
  return (
    <Shell>
      <div className="text-center">
        <p className="text-[21px] font-bold">{info.name}</p>
        {info.city && <p className="text-[17px] text-[#4b5b52]">{info.city}</p>}
      </div>
      {info.state === 'retake' && !photos.front && (
        <p className="rounded-2xl bg-amber-100 border-2 border-amber-400 p-3 text-[18px] text-center font-semibold">{RETAKE[info.reason]?.mr || 'कृपया पुन्हा फोटो काढा.'}</p>
      )}
      {next === 'serial' && !checked ? (
        <>
          <p className="text-center text-[21px] font-bold">फोटो 1: {TEXT.front.short}</p>
          <img src={photos.front.shown || photos.front.url} alt="फोटो 1" className="w-full max-h-[55vh] object-contain rounded-2xl bg-black" />
          <PlaceMark photo={photos.front} finding={finding > 0} />
          {noPlace && !finding
            ? <NoPlace kind={noPlace} busy={!!busy} onRetry={() => addLocation(true)} onSkip={() => setChecked(true)} skip="Location शिवाय पुढे जा" />
            : (
              <button type="button" onClick={() => { setChecked(true); window.scrollTo(0, 0) }} disabled={!!busy || finding > 0} className={`${big} bg-emerald-700 text-white`}>
                <Check className="w-7 h-7" strokeWidth={3} />बरोबर आहे, पुढे
              </button>
            )}
          <button type="button" onClick={() => take('front')} disabled={!!busy} className="w-full min-h-[52px] rounded-2xl border-2 border-[#1a3a2a] bg-white text-[17px] font-bold flex items-center justify-center gap-2 disabled:opacity-60"><RotateCcw className="w-5 h-5" />पुन्हा काढा</button>
        </>
      ) : next ? (
        <>
          {next === 'serial' && (
            <div className="flex items-center gap-3 rounded-2xl bg-emerald-50 border-2 border-emerald-600 p-2">
              <img src={photos.front.shown || photos.front.url} alt="फोटो 1" className="w-16 h-16 object-cover rounded-xl" />
              <p className="flex-1 text-[18px] font-semibold text-emerald-800 flex items-center gap-1"><Check className="w-6 h-6" strokeWidth={3} />फोटो 1 झाला</p>
              <button type="button" onClick={() => take('front')} disabled={!!busy} className="p-3 text-[16px] underline text-[#1a3a2a]">पुन्हा काढा</button>
            </div>
          )}
          <div className="text-center">
            <p className="inline-block rounded-full bg-[#1a3a2a] text-white text-[17px] font-bold px-4 py-1 mb-2">{TEXT[next].step} / 2</p>
            <h1 className="text-[23px] font-bold leading-snug">{TEXT[next].title}</h1>
          </div>
          <Sample part={next} />
          <p className="text-center text-[17px] font-semibold text-red-700 !mt-2">{TEXT[next].hint}</p>
          <button type="button" onClick={() => take(next)} disabled={!!busy} className={`${big} bg-emerald-700 text-white min-h-[76px] text-[25px]`}>
            {busy ? <Loader2 className="w-9 h-9 animate-spin" /> : <Camera className="w-9 h-9" />}{TEXT[next].step} काढा
          </button>
          <p className="flex items-start gap-2 text-[17px]"><MapPin className="w-6 h-6 shrink-0 text-red-600" /><span>फोन Location विचारेल तेव्हा <b>Allow</b> (अनुमती द्या) दाबा. फोटो घरी असतानाच काढा.</span></p>
          <button type="button" onClick={() => take(next, 'gallery')} disabled={!!busy} className="w-full py-3 text-[16px] text-[#1a3a2a] underline flex items-center justify-center gap-2"><Images className="w-5 h-5" />आधी काढलेला फोटो निवडा</button>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3">
            {PARTS.map((p) => (
              <div key={p} className="space-y-2">
                <img src={photos[p].shown || photos[p].url} alt={TEXT[p].step} className="w-full h-[38vh] object-contain rounded-2xl bg-black" />
                <PlaceMark photo={photos[p]} finding={finding > 0} />
                <p className="text-center text-[17px] font-semibold">{TEXT[p].short}</p>
                <button type="button" onClick={() => take(p)} disabled={!!busy} className="w-full min-h-[52px] rounded-2xl border-2 border-[#1a3a2a] bg-white text-[17px] font-bold flex items-center justify-center gap-2 disabled:opacity-60"><RotateCcw className="w-5 h-5" />पुन्हा काढा</button>
              </div>
            ))}
          </div>
          {noPlace && !finding ? (
            <NoPlace kind={noPlace} busy={!!busy} onRetry={() => addLocation(true)} onSkip={() => send(true)} skip="Location शिवाय पाठवा" />
          ) : (
            <>
              <p className="text-center text-[18px] font-semibold">सिरीयल नंबर स्पष्ट दिसतो का?</p>
              <button type="button" onClick={() => send(false)} disabled={!!busy || finding > 0} className={`${big} bg-emerald-700 text-white`}>
                {busy === 'sending' ? <><Loader2 className="w-7 h-7 animate-spin" />पाठवत आहे, थांबा…</> : <><Send className="w-7 h-7" />दोन्ही फोटो पाठवा</>}
              </button>
            </>
          )}
        </>
      )}
      {problem && <p role="alert" className="text-center text-[18px] font-semibold text-red-700">{problem}</p>}
      {files}
    </Shell>
  )
}
