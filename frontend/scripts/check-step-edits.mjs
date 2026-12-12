// node scripts/check-step-edits.mjs — Manage keeps unsaved edits after a save
// without undoing someone else's tick (src/utils/stepEdits.js).
import assert from 'node:assert/strict'
import { adoptSteps } from '../src/utils/stepEdits.js'

const step = (key, status = 'pending', extra = {}) => ({ key, label: key, status, completed_date: null, performed_by: null, tick_id: null, ...extra })
const edit = (st) => ({ status: st.status, completed_date: st.completed_date || '', performed_by: st.performed_by || '' })
const W = (key, status, extra) => step(key, status, { group: 'wiring', group_label: 'Wiring', ...extra })

const old = [step('structure'), step('panels'), step('inverter'), step('net_meter'), W('acdb'), W('dcdb')]
const edits = Object.fromEntries(old.map((s) => [s.key, edit(s)]))
edits.structure = { status: 'done', completed_date: '2026-12-10', performed_by: '' }   // saving now
edits.inverter = { status: 'done', completed_date: '2026-12-09', performed_by: '' }    // unsaved, untouched elsewhere
edits.net_meter = { status: 'done', completed_date: '2026-12-08', performed_by: '' }   // unsaved, but changed elsewhere
const groupEdits = { wiring: { completed_date: '', performed_by: '' } }

const fresh = [
  step('structure', 'done', { completed_date: '2026-12-10', tick_id: 't1' }),
  step('panels', 'done', { completed_date: '2026-12-11', performed_by: 'Ramesh', tick_id: 't2' }),  // site link ticked it
  step('inverter'),
  step('net_meter', 'done', { completed_date: '2026-12-11', performed_by: 'Suresh', tick_id: 't3' }),
  W('acdb', 'done', { completed_date: '2026-12-11', tick_id: 't4' }), W('dcdb', 'done', { completed_date: '2026-12-11', tick_id: 't4' }),
]
const out = adoptSteps({ steps: old, edits, groupEdits }, fresh, ['structure'])

assert.equal(out.edits.structure.status, 'done')
// The bug: panels kept its old "pending" edit and its Save would untick Ramesh's tick.
assert.deepEqual(out.edits.panels, { status: 'done', completed_date: '2026-12-11', performed_by: 'Ramesh' })
assert.deepEqual(out.edits.inverter, edits.inverter)                                  // own edit kept
assert.deepEqual(out.edits.net_meter, { status: 'done', completed_date: '2026-12-11', performed_by: 'Suresh' })
assert.deepEqual(out.dropped, ['net_meter'])
assert.equal(out.edits.acdb.status, 'done')
assert.deepEqual(out.groupEdits.wiring, { completed_date: '2026-12-11', performed_by: '' })

// A group with unsaved edits that someone else changed is reset too.
const g2 = adoptSteps({ steps: old, edits: { ...Object.fromEntries(old.map((s) => [s.key, edit(s)])), acdb: { status: 'done', completed_date: '', performed_by: '' } },
  groupEdits: { wiring: { completed_date: '2026-12-05', performed_by: '' } } }, fresh, [])
assert.deepEqual(g2.dropped, ['Wiring'])
assert.equal(g2.edits.dcdb.status, 'done')
console.log('step edits: ok')
