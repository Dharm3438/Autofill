// node frontend/scripts/check-serial-edits.mjs
import assert from 'node:assert/strict'
import { keepTyped } from '../src/utils/serialEdits.js'

assert.equal(keepTyped('ABC', '', null), 'ABC')        // typing while a background answer lands
assert.equal(keepTyped('W12', 'W1', 'W1'), 'W12')      // correcting a saved serial
assert.equal(keepTyped('', 'W1', 'W1'), '')            // box cleared, not saved yet
assert.equal(keepTyped('w12', '', 'W12'), 'W12')       // just saved: the server's text
assert.equal(keepTyped('W1', 'W1', 'W9'), 'W9')        // not edited: follow the server
assert.equal(keepTyped('W12', 'W1', 'W9'), 'W9')       // someone else changed it: show theirs
assert.equal(keepTyped(undefined, undefined, 'W1'), 'W1')   // first load
console.log('serial edits: ok')
