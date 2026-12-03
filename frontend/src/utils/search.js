// The search box rules, for pages that filter in the browser (the Today page).
// A copy of search_words / search_query in backend/app/models/customer.py:
// change both together.
//
// The text is split into words; a customer matches when EVERY word appears in
// one of its fields, in any order, ignoring case. "Ravindra Chavan" finds
// "Ravindra Govind Chavan". A number typed with spaces or dashes
// ("98765 43210", "1234-5678") becomes one run of digits, since stored numbers
// are digits only.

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

// words: from searchWords. values: the customer's searchable fields.
export function matchesWords(words, values) {
  if (!words.length) return true
  const hay = values.filter((v) => v != null && v !== '').map((v) => String(v).toLowerCase())
  return words.every((w) => hay.some((v) => v.includes(w)))
}
