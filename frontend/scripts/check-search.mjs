// Checks frontend/src/utils/search.js against the fuzzy cases the Python tests
// use (backend/tests/fuzzy_search_cases.json), so the two copies agree.
// Run from the repository root or frontend/:  node frontend/scripts/check-search.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { normalize, fuzzyMatches, filterBySearch } from '../src/utils/search.js'

const here = dirname(fileURLToPath(import.meta.url))
const cases = JSON.parse(readFileSync(join(here, '../../backend/tests/fuzzy_search_cases.json'), 'utf8'))
let failed = 0
const check = (ok, label) => { if (!ok) { failed++; console.error('FAIL', label) } }

for (const [text, want] of cases.normalize) check(normalize(text) === want, `normalize(${text}) = ${normalize(text)}, want ${want}`)
for (const [word, name, want] of cases.matches) check(fuzzyMatches(word, name) === want, `fuzzyMatches(${word}, ${name}) != ${want}`)

// Similar spellings always count; exact matches come first.
const people = ['Ravindra Govind Chavan', 'Ramesh Patel', 'Sunil Patil', 'Ganesh Shinde',
  'Vimalbai Chaudhari', 'Anil Chowdhary', 'Sunil Chaudhary']
const names = (q) => filterBySearch(people, q, (n) => [n]).join(' | ')
check(names('Chavhan') === 'Ravindra Govind Chavan', 'Chavhan')
check(names('Patil') === 'Sunil Patil | Ramesh Patel', 'Patil: exact first, then Patel')
check(names('Sunil Paatil') === 'Sunil Patil', 'Sunil Paatil')
check(names('Chaudhary') === 'Sunil Chaudhary | Vimalbai Chaudhari | Anil Chowdhary', 'Chaudhary: every spelling, exact first')
check(names('Vimbai') === 'Vimalbai Chaudhari', 'Vimbai')
check(names('9876') === '', 'numbers stay exact')

console.log(failed ? `${failed} failed` : 'search.js: all cases pass')
process.exit(failed ? 1 : 0)
