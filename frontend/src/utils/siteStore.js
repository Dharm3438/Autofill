// What a worker enters on the site link is kept on the phone (IndexedDB) until
// the server has it: closing the browser, a restart or no signal loses nothing.
// One record per customer and part: {worker, serials, labels, panelCount,
// photos: {slot: {blob, uploaded}}, sent}. Photos are stored as Blobs.

const DB_NAME = 'site-work'
const STORE = 'drafts'

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function run(mode, fn) {
  const db = await openDb()
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode)
      const req = fn(tx.objectStore(STORE))
      tx.oncomplete = () => resolve(req?.result)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

const key = (customerId, part) => `${customerId}:${part}`

export async function loadDraft(customerId, part) {
  try {
    return (await run('readonly', (s) => s.get(key(customerId, part)))) || null
  } catch {
    return null
  }
}

export async function saveDraft(customerId, part, draft) {
  try {
    await run('readwrite', (s) => s.put(draft, key(customerId, part)))
  } catch (e) {
    console.warn('site draft not saved', e)
  }
}

export async function clearDraft(customerId, part) {
  try {
    await run('readwrite', (s) => s.delete(key(customerId, part)))
  } catch { /* nothing to clear */ }
}

// A random key for this phone (kept in localStorage): who sent a part is
// "this name on this phone", so nobody else can change it from the link.
export function deviceKey() {
  let k = localStorage.getItem('site.device')
  if (!k || k.length < 16) {
    const bytes = new Uint8Array(18)
    crypto.getRandomValues(bytes)
    k = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    localStorage.setItem('site.device', k)
  }
  return k
}

export const rememberedWorker = () => localStorage.getItem('site.worker') || ''
export const rememberWorker = (name) => localStorage.setItem('site.worker', name || '')
