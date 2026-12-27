// Inverter photo (customer link + the admin's Inverter photos page): shrink,
// stamp the location when there is one, upload both copies to R2.
import { makeGeoPhoto } from './geoStamp'
import { shrinkPhoto } from './shrinkImage'

const RAW_MAX = 900 * 1024   // the server's limit is 1 MB

// The photo as taken, small enough to send but still sharp enough to read the
// serial sticker.
export async function shrinkInverterPhoto(file) {
  let out = await shrinkPhoto(file, 2000, 0.85)
  if (out.size > RAW_MAX) out = await shrinkPhoto(file, 1600, 0.72)
  if (out.size > RAW_MAX) throw new Error('This photo cannot be read. Try another one.')
  return out
}

async function put(url, blob) {
  for (let tries = 0; ; tries++) {
    try {
      const res = await fetch(url, { method: 'PUT', body: blob, headers: { 'Content-Type': 'image/jpeg' } })
      if (res.ok) return
      throw new Error(`Upload failed (${res.status})`)
    } catch (e) {
      if (tries >= 2) throw e
      await new Promise((resolve) => setTimeout(resolve, 1500 * (tries + 1)))
    }
  }
}

// Upload `raw` (and its stamped copy when geo has a location) and answer what
// the server is told. getUrls() → {id, raw, stamped}: new upload links.
export async function uploadInverterPhoto(raw, geo, name, getUrls) {
  const located = geo?.lat != null
  const stamped = located ? await makeGeoPhoto(raw, geo, name) : null
  const urls = await getUrls()
  await Promise.all([put(urls.raw, raw), stamped && put(urls.stamped, stamped)])
  return { id: urls.id, stamped: !!stamped, geo: geo || null, taken_at: geo?.taken_at || null }
}

// The WhatsApp text, sent by hand. The MSG91 template carries the same words
// ({{1}} = name, {{2}} = link): change both, and get the template approved again.
export const TEMPLATE_TEXT = `नमस्कार {{1}},

शासनाच्या PM सूर्य घर योजनेच्या नियमानुसार आपल्या घरी बसवलेल्या सोलर इन्व्हर्टरचा एक फोटो आवश्यक आहे.

कृपया घरी असताना खालील लिंक उघडा आणि इन्व्हर्टरचा फोटो काढून पाठवा. फोटोमध्ये कंपनीचे नाव आणि सिरीयल नंबरचे स्टिकर स्पष्ट दिसले पाहिजे.

{{2}}

ही लिंक OTP, पासवर्ड किंवा बँक माहिती विचारत नाही.
- राजलक्ष्मी एजन्सी`

export const RETAKE = {
  serial: { label: 'Serial number not readable', mr: 'सिरीयल नंबर स्पष्ट दिसत नाही. स्टिकरच्या जवळून फोटो काढा.' },
  blurry: { label: 'Blurry', mr: 'फोटो अस्पष्ट आहे. मोबाईल स्थिर धरून फोटो काढा.' },
  wrong: { label: 'Not the inverter', mr: 'हा इन्व्हर्टरचा फोटो नाही. भिंतीवरील इन्व्हर्टरचा फोटो काढा.' },
  far: { label: 'Too far away', mr: 'फोटो खूप लांबून काढला आहे. जवळून फोटो काढा.' },
}

export function photoMessage(name, url, reason) {
  const text = TEMPLATE_TEXT.replace('{{1}}', name || '').replace('{{2}}', url)
  return reason && RETAKE[reason] ? `${text}\n\nकृपया पुन्हा फोटो पाठवा: ${RETAKE[reason].mr}` : text
}

// One message for a dealer: their customers still to send, each with their own
// link (it can be opened on the dealer's phone at the customer's house).
export function dealerMessage(rows, links) {
  const lines = rows.map((r, i) => `${i + 1}. ${r.name}${r.city ? `, ${r.city}` : ''} - ${r.phone || ''}\n${links[r.id]}`)
  return `खालील ${rows.length} ग्राहकांच्या इन्व्हर्टरचा फोटो अजून आलेला नाही. कृपया त्यांना लिंकवरून फोटो पाठवायला सांगा, किंवा त्यांच्या घरी जाऊन त्यांची लिंक उघडून फोटो काढा. सिरीयल नंबरचे स्टिकर स्पष्ट दिसले पाहिजे.\n\n${lines.join('\n\n')}\n\n- राजलक्ष्मी एजन्सी`
}

// "20.461234, 75.012345", as copied from a map or typed from a photo's stamp.
export function parseLatLng(text) {
  const n = (text.match(/-?\d+(?:\.\d+)?/g) || []).map(Number)
  if (n.length !== 2) return null
  const [lat, lng] = n
  // India only: catches swapped or mistyped numbers.
  return lat >= 6 && lat <= 38 && lng >= 68 && lng <= 98 ? { lat, lng } : null
}
