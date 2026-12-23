// node scripts/check-serial-grid.mjs — panel serials on the bank letter and the
// guarantee certificate never run into each other (serialGrid in src/utils/pdfOps.js).
import assert from 'node:assert/strict'
import { newPdfDoc, serialGrid, textTools } from '../src/utils/pdfOps.js'

const { reg, bold } = await newPdfDoc()
const t = textTools([], reg, bold)
const PAGES = {
  letter: { room: (c) => 483 / c - 40, sizeFor: () => 10, maxRows: 10 },
  certificate: { room: (c) => 315 / c - 19, sizeFor: () => 8.5, maxRows: 7 },
}
const list = (n, len) => Array.from({ length: n }, (_, i) => `UTHXB16LKZ630B${'0'.repeat(20)}`.slice(0, len - 2) + String(i + 10))

for (const [page, opts] of Object.entries(PAGES)) {
  for (const len of [12, 16, 20, 24, 30]) {
    for (let n = 1; n <= 20; n++) {
      const serials = list(n, len)
      const g = serialGrid(t, serials, opts)
      const where = `${page}: ${n} serials of ${len}`
      assert.ok(g.cols * g.rows >= n, `${where}: no room for all`)
      assert.ok(g.rows <= opts.maxRows, `${where}: too many rows`)
      for (const s of serials) assert.ok(t.widthOf(s, 'bold', g.size) <= opts.room(g.cols) + 0.01, `${where}: overlaps`)
      if (len <= 20) assert.ok(g.size >= 7, `${where}: too small to read (${g.size})`)
    }
  }
}
// 4 panels with 20-letter serials (they used to be one unreadable row): 2 × 2 at full size.
assert.deepEqual(serialGrid(t, list(4, 20), PAGES.letter), { cols: 2, rows: 2, size: 10 })
assert.deepEqual(serialGrid(t, list(4, 20), PAGES.certificate), { cols: 2, rows: 2, size: 8.5 })
// Short serials keep the 3 columns.
assert.equal(serialGrid(t, list(6, 16), PAGES.letter).cols, 3)
assert.equal(serialGrid(t, [], PAGES.letter).rows, 1)
console.log('serial grid: all checks passed')
