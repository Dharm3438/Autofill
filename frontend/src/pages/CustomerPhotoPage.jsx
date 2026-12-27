import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router-dom'
import { Camera, Check, Images, Loader2, MapPin, RotateCcw, Send } from 'lucide-react'
import { customerPhotoUrls, openPhotoLink, sendCustomerPhoto } from '../api/inverterPhotos'
import { startLocating } from '../utils/geoStamp'
import { readExifGps } from '../utils/exifGps'
import { RETAKE, shrinkInverterPhoto, uploadInverterPhoto } from '../utils/inverterPhoto'

// The customer's page (/photo/<token>, opened from WhatsApp, no login): one
// photo of their inverter. All in Marathi, one button at a time, always light.
// The phone's own camera app is used, so the only question the phone asks is
// the location — after the photo, and the photo goes even when it is refused.

const FRESH_MS = 10 * 60 * 1000
const big = 'w-full min-h-[64px] rounded-2xl text-[21px] font-bold flex items-center justify-center gap-3 px-4 disabled:opacity-60'

// Drawn, not a real photo: the box on the wall, company name in front, the
// serial number sticker ringed in red.
function Sample() {
  return (
    <svg viewBox="0 0 320 210" className="w-full rounded-2xl" role="img" aria-label="नमुना फोटो: भिंतीवरील इन्व्हर्टर, कंपनीचे नाव आणि सिरीयल नंबरचे स्टिकर">
      <rect width="320" height="210" fill="#dfe7e1" />
      <rect x="82" y="20" width="156" height="142" rx="12" fill="#c3cec6" />
      <rect x="78" y="15" width="156" height="142" rx="12" fill="#ffffff" stroke="#aab7ae" strokeWidth="2" />
      <text x="95" y="42" fontSize="17" fontWeight="700" fill="#1a3a2a">कंपनीचे नाव</text>
      <rect x="124" y="54" width="64" height="32" rx="4" fill="#26332c" />
      <text x="156" y="76" fontSize="15" fontWeight="700" textAnchor="middle" fill="#8df0b4">3.2 kW</text>
      <rect x="112" y="102" width="88" height="40" rx="3" fill="#f6f6f0" stroke="#9aa59d" />
      {[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((i) => <rect key={i} x={119 + i * 6.2} y="107" width={i % 3 ? 2 : 3.6} height="16" fill="#222" />)}
      <text x="156" y="136" fontSize="9" fontWeight="700" textAnchor="middle" fill="#222">S/N: AB12345678</text>
      <ellipse cx="156" cy="122" rx="62" ry="31" fill="none" stroke="#e02424" strokeWidth="4" />
      <path d="M110 157v24M156 157v24M200 157v24" stroke="#55625a" strokeWidth="6" strokeLinecap="round" />
      <text x="160" y="201" fontSize="14" fontWeight="700" textAnchor="middle" fill="#b91c1c">सिरीयल नंबरचे स्टिकर दिसले पाहिजे</text>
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

export default function CustomerPhotoPage() {
  const { token } = useParams()
  const takingKey = `photo.taking.${token}`
  const [info, setInfo] = useState(null)
  const [error, setError] = useState(null)      // 'invalid' | 'network'
  const [photo, setPhoto] = useState(null)      // {raw, url, fresh, exif, at}
  const [busy, setBusy] = useState(null)        // 'reading' | 'sending'
  const [problem, setProblem] = useState('')
  const [done, setDone] = useState(false)
  const locating = useRef(null)
  const camera = useRef(null)
  const gallery = useRef(null)

  const load = useCallback(() => {
    setError(null)
    openPhotoLink(token)
      .then(({ data }) => {
        setInfo(data.data)
        // A phone short of memory may close this page while its camera is open.
        try {
          if (sessionStorage.getItem(takingKey)) setProblem('फोटो आला नाही. कृपया पुन्हा फोटो काढा किंवा गॅलरीतून निवडा.')
          sessionStorage.removeItem(takingKey)
        } catch { /* private window */ }
      })
      .catch((e) => setError(e.response?.status === 404 ? 'invalid' : 'network'))
  }, [token, takingKey])

  useEffect(() => {
    document.title = 'इन्व्हर्टर फोटो - राजलक्ष्मी एजन्सी'
    load()
    return () => locating.current?.stop()
  }, [load])

  useEffect(() => () => { if (photo) URL.revokeObjectURL(photo.url) }, [photo])

  function openCamera() {
    setProblem('')
    try { sessionStorage.setItem(takingKey, '1') } catch { /* private window */ }
    camera.current.click()
  }

  async function picked(e, fromCamera) {
    const file = e.target.files?.[0]
    e.target.value = ''
    try { sessionStorage.removeItem(takingKey) } catch { /* private window */ }
    if (!file) return
    setBusy('reading')
    setProblem('')
    try {
      const exif = await readExifGps(file)   // before shrinking: that drops it
      const raw = await shrinkInverterPhoto(file)
      // Only a photo taken just now may carry this phone's present location.
      const fresh = fromCamera && Date.now() - (file.lastModified || 0) < FRESH_MS
      if (fresh && !locating.current) locating.current = startLocating()
      setPhoto({ raw, url: URL.createObjectURL(raw), fresh, exif, at: new Date(file.lastModified || Date.now()).toISOString() })
    } catch {
      setProblem('हा फोटो उघडता आला नाही. कृपया पुन्हा फोटो काढा.')
    } finally {
      setBusy(null)
    }
  }

  async function whereTaken() {
    const { fresh, exif, at } = photo
    let reason = 'Picked from the gallery'
    if (fresh) {
      const fix = await locating.current.fix(12000)
      if (fix.lat != null) return { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy, source: 'camera', fresh: true, taken_at: at }
      reason = fix.error
    }
    if (exif.lat != null) return { lat: exif.lat, lng: exif.lng, source: 'gallery', fresh, taken_at: exif.taken_at || (fresh ? at : null) }
    return { missing: true, reason, source: fresh ? 'camera' : 'gallery', fresh, taken_at: exif.taken_at || (fresh ? at : null) }
  }

  async function send() {
    setBusy('sending')
    setProblem('')
    try {
      const body = await uploadInverterPhoto(photo.raw, await whereTaken(), info.name,
        async () => (await customerPhotoUrls(token)).data.data)
      await sendCustomerPhoto(token, body)
      locating.current?.stop()
      locating.current = null
      setPhoto(null)
      setDone(true)
      window.scrollTo(0, 0)
    } catch (e) {
      const status = e.response?.status
      if (status === 409) { setPhoto(null); load() }
      else setProblem(status === 429 ? 'थोड्या वेळाने पुन्हा प्रयत्न करा.' : 'फोटो पाठवता आला नाही. इंटरनेट तपासा आणि पुन्हा "पाठवा" दाबा.')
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

  const inputs = (
    <>
      <input ref={camera} type="file" accept="image/*" capture="environment" className="hidden" data-testid="camera" onChange={(e) => picked(e, true)} />
      <input ref={gallery} type="file" accept="image/*" className="hidden" data-testid="gallery" onChange={(e) => picked(e, false)} />
    </>
  )
  const received = done || info.state === 'received'

  if ((received || info.state === 'closed') && !photo && busy !== 'reading') {
    return (
      <Shell>
        <div className="pt-8 text-center space-y-3">
          <div className="mx-auto w-24 h-24 rounded-full bg-emerald-600 text-white flex items-center justify-center"><Check className="w-14 h-14" strokeWidth={3} /></div>
          <h1 className="text-[28px] font-bold">धन्यवाद!</h1>
          <p className="text-[19px]">{info.name}</p>
          <p className="text-[19px]">आपला फोटो मिळाला आहे. आता काही करायची गरज नाही.</p>
        </div>
        {received && info.state !== 'closed' && (
          <button type="button" onClick={openCamera} className="w-full py-4 text-[17px] underline text-[#1a3a2a]">फोटो चुकला? पुन्हा काढा</button>
        )}
        {problem && <p role="alert" className="text-center text-[17px] text-red-700">{problem}</p>}
        {inputs}
      </Shell>
    )
  }

  return (
    <Shell>
      <div className="text-center">
        <p className="text-[21px] font-bold">{info.name}</p>
        {info.city && <p className="text-[17px] text-[#4b5b52]">{info.city}</p>}
      </div>
      {info.state === 'retake' && !photo && (
        <p className="rounded-2xl bg-amber-100 border-2 border-amber-400 p-3 text-[18px] text-center font-semibold">{RETAKE[info.reason]?.mr || 'कृपया पुन्हा फोटो काढा.'}</p>
      )}
      {photo ? (
        <>
          <img src={photo.url} alt="आपण काढलेला फोटो" className="w-full max-h-[52vh] object-contain rounded-2xl bg-black" />
          <p className="text-center text-[18px] font-semibold">सिरीयल नंबर स्पष्ट दिसतो का?</p>
          <button type="button" onClick={send} disabled={!!busy} className={`${big} bg-emerald-700 text-white`}>
            {busy === 'sending' ? <><Loader2 className="w-7 h-7 animate-spin" />पाठवत आहे, थांबा…</> : <><Send className="w-7 h-7" />फोटो पाठवा</>}
          </button>
          <button type="button" onClick={openCamera} disabled={!!busy} className={`${big} bg-white border-2 border-[#1a3a2a] text-[#1a3a2a]`}><RotateCcw className="w-6 h-6" />पुन्हा काढा</button>
        </>
      ) : (
        <>
          <h1 className="text-center text-[23px] font-bold leading-snug">आपल्या सोलर इन्व्हर्टरचा असा एक फोटो काढा</h1>
          <Sample />
          <button type="button" onClick={openCamera} disabled={!!busy} className={`${big} bg-emerald-700 text-white min-h-[76px] text-[25px]`}>
            {busy ? <Loader2 className="w-9 h-9 animate-spin" /> : <Camera className="w-9 h-9" />}फोटो काढा
          </button>
          <p className="flex items-start gap-2 text-[17px]"><MapPin className="w-6 h-6 shrink-0 text-red-600" /><span>फोन Location विचारेल तेव्हा <b>Allow</b> (अनुमती द्या) दाबा. फोटो घरी असतानाच काढा.</span></p>
          <button type="button" onClick={() => gallery.current.click()} disabled={!!busy} className="w-full py-3 text-[16px] text-[#1a3a2a] underline flex items-center justify-center gap-2"><Images className="w-5 h-5" />आधी काढलेला फोटो निवडा</button>
        </>
      )}
      {problem && <p role="alert" className="text-center text-[18px] font-semibold text-red-700">{problem}</p>}
      {inputs}
    </Shell>
  )
}
