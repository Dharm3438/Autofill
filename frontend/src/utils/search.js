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
// Fuzzy: a word that is found nowhere in the list as typed (see searchPlan) is
// matched loosely instead — both sides spelt one way first (normalize: "aa"/"a",
// "ee"/"i", "sh"/"s", "dh"/"d", "w"/"v", doubled letters…), then a few wrong
// letters allowed (allowedEdits: 0 for 1-3 letters, 1 for 4-6, 2 for 7+).
// So "Chavhan" finds "Chavan", but "Patil" still shows only the Patils when
// there are any. Words with digits are never fuzzy.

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

// ---- Fuzzy matching (same rules as backend/app/services/fuzzy_search.py) ----

const REWRITES = [
  ['aa', 'a'], ['ee', 'i'], ['oo', 'u'], ['ou', 'u'],
  ['sh', 's'], ['th', 't'], ['dh', 'd'], ['bh', 'b'], ['kh', 'k'],
  ['gh', 'g'], ['ph', 'f'], ['ck', 'k'], ['q', 'k'], ['w', 'v'], ['z', 'j'],
]
export const FUZZY_MIN_LENGTH = 4

// One spelling for the ways a name gets written in English.
export function normalize(text) {
  let s = String(text ?? '').toLowerCase().replace(/[^a-z]/g, '')
  for (const [from, to] of REWRITES) s = s.split(from).join(to)
  return s.replace(/(.)\1+/g, '$1')
}

export function allowedEdits(length) {
  if (length < FUZZY_MIN_LENGTH) return 0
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
  return prev[b.length]
}

export function canBeFuzzy(word) {
  return !/\d/.test(word || '') && normalize(word).length >= FUZZY_MIN_LENGTH
}

// Whether a typed word is close to one of the words of `text`.
export function fuzzyMatches(word, text) {
  const w = normalize(word)
  const limit = allowedEdits(w.length)
  if (!w || !text) return false
  for (const raw of String(text).split(/\s+/)) {
    const token = normalize(raw)
    if (!token) continue
    if (token.includes(w)) return true
    if (editDistance(w, token, limit) <= limit) return true
    // Partly typed: compare with the start of the word.
    if (token.length > w.length && editDistance(w, token.slice(0, w.length), limit) <= limit) return true
  }
  return false
}

// ---- Matching rows ----

const hayOf = (values) => values.filter((v) => v != null && v !== '').map((v) => String(v).toLowerCase())

// Marks each word that is found nowhere in `rows` (each row = its searchable
// values) as fuzzy. Pass the result to matchesWords instead of the bare words.
export function searchPlan(words, rows) {
  const hays = rows.map(hayOf)
  return words.map((text) => ({
    text,
    fuzzy: canBeFuzzy(text) && !hays.some((hay) => hay.some((v) => v.includes(text))),
  }))
}

// words: from searchWords (exact only) or searchPlan (with fuzzy).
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

// The rows of `list` matching `text` (exact words first, fuzzy for words found
// nowhere). valuesOf(row) gives a row's searchable fields.
export function filterBySearch(list, text, valuesOf) {
  const words = searchWords(text)
  if (!words.length) return list
  const plan = searchPlan(words, list.map(valuesOf))
  return list.filter((row) => matchesWords(plan, valuesOf(row)))
}
