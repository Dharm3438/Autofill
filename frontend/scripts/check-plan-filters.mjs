// node scripts/check-plan-filters.mjs — the 45-day plan window's filters
// (Portal, Dealer, Bank loan, Type, View incl. Priority and Collect payment, each dealer on own pages) in
// src/utils/printFortyFiveDayPlan.js.
import assert from 'node:assert/strict'
import {
  planItems, filterPlan, planChoices, planByDealer, planTitle, planReportHtml,
  PLAN_FILTER_DEFAULTS, LOAN_ANY, LOAN_NONE, NO_DEALER, typeOf, priorityByDealer,
  collectByDealer, toCollect,
} from '../src/utils/printFortyFiveDayPlan.js'

const KEYS = ['structure', 'wiring', 'inverter', 'panels', 'document_upload', 'dcr_ready', 'rts_upload', 'net_meter']
const row = (name, { dealer = 'Om', portal = true, loan = null, done = 0, hold = false, category = 'new', date = '2026-11-01', type, subsidy = false } = {}) => ({
  CONSUMER_NAME: name, DEALER_NAME: dealer, portal_found: portal, BANK_LOAN: loan, on_hold: hold,
  INSTALLATION_TYPE: type ?? null, customer_category: category, SUBSIDY_APP_DATE: date, REGISTERED_DATE: date,
  steps: [...KEYS.map((key, i) => ({ key, status: i < done ? 'done' : 'pending' })),
    { key: 'subsidy_received', status: subsidy ? 'done' : 'pending' }],
})
const rows = [
  row('A', { done: 0 }),
  row('B', { done: 4, loan: 'SBI', type: 'Residential' }),
  row('C', { dealer: 'Sai', loan: 'Bajaj Finance', date: '2026-10-01', type: 'Commercial' }),
  row('D', { dealer: '', portal: false }),
  row('E', { dealer: 'Sai', portal: false, hold: true, loan: 'sbi', type: 'commercial' }),
  row('F', { done: 8 }), // finished up to the net meter: never listed
  row('G', { category: 'old' }), // old customers: never listed
  row('H', { hold: true, date: '2026-12-10' }), // on hold, on the portal: On hold list only
  row('I', { done: 6, subsidy: true }), // subsidy in: never listed, steps left or not
  row('J', { hold: true, category: 'old', portal: false }), // old, on hold: never listed
  row('K', { dealer: 'Sai', date: '2026-11-20' }), // 25 days: not on Priority
  row('L', { dealer: 'Sai', date: null }), // no portal date: not on Priority
]
const today = new Date(2026, 11, 15)
const items = planItems(rows, today)
const names = (list) => list.map((i) => i.row.CONSUMER_NAME).sort().join('')
const F = (o = {}) => ({ ...PLAN_FILTER_DEFAULTS, ...o })

assert.equal(names(items), 'ABCDEHKL')
// Portal: on portal (default) / missing / on hold (on the portal or not) / all.
assert.equal(names(filterPlan(items, F())), 'ABCKL')
assert.equal(names(filterPlan(items, F({ portal: 'missing' }))), 'D')
assert.equal(names(filterPlan(items, F({ portal: 'hold' }))), 'EH')
assert.equal(names(filterPlan(items, F({ portal: 'all' }))), 'ABCDEHKL')
// Priority: more than 30 days, never on hold, no portal date left out.
assert.equal(names(filterPlan(items, F({ portal: 'all', view: 'priority' }))), 'ABCD')
assert.equal(names(filterPlan(items, F({ view: 'priority' }))), 'ABC')
// Dealer order: most past 45 days first (Sai: C at 75 days; Om: A, B at 44), "Dealer not set" last.
assert.deepEqual(priorityByDealer(filterPlan(items, F({ portal: 'all', view: 'priority' })))
  .map((d) => [d.dealer, d.items.map((i) => i.row.CONSUMER_NAME).join('')]),
[['Sai', 'C'], ['Om', 'AB'], [NO_DEALER, 'D']])
// Dealer, including "Dealer not set".
assert.equal(names(filterPlan(items, F({ portal: 'all', dealer: 'Sai' }))), 'CEKL')
assert.equal(names(filterPlan(items, F({ portal: 'all', dealer: NO_DEALER }))), 'D')
// Bank loan: any / none / one bank (case ignored).
assert.equal(names(filterPlan(items, F({ portal: 'all', loan: LOAN_ANY }))), 'BCE')
assert.equal(names(filterPlan(items, F({ portal: 'all', loan: LOAN_NONE }))), 'ADHKL')
assert.equal(names(filterPlan(items, F({ portal: 'all', loan: 'SBI' }))), 'BE')
// Type: blank counts as Residential; "commercial" in any case is Commercial.
assert.equal(typeOf({}), 'Residential')
assert.equal(names(filterPlan(items, F({ portal: 'all', type: 'Residential' }))), 'ABDHKL')
assert.equal(names(filterPlan(items, F({ portal: 'all', type: 'Commercial' }))), 'CE')
assert.deepEqual(planChoices(items, F({ portal: 'all' })).types, [['Residential', 6], ['Commercial', 2]])
// Pickers count under the other filters.
const c = planChoices(items, F({ loan: LOAN_ANY }))
assert.deepEqual(c.dealers, [['Om', 1], ['Sai', 1]])
assert.equal(c.dealerTotal, 2)
assert.ok(planChoices(items, F({ dealer: 'Ghost' })).dealers.some(([d, n]) => d === 'Ghost' && n === 0)) // kept even with nobody
// By dealer: with All, portal-missing then on-hold customers go last in each dealer's pages.
const byD = planByDealer(filterPlan(items, F({ portal: 'all' })), F({ portal: 'all' }))
assert.deepEqual(byD.map((d) => [d.dealer, names(d.main), names(d.extra), names(d.held)]),
  [['Om', 'AB', '', 'H'], ['Sai', 'CKL', '', 'E'], [NO_DEALER, '', 'D', '']])
assert.equal(planTitle(F({ portal: 'missing', dealer: 'Sai', loan: 'SBI', type: 'Commercial' })), '45-day plan · Portal missing · Sai · Bank loan: SBI · Commercial')

// Collect payment: more than 15 days, under ₹1 lakh received (or the total if smaller), never on hold.
const pay = (r, total, received) => ({ ...r, payment_status: total == null ? 'no_cost' : received >= total ? 'paid' : 'partial',
  total_payment: total ?? 0, received_payment: received, remaining_payment: total == null ? 0 : Math.max(0, total - received) })
const prow = [
  pay(row('M', { date: '2026-11-25' }), 200000, 25000), // 20 days, ₹25k: collect ₹75k
  pay(row('N', { date: '2026-11-01' }), 200000, 120000), // ₹1.2L in: off
  pay(row('O', { dealer: 'Sai', date: '2026-11-25' }), null, 0), // cost not set: collect ₹1L
  pay(row('P', { date: '2026-11-01' }), 80000, 80000), // small system fully paid: off
  pay(row('Q', { dealer: 'Sai', date: '2026-11-01' }), 80000, 50000), // 44 days, collect ₹30k
  pay(row('R', { hold: true, date: '2026-11-01' }), 200000, 0), // on hold: off
  pay(row('S', { date: '2026-12-05' }), 200000, 0), // 10 days: not yet
  pay(row('T', { date: null }), 200000, 0), // no portal date: off
  pay(row('U', { dealer: 'Sai', portal: false, date: '2026-11-25' }), 150000, 99999), // portal missing: ₹1 short
]
const pitems = planItems(prow, today)
assert.equal(names(filterPlan(pitems, F({ view: 'collect' }))), 'MOQ')
assert.equal(names(filterPlan(pitems, F({ view: 'collect', portal: 'all' }))), 'MOQU')
assert.deepEqual(prow.filter((r) => 'MOQU'.includes(r.CONSUMER_NAME)).map(toCollect), [75000, 100000, 30000, 1])
// Dealer order: most to collect first (Sai ₹1,30,001 > Om ₹75,000).
assert.deepEqual(collectByDealer(filterPlan(pitems, F({ view: 'collect', portal: 'all' })))
  .map((d) => [d.dealer, d.items.map((i) => i.row.CONSUMER_NAME).join(''), d.due]),
[['Sai', 'QOU', 130001], ['Om', 'M', 75000]])
// Overlap kept, with a badge on each sheet.
const ch = planReportHtml(pitems, F({ view: 'collect' }), { now: today })
assert.ok(ch.includes('Cost not set</span>') && ch.includes('Also 30+ (priority)</span>'))
const ph = planReportHtml(pitems, F({ view: 'priority' }), { now: today })
assert.ok(ph.includes('<b>Q</b>') && ph.includes('Under ₹1L paid</span>') && !ph.includes('<b>R</b>'))
assert.ok(!planReportHtml(pitems, F({ view: 'collect' }), { now: today, showMoney: false }).includes('<b>M</b>'))

// Every combination renders, shows exactly the filtered customers, and the
// dealer pages carry their data-dealer.
const now = new Date(2026, 11, 15)
const items0 = items
for (const portal of ['found', 'missing', 'hold', 'all']) {
  for (const view of ['groups', 'list', 'priority', 'collect']) for (const items of [items0, pitems]) {
    for (const byDealer of [false, true]) {
      for (const loan of ['', LOAN_ANY, LOAN_NONE, 'SBI']) for (const type of ['', 'Residential', 'Commercial']) {
        const f = F({ portal, view, byDealer, loan, type })
        const html = planReportHtml(items, f, { now })
        for (const it of items) {
          const shown = html.includes(`<b>${it.row.CONSUMER_NAME}</b>\n`)
          assert.equal(shown, filterPlan(items, f).includes(it), `${it.row.CONSUMER_NAME} ${JSON.stringify(f)}`)
        }
        if (view === 'collect') for (const d of collectByDealer(filterPlan(items, f))) assert.ok(html.includes(`data-dealer="${d.dealer}"`))
        if (byDealer && view !== 'priority' && view !== 'collect') for (const d of planByDealer(filterPlan(items, f), f)) assert.ok(html.includes(`data-dealer="${d.dealer}"`))
        if (view === 'priority') for (const d of priorityByDealer(filterPlan(items, f))) assert.ok(html.includes(`data-dealer="${d.dealer}"`))
        // On hold is never counted with the rest: its rows sit in their own table.
        if (portal === 'all' && view !== 'priority' && view !== 'collect' && filterPlan(items, f).some((i) => i.kind === 'hold')) assert.ok(html.includes('section class="group held"') || html.includes('dgroup held'))
      }
    }
  }
}
console.log('45-day plan filters: ok')
