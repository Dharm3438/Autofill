// Inverter photos (customer link + the admin's Inverter photos page): the front
// and the serial number sticker, each with the geo-tag badge when it has a
// location, joined side by side into the one file the portal takes. Made in the
// browser, from the full photos; the two as taken are kept in R2 as well.
import { joinPhotos, MAX_PHOTO_BYTES } from './geoStamp'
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

export const PARTS = ['front', 'serial']

async function fetchPhoto(url) {
  const res = await fetch(url, { cache: 'no-store' })   // the copy the page shows has no CORS header
  if (!res.ok) throw new Error('Could not download the photo')
  return new Blob([await res.blob()], { type: 'image/jpeg' })
}

// The one file to download, under 300 KB. files = [{key, url}]: the joined
// photo when there is one, else the two (badges on), joined here. geos =
// {key: geo}, written in the file.
export async function inverterFile(files, geos, name) {
  const joined = files.find((f) => f.key === 'joined')
  let blob = joined && await fetchPhoto(joined.url)
  if (!blob || blob.size > MAX_PHOTO_BYTES + 10 * 1024) {
    const items = blob ? [{ blob, geo: Object.values(geos)[0] }]
      : await Promise.all(files.map(async (f) => ({ blob: await fetchPhoto(f.url), geo: geos[f.key] })))
    blob = await joinPhotos(items)
  }
  return new File([blob], name, { type: 'image/jpeg' })
}

// photos = {front, serial}: {raw, geo, camera, taken_at} each. getUrls() →
// {id, front, serial, joined}: new upload links. Answers what the server is told.
export async function uploadInverterPhotos(photos, name, getUrls) {
  const joined = await joinPhotos(PARTS.map((p) => photos[p]), name)
  const urls = await getUrls()
  await Promise.all([put(urls.joined, joined), ...PARTS.map((p) => put(urls[p], photos[p].raw))])
  const told = (p) => ({ geo: photos[p].geo || null, taken_at: photos[p].taken_at || null })
  return { id: urls.id, front: told('front'), serial: told('serial') }
}

// The WhatsApp text, sent by hand. The MSG91 template carries the same words
// ({{1}} = name, {{2}} = link): change both, and get the template approved again.
export const TEMPLATE_TEXT = `नमस्कार {{1}},

शासनाच्या PM सूर्य घर योजनेच्या नियमानुसार आपल्या घरी बसवलेल्या सोलर इन्व्हर्टरचे दोन फोटो आवश्यक आहेत.

कृपया घरी असताना खालील लिंक उघडा आणि दोन फोटो काढून पाठवा:
1. इन्व्हर्टर समोरून (कंपनीचे नाव दिसेल असा)
2. सिरीयल नंबरचे स्टिकर जवळून

{{2}}

ही लिंक OTP, पासवर्ड किंवा बँक माहिती विचारत नाही.
- राजलक्ष्मी एजन्सी`

export const RETAKE = {
  serial: { label: 'Serial number not readable', mr: 'सिरीयल नंबर स्पष्ट दिसत नाही. स्टिकरच्या जवळून फोटो काढा.' },
  blurry: { label: 'Blurry', mr: 'फोटो अस्पष्ट आहे. मोबाईल स्थिर धरून फोटो काढा.' },
  wrong: { label: 'Not the inverter', mr: 'हा इन्व्हर्टरचा फोटो नाही. भिंतीवरील इन्व्हर्टरचा फोटो काढा.' },
  far: { label: 'Too far away', mr: 'फोटो खूप लांबून काढला आहे. जवळून फोटो काढा.' },
  location: { label: 'No location', mr: 'फोटोसोबत Location आली नाही. मोबाईलचे Location चालू करून, घरी असताना पुन्हा फोटो काढा.' },
  again: { label: 'Collect again', mr: 'इन्व्हर्टर आणि सिरीयल नंबर, दोन्हींचे नवीन फोटो हवे आहेत.' },
}

export function photoMessage(name, url, reason) {
  const text = TEMPLATE_TEXT.replace('{{1}}', name || '').replace('{{2}}', url)
  return reason && RETAKE[reason] ? `${text}\n\nकृपया पुन्हा फोटो पाठवा: ${RETAKE[reason].mr}` : text
}

// One message for a dealer: their customers still to send, each with their own
// link (it can be opened on the dealer's phone at the customer's house).
export function dealerMessage(rows, links) {
  const lines = rows.map((r, i) => `${i + 1}. ${r.name}${r.city ? `, ${r.city}` : ''} - ${r.phone || ''}\n${links[r.id]}`)
  return `खालील ${rows.length} ग्राहकांच्या इन्व्हर्टरचे फोटो अजून आलेले नाहीत. कृपया त्यांना लिंकवरून दोन फोटो (इन्व्हर्टर समोरून आणि सिरीयल नंबरचे स्टिकर) पाठवायला सांगा, किंवा त्यांच्या घरी जाऊन त्यांची लिंक उघडून फोटो काढा. मोबाईलचे Location चालू ठेवा.\n\n${lines.join('\n\n')}\n\n- राजलक्ष्मी एजन्सी`
}
