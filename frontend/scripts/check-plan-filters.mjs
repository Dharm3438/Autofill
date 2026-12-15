// node scripts/check-plan-filters.mjs — the 45-day plan window's filters
// (Portal, Dealer, Bank loan, Type, View, each dealer on own pages) in
// src/utils/printFortyFiveDayPlan.js.
import assert from 'node:assert/strict'
import {
  planItems, filterPlan, planChoices, planByDealer, planTitle, planReportHtml,
  PLAN_FILTER_DEFAULTS, LOAN_ANY, LOAN_NONE, NO_DEALER, typeOf, dealerSendList,
} from '../src/utils/printFortyFiveDayPlan.js'

const KEYS = ['structure', 'wiring', 'inverter', 'panels', 'document_upload', 'dcr_ready', 'rts_upload', 'net_meter']
const row = (name, { dealer = 'Om', portal = true, loan = null, done = 0, hold = false, category = 'new', date = '2026-11-01', type } = {}) => ({
  CONSUMER_NAME: name, DEALER_NAME: dealer, portal_found: portal, BANK_LOAN: loan, on_hold: hold,
  INSTALLATION_TYPE: type ?? null, customer_category: category, SUBSIDY_APP_DATE: date, REGISTERED_DATE: date,
  steps: KEYS.map((key, i) => ({ key, status: i < done ? 'done' : 'pending' })),
})
const rows = [
  row('A', { done: 0 }),
  row('B', { done: 4, loan: 'SBI', type: 'Residential' }),
  row('C', { dealer: 'Sai', loan: 'Bajaj Finance', date: '2026-10-01', type: 'Commercial' }),
  row('D', { dealer: '', portal: false }),
  row('E', { dealer: 'Sai', portal: false, hold: true, loan: 'sbi', type: 'commercial' }),
  row('F', { done: 8 }), // finished up to the net meter: never listed
  row('G', { category: 'old' }), // old customers: never listed
  row('H', { hold: true }), // on hold but on the portal: never listed
]
const today = new Date(2026, 11, 15)
const items = planItems(rows, today)
const names = (list) => list.map((i) => i.row.CONSUMER_NAME).sort().join('')
const F = (o = {}) => ({ ...PLAN_FILTER_DEFAULTS, ...o })

assert.equal(names(items), 'ABCDE')
// Portal: on portal (default) / missing (new + on hold) / both.
assert.equal(names(filterPlan(items, F())), 'ABC')
assert.equal(names(filterPlan(items, F({ portal: 'missing' }))), 'DE')
assert.equal(names(filterPlan(items, F({ portal: 'both' }))), 'ABCDE')
// Dealer, including "Dealer not set".
assert.equal(names(filterPlan(items, F({ portal: 'both', dealer: 'Sai' }))), 'CE')
assert.equal(names(filterPlan(items, F({ portal: 'both', dealer: NO_DEALER }))), 'D')
// Bank loan: any / none / one bank (case ignored).
assert.equal(names(filterPlan(items, F({ portal: 'both', loan: LOAN_ANY }))), 'BCE')
assert.equal(names(filterPlan(items, F({ portal: 'both', loan: LOAN_NONE }))), 'AD')
assert.equal(names(filterPlan(items, F({ portal: 'both', loan: 'SBI' }))), 'BE')
// Type: blank counts as Residential; "commercial" in any case is Commercial.
assert.equal(typeOf({}), 'Residential')
assert.equal(names(filterPlan(items, F({ portal: 'both', type: 'Residential' }))), 'ABD')
assert.equal(names(filterPlan(items, F({ portal: 'both', type: 'Commercial' }))), 'CE')
assert.deepEqual(planChoices(items, F({ portal: 'both' })).types, [['Residential', 3], ['Commercial', 2]])
// Pickers count under the other filters.
const c = planChoices(items, F({ loan: LOAN_ANY }))
assert.deepEqual(c.dealers, [['Om', 1], ['Sai', 1]])
assert.equal(c.dealerTotal, 2)
assert.ok(planChoices(items, F({ dealer: 'Ghost' })).dealers.some(([d, n]) => d === 'Ghost' && n === 0)) // kept even with nobody
// By dealer: with Both, portal-missing customers go last in each dealer's pages.
const byD = planByDealer(filterPlan(items, F({ portal: 'both' })), F({ portal: 'both' }))
assert.deepEqual(byD.map((d) => [d.dealer, names(d.main), names(d.extra)]),
  [['Om', 'AB', ''], ['Sai', 'C', 'E'], [NO_DEALER, '', 'D']])
assert.equal(planTitle(F({ portal: 'missing', dealer: 'Sai', loan: 'SBI', type: 'Commercial' })), '45-day plan · Portal missing · Sai · Bank loan: SBI · Commercial')

// Every combination renders, shows exactly the filtered customers, and the
// dealer pages carry their data-dealer.
const now = new Date(2026, 11, 15)
for (const portal of ['found', 'missing', 'both']) {
  for (const view of ['groups', 'list']) {
    for (const byDealer of [false, true]) {
      for (const loan of ['', LOAN_ANY, LOAN_NONE, 'SBI']) for (const type of ['', 'Residential', 'Commercial']) {
        const f = F({ portal, view, byDealer, loan, type })
        const html = planReportHtml(items, f, { now })
        for (const it of items) {
          const shown = html.includes(`<b>${it.row.CONSUMER_NAME}</b>\n`)
          assert.equal(shown, filterPlan(items, f).includes(it), `${it.row.CONSUMER_NAME} ${JSON.stringify(f)}`)
        }
        if (byDealer) for (const d of planByDealer(filterPlan(items, f), f)) assert.ok(html.includes(`data-dealer="${d.dealer}"`))
      }
    }
  }
}
// Send to dealers: only with the tick; one entry per dealer shown, title without the dealer.
assert.deepEqual(dealerSendList(items, F({ portal: 'both' })).dealers, [])
const send = dealerSendList(items, F({ portal: 'both', byDealer: true, loan: LOAN_ANY }), { dealerPhones: { Sai: '9876543210' } })
assert.equal(send.title, '45-day plan · Both · Bank loan (any bank)')
assert.deepEqual(send.dealers.map((d) => [d.dealer, d.phone, d.count]), [['Om', undefined, '1 customer'], ['Sai', '9876543210', '2 customers']])
assert.ok(send.dealers[1].lines.includes('Not on the portal yet: 1'))
assert.equal(dealerSendList(items, F({ portal: 'missing', byDealer: true, dealer: 'Sai' })).dealers[0].lines[0], 'Not on the portal yet: *1*')
console.log('45-day plan filters: ok')
