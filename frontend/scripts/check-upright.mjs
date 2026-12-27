// node frontend/scripts/check-upright.mjs — which way a shot is turned (utils/upright.js)
import assert from 'node:assert/strict'
import { uprightTurn } from '../src/utils/upright.js'

const G = 9.8
assert.equal(uprightTurn(0, G), 0)             // upright
assert.equal(uprightTurn(-G, 0), 90)           // top of the phone to the right, auto-rotate off
assert.equal(uprightTurn(G, 0), 270)           // top to the left, auto-rotate off
assert.equal(uprightTurn(0, -G), 180)
assert.equal(uprightTurn(G, 0, 90), 0)         // the page turned with the phone: picture is already upright
assert.equal(uprightTurn(-G, 0, 270), 0)
assert.equal(uprightTurn(1, 2), 0)             // lying flat
assert.equal(uprightTurn(7, 7), 0)             // between two sides
assert.equal(uprightTurn(null, undefined), 0)
console.log('upright: ok')
