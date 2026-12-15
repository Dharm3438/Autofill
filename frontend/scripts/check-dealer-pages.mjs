// node scripts/check-dealer-pages.mjs — "Send to dealers" cuts a dealer's
// section into PDF pages only between table rows (src/utils/dealerReportShare.js).
import assert from 'node:assert/strict'
import { pageBreaks, headAt, reportFileName, dealerMessage, REPORT_PAGE_PX } from '../src/utils/dealerReportShare.js'

// Fits on one page: no cut.
assert.deepEqual(pageBreaks(500, 699, [100, 300]), [[0, 500]])
// Cuts at the lowest row that fits, never through a row.
assert.deepEqual(pageBreaks(1500, 699, [100, 300, 650, 690, 720, 1300, 1390]), [[0, 690], [690, 1300], [1300, 1500]])
// No row boundary on the page: cut at the full page height.
assert.deepEqual(pageBreaks(2000, 699, [50]), [[0, 699], [699, 1398], [1398, 2000]])
// A cut that would leave the page less than a quarter full is not used.
assert.deepEqual(pageBreaks(1000, 699, [100]), [[0, 699], [699, 1000]])
// Every page fits.
for (const [a, b] of pageBreaks(5000, REPORT_PAGE_PX, Array.from({ length: 120 }, (_, i) => 40 + i * 41))) {
  assert.ok(b - a <= REPORT_PAGE_PX && b > a)
}

// A page that starts inside a table repeats its header, so it holds less.
const heads = [{ top: 100, bottom: 3000, headTop: 100, headBottom: 140, height: 40 }]
assert.equal(headAt(heads, 120), null) // still in the header itself
assert.equal(headAt(heads, 690), heads[0])
assert.equal(headAt(heads, 3000), null) // past the table
const cuts = Array.from({ length: 70 }, (_, i) => 140 + (i + 1) * 40)
const pages = pageBreaks(3000, 699, cuts, heads)
assert.deepEqual(pages[0], [0, 660])
for (const [a, b] of pages.slice(1)) assert.ok(b - a + 40 <= 699, `page ${a}-${b} leaves room for the header`)

assert.equal(reportFileName('Shree Sai Solar & Co.', 'Pending work', new Date(2026, 11, 15)),
  'Shree_Sai_Solar_Co_Pending_work_15-12-2026.pdf')
const msg = dealerMessage({ dealer: 'Sai Solar', title: '45-day plan', dateText: '15 Dec 2026', lines: ['a', '', 'b'] })
assert.ok(msg.startsWith('Namaste Sai Solar,\n*Rajlaxmi Agency — 45-day plan* (15 Dec 2026)'))
assert.ok(msg.includes('\na\nb\n'))
console.log('dealer report pages: ok')
