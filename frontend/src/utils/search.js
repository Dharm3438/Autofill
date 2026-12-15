// The search box rules, for pages that filter in the browser (Today, Request
// payments, Activity, Users, Dropdown Lists, pick-boxes).
// A copy of search_words / search_query in backend/app/models/customer.py and
// of the fuzzy match in backend/app/services/fuzzy_search.py: change them
// together. `node frontend/scripts/check-search.mjs` checks this file against
// the same cases as the Python tests (backend/tests/fuzzy_search_cases.json).
//
// The text is split into words; a row matches when EVERY word appears in
// one of its fields, in any order, ignoring case. "Ravindra Chavan" finds
// "Ravindra Govind Chavan". A number typed with spaces or dashes
// ("98765 43210", "1234-5678") becomes one run of digits, since stored numbers
// are digits only.
//
// Spelling: every letter word is also matched by spelling against the row's
// values — both sides spelt one way first (normalize: y/i, au/ou/ow/o, ai/e,
// ksh/x, dny/gy, an "h" after a consonant, sh/s, w/v, z/j, long vowels,
// doubled letters, a vowel at the end), endings -bai / -rao… also counted on
// their own ("Vimbai" finds "Vimalbai"), a few ALIASES (Mohd / Mohammad), then
// a few wrong letters allowed (allowedEdits: 0 up to 3 letters, 1 for 4-6, 2
// for 7+; first letter must agree). So "Chaudhary" finds Chaudhari and
// Chowdhary. filterBySearch lists exact matches first. Words with digits are
// never matched by spelling.

const NUMBER_TOKEN = /^[\d\-/.]*\d[\d\-/.]*$/
const WORD_EDGES = '.,;:()"\''
const MAX_WORDS = 10

function trimEdges(word) {
  let a = 0
  let b = word.length
  while (a < b && WORD_EDGES.includes(word[a])) a++
  while (b > a && WORD_EDGES.includes(word[b - 1])) b--
  return word.slice(a, b)
}

export function searchWords(text) {
  const words = []
  let prevNumber = false
  for (const raw of (text || '').split(/\s+/).filter(Boolean)) {
    // Only punctuation ("(", "."): keep it as typed, so it matches literally.
    const word = trimEdges(raw) || raw
    if (NUMBER_TOKEN.test(word)) {
      const digits = word.replace(/\D/g, '')
      if (prevNumber) words[words.length - 1] += digits   // "98765 43210" → "9876543210"
      else words.push(digits)
      prevNumber = true
      continue
    }
    words.push(word.toLowerCase())
    prevNumber = false
  }
  return words.slice(0, MAX_WORDS)
}

// ---- Spelling match (same rules as backend/app/services/fuzzy_search.py) ----

// Same list, same order as _REWRITES in Python (no lookbehind: older Safari
// can't parse it; the last Python rule is done by hand in normalize).
const REWRITES = [
  [/ksh|x/g, 'ks'],
  [/chh/g, 'ch'],
  [/dny|gny|jny/g, 'gy'],
  [/ph/g, 'f'], [/q/g, 'k'], [/w/g, 'v'], [/z/g, 'j'],
  [/([kgcjtdpb])h/g, '$1'],
  [/sh/g, 's'],
  [/y/g, 'i'],
  [/ee|ii/g, 'i'], [/oo|uu/g, 'u'], [/aa/g, 'a'],
  [/au|ou|ov(?=[^aeiou]|$)/g, 'o'],
  [/ai|ei|ae/g, 'e'],
  [/ao$/, 'av'],
  [/n(?=[bp])/g, 'm'],
  [/(.)\1+/g, '$1'],
]
export const SUFFIXES = ['bai', 'tai', 'rao', 'bhau', 'bhai', 'ben', 'saheb']
export const ALIASES = {
  md: 'mohammad', mohd: 'mohammad', mohmd: 'mohammad', mohmad: 'mohammad',
  syed: 'sayyad', saiyed: 'sayyad', sk: 'shaikh', shk: 'shaikh',
}
export const FUZZY_MIN_LENGTH = 3
const lettersOnly = (text) => String(text ?? '').toLowerCase().replace(/[^a-z]/g, '')

// One spelling for the ways a name gets written in English.
export function normalize(text) {
  let s = lettersOnly(text)
  for (const [from, to] of REWRITES) s = s.replace(from, to)
  // A vowel at the end, after at least two letters: Rama = Ram.
  if (s.length >= 3 && 'aeiou'.includes(s[s.length - 1])) s = s.slice(0, -1)
  return s
}

export function allowedEdits(length) {
  if (length < 4) return 0
  return length <= 6 ? 1 : 2
}

// Letters to add / remove / change / swap (a swap counts as one). Anything
// above `limit` comes back as limit + 1.
export function editDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1
  let prev2 = null
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1)
      }
      cur[j] = v
      if (v < best) best = v
    }
    if (best > limit) return limit + 1
    prev2 = prev
    prev = cur
  }
  return Math.min(prev[b.length], limit + 1)
}

const variantCache = new Map()
// [spelling of the whole word, spelling without its -bai / -rao… ending or ''].
export function wordVariants(word) {
  let hit = variantCache.get(word)
  if (hit) return hit
  let w = lettersOnly(word)
  w = ALIASES[w] || w
  let stem = ''
  for (const suf of SUFFIXES) {
    if (w.endsWith(suf) && w.length - suf.length >= 3) { stem = normalize(w.slice(0, -suf.length)); break }
  }
  hit = [normalize(w), stem]
  if (variantCache.size > 20000) variantCache.clear()
  variantCache.set(word, hit)
  return hit
}

function close(t, n) {
  if (!t || !n) return false
  if (t === n) return true
  if (t.length < FUZZY_MIN_LENGTH) return false
  if (n.startsWith(t) || (t.length >= 4 && n.includes(t))) return true
  const limit = allowedEdits(t.length)
  if (!limit || t[0] !== n[0]) return false
  if (editDistance(t, n, limit) <= limit) return true
  // Partly typed: compare with the start of the name word.
  return n.length > t.length && editDistance(t, n.slice(0, t.length), limit) <= limit
}

const matchCache = new Map()
// Whether one typed word is close to one word of a name.
export function wordMatches(typed, nameWord) {
  const key = typed + '\u0000' + nameWord
  let hit = matchCache.get(key)
  if (hit !== undefined) return hit
  const [tWhole, tStem] = wordVariants(typed)
  const [nWhole, nStem] = wordVariants(nameWord)
  // "Vimbai" (vim + bai) vs "Vimalbai" (vimal + bai): the stems.
  hit = close(tWhole, nWhole) || close(tWhole, nStem) || (!!tStem && !!nStem && close(tStem, nStem))
  if (matchCache.size > 50000) matchCache.clear()
  matchCache.set(key, hit)
  return hit
}

export function canBeFuzzy(word) {
  if (!word || /\d/.test(word)) return false
  const w = lettersOnly(word)
  return w in ALIASES || normalize(w).length >= FUZZY_MIN_LENGTH
}

// Whether a typed word is close to one of the words of `text`.
export function fuzzyMatches(word, text) {
  if (!text || !canBeFuzzy(word)) return false
  return (String(text).toLowerCase().match(/[a-z]+/g) || []).some((w) => wordMatches(word, w))
}

// ---- Matching rows ----

const hayOf = (values) => values.filter((v) => v != null && v !== '').map((v) => String(v).toLowerCase())

// Marks each word that may also match by spelling. Pass the result to
// matchesWords instead of the bare words. (`rows` is no longer needed: a
// word is matched by spelling even when someone has it exactly.)
// eslint-disable-next-line no-unused-vars
export function searchPlan(words, rows) {
  return words.map((text) => ({ text, fuzzy: canBeFuzzy(text) }))
}

// words: from searchWords (exact only) or searchPlan (with spelling).
// values: the row's searchable fields.
export function matchesWords(words, values) {
  if (!words.length) return true
  const hay = hayOf(values)
  return words.every((w) => {
    const text = typeof w === 'string' ? w : w.text
    if (hay.some((v) => v.includes(text))) return true
    return typeof w !== 'string' && w.fuzzy && hay.some((v) => fuzzyMatches(text, v))
  })
}

// The rows of `list` matching `text`, exact matches first, then those found
// only by a similar spelling (each part in the list's own order).
// valuesOf(row) gives a row's searchable fields.
export function filterBySearch(list, text, valuesOf) {
  const words = searchWords(text)
  if (!words.length) return list
  const plan = searchPlan(words)
  const exact = []
  const similar = []
  for (const row of list) {
    const values = valuesOf(row)
    if (matchesWords(words, values)) exact.push(row)
    else if (matchesWords(plan, values)) similar.push(row)
  }
  return exact.concat(similar)
}

// Whether a row matching the search does so only through a similar spelling
// (not every word as typed): listed after the exact matches and tagged
// "Similar spelling" (components/SimilarBadge.jsx), like the server's lists.
export function onlySimilar(text, values) {
  const words = searchWords(text)
  return words.length > 0 && !matchesWords(words, values)
}

// `rows` with those found only by a similar spelling moved after the rest,
// each part keeping its own order.
export function exactFirst(rows, isSimilar) {
  const exact = []
  const similar = []
  for (const r of rows) (isSimilar(r) ? similar : exact).push(r)
  return similar.length ? exact.concat(similar) : rows
}
