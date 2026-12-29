// node scripts/check-plan-filters.mjs — the 45-day plan window's filters
// (Portal, Dealer, Bank loan, Type, Portal stage, View incl. Priority, Collect payment and Work plan, each dealer on own pages) in
// src/utils/printFortyFiveDayPlan.js.
import assert from 'node:assert/strict'
import {
  planItems, filterPlan, planChoices, planByDealer, planTitle, planReportHtml,
  PLAN_FILTER_DEFAULTS, LOAN_ANY, LOAN_NONE, NO_DEALER, typeOf, priorityByDealer,
  collectByDealer, toCollect, workPlan, ownShare, needMore, subsidyOf, subsidyByKw, moneyLeft, stageForPortal,
  planGroupId,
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
// Every stage unless a test picks one (the window itself starts on upload agreement + submit installation).
const F = (o = {}) => ({ ...PLAN_FILTER_DEFAULTS, stage: '', ...o })

assert.equal(names(items), 'ABCDEHKL')
// Portal: on portal (default) / missing / on hold (on the portal or not) / all.
assert.equal(names(filterPlan(items, F())), 'ABCKL')
assert.equal(names(filterPlan(items, F({ portal: 'missing' }))), 'D')
assert.equal(names(filterPlan(items, F({ portal: 'hold' }))), 'EH')
assert.equal(names(filterPlan(items, F({ portal: 'all' }))), 'ABCDEHKL')
// Priority: more than 30 days, never on hold, no portal date left out.
assert.equal(names(filterPlan(items, F({ portal: 'all', view: 'priority' }))), 'ABCD')
assert.equal(names(filterPlan(items, F({ view: 'priority' }))), 'ABC')
// The Priority threshold is changeable: a higher one lists fewer, a lower one more, and it reaches the titles.
const days = (it) => it.days
const maxDays = Math.max(...filterPlan(items, F({ view: 'priority' })).map(days))
assert.equal(filterPlan(items, F({ view: 'priority', priorityDays: maxDays })).length, 0)
assert.ok(filterPlan(items, F({ view: 'priority', priorityDays: 1 })).length >= filterPlan(items, F({ view: 'priority' })).length)
assert.ok(planTitle(F({ view: 'priority', priorityDays: 25 })).includes('25+ days'))
assert.ok(planTitle(F({ view: 'priority' })).includes('30+ days'))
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

// Work plan: job open + payment bar (25k / 50k / 75k, or the own share = total − subsidy when smaller).
const kw = (r, k, extra = {}) => ({ ...r, SOLAR_CAPACITY: k, ...extra })
const wrow = [
  kw(pay(row('W1', { date: '2026-10-20' }), 200000, 30000), 3), // nothing up, ₹30k: structure ready
  kw(pay(row('W2'), 200000, 20000), 3), // ₹20k: structure waits, ₹5k more
  kw(pay(row('W3', { done: 1 }), 200000, 60000), 3), // structure up, ₹60k: wiring ready, panels wait ₹15k
  kw(pay(row('W4', { done: 1, date: '2026-11-30' }), 150000, 72000), 3), // own share 72k paid: wiring + panels, first
  kw(pay(row('W5', { done: 1, type: 'Commercial' }), 300000, 80000), 5), // commercial, no subsidy: panels ready
  kw(pay(row('W6', { done: 1 }), null, 50000), 3), // cost not set: wiring ready, panels wait ₹25k
  kw(pay(row('W7', { done: 4 }), 200000, 200000), 3), // site work done: on no list
  kw(pay(row('W8', { hold: true }), 200000, 200000), 3), // on hold: off
  kw(pay(row('W9', { done: 1 }), 100000, 40000), 2, { subsidy: 60000, subsidy_source: 'portal' }), // own 40k paid: all jobs
]
const witems = planItems(wrow, today)
const wshown = filterPlan(witems, F({ view: 'work' }))
assert.equal(names(wshown), 'W1W2W3W4W5W6W9')
assert.deepEqual(wrow.map((r) => subsidyOf(r)), [78000, 78000, 78000, 78000, 0, 78000, 78000, 78000, 60000])
assert.deepEqual(wrow.slice(0, 6).map(ownShare), [122000, 122000, 122000, 72000, 300000, null])
const wp = Object.fromEntries(workPlan(wshown).map((p) => [p.job.id,
  [p.ready.map((i) => i.row.CONSUMER_NAME).join(' '), p.waiting.map((i) => `${i.row.CONSUMER_NAME}:${needMore(i.row, p.job.id)}`).join(' ')]]))
assert.deepEqual(wp, {
  structure: ['W1', 'W2:5000'],
  wiring: ['W9 W4 W3 W5 W6', ''], // own share paid first (W9 has more days than W4), then most days
  panels: ['W9 W4 W5', 'W3:15000 W6:25000'],
})
const wh = planReportHtml(witems, F({ view: 'work' }), { now: today })
assert.ok(wh.includes('Own share paid</span>') && wh.includes('Needs ₹5,000 more') && wh.includes('Cost not set</span>')
  && wh.includes('Subsidy ₹60,000 (portal)') && wh.includes('Subsidy ₹78,000 (est. by kW)') && wh.includes('Assigned to / date'))
assert.ok(!planReportHtml(witems, F({ view: 'work' }), { now: today, showMoney: false }).includes('<b>W1</b>'))

// Every combination renders, shows exactly the filtered customers, and the
// dealer pages carry their data-dealer.
const now = new Date(2026, 11, 15)
const items0 = items
for (const portal of ['found', 'missing', 'hold', 'all']) {
  for (const view of ['groups', 'list', 'priority', 'collect', 'work']) for (const items of [items0, pitems, witems]) {
    for (const byDealer of [false, true]) {
      for (const loan of ['', LOAN_ANY, LOAN_NONE, 'SBI']) for (const type of ['', 'Residential', 'Commercial']) {
        const f = F({ portal, view, byDealer, loan, type })
        const html = planReportHtml(items, f, { now })
        for (const it of items) {
          const shown = html.includes(`<b>${it.row.CONSUMER_NAME}</b>\n`)
          assert.equal(shown, filterPlan(items, f).includes(it), `${it.row.CONSUMER_NAME} ${JSON.stringify(f)}`)
        }
        if (byDealer && view === 'collect') for (const d of collectByDealer(filterPlan(items, f))) assert.ok(html.includes(`data-dealer="${d.dealer}"`))
        if (byDealer && !['priority', 'collect', 'work'].includes(view)) for (const d of planByDealer(filterPlan(items, f), f)) assert.ok(html.includes(`data-dealer="${d.dealer}"`))
        if (byDealer && view === 'priority') for (const d of priorityByDealer(filterPlan(items, f))) assert.ok(html.includes(`data-dealer="${d.dealer}"`))
        // On hold is never counted with the rest: its rows sit in their own table.
        if (portal === 'all' && !['priority', 'collect', 'work'].includes(view) && filterPlan(items, f).some((i) => i.kind === 'hold')) assert.ok(html.includes('section class="group held"') || html.includes('dgroup held'))
      }
    }
  }
}
// Portal stage: one stage, or "our move" (agreement / installation / subsidy request); none = not on portal.
{
  const staged = planItems(rows.map((r) => ({ ...r, portal_stage: { A: 'agreement', B: 'inspection',
    C: 'subsidy_request', K: 'installation' }[r.CONSUMER_NAME] })), today)
  assert.equal(names(filterPlan(staged, F({ stage: 'inspection' }))), 'B')
  assert.equal(names(filterPlan(staged, F({ stage: 'ours' }))), 'ACK')
  assert.equal(names(filterPlan(staged, F({ stage: 'not_on_portal' }))), 'L')
  const c = planChoices(staged, F({ stage: 'inspection' }))
  assert.equal(c.stageTotal, 5)          // counted under the other filters, not the stage itself
  assert.equal(c.stageOurs, 3)
  assert.equal(c.stageToSubmit, 2)
  // The default: upload agreement + submit installation together.
  const both = PLAN_FILTER_DEFAULTS.stage
  assert.equal(both, 'agreement_installation')
  assert.equal(names(filterPlan(staged, PLAN_FILTER_DEFAULTS)), 'AK')
  assert.equal(planTitle(PLAN_FILTER_DEFAULTS), '45-day plan · Upload agreement + Submit installation')
  assert.equal(stageForPortal(both, 'found', 'missing'), '')       // no stage off the portal: All
  assert.equal(stageForPortal('', 'missing', 'found'), both)       // and back
  assert.equal(stageForPortal('', 'found', 'found'), '')           // All, picked by hand
  assert.equal(stageForPortal('inspection', 'found', 'all'), 'inspection')
  assert.deepEqual(c.stages.map(([k, , n]) => `${k}:${n}`),
    ['agreement:1', 'installation:1', 'inspection:1', 'subsidy_request:1', 'not_on_portal:1'])
  assert.equal(planTitle(F({ stage: 'ours' })), '45-day plan · Portal: our move')
  assert.match(planReportHtml(staged, F({ stage: 'inspection' }), { showMoney: true, now: today }), /Inspection pending/)
}

// Subsidy left + Balance: ₹60,000 from 2 to under 3 kW, ₹78,000 from 3 kW; balance = total − received − subsidy.
{
  assert.deepEqual([0, 1, 2, 2.75, 2.99, 3, 3.3, 10].map(subsidyByKw), [0, 30000, 60000, 60000, 60000, 78000, 78000, 78000])
  const money = (total, got, extra = {}) => moneyLeft({ SOLAR_CAPACITY: 3.3, total_payment: total, received_payment: got,
    remaining_payment: total - got, payment_status: 'due', ...extra })
  assert.deepEqual(money(200000, 50000), { subsidy: 78000, balance: 72000 })
  assert.deepEqual(money(200000, 150000), { subsidy: 50000, balance: 0 })      // past the own share
  assert.deepEqual(money(200000, 200000), { subsidy: 0, balance: 0 })          // fully paid
  assert.deepEqual(money(200000, 0, { INSTALLATION_TYPE: 'Commercial' }), { subsidy: 0, balance: 200000 })
  assert.deepEqual(money(180000, 0, { SOLAR_CAPACITY: 2.75, subsidy: 73500, subsidy_source: 'kw' }), { subsidy: 60000, balance: 120000 })
  assert.deepEqual(money(180000, 0, { SOLAR_CAPACITY: 2.75, subsidy: 73500, subsidy_source: 'portal' }), { subsidy: 73500, balance: 106500 })
  assert.deepEqual(money(0, 10000, { payment_status: 'no_cost' }), { subsidy: 0, balance: 0 })
  assert.match(planReportHtml(items, F({}), { showMoney: true, now: today }), /Subsidy left<\/th><th class="amt">Balance/)
  assert.doesNotMatch(planReportHtml(items, F({}), { showMoney: false, now: today }), /[Ss]ubsidy left/)
}

// A total row ends every group's table, adding up that group only.
{
  const m = (r, total, got) => Object.assign(r, { SOLAR_CAPACITY: 3.3, NO_OF_PANEL: 6, total_payment: total, received_payment: got,
    remaining_payment: Math.max(0, total - got), payment_status: total ? 'due' : 'no_cost' })
  const list = planItems([m(row('T1', { done: 1 }), 200000, 50000), m(row('T2', { done: 1 }), 150000, 0),
    m(row('T3', { done: 1 }), 0, 5000), m(row('T4', { done: 0 }), 100000, 0)], today)
  const totals = (opts) => (planReportHtml(list, F({}), { now: today, ...opts }).match(/<tr class="gtotal">[\s\S]*?<\/tr>/g) || [])
    .map((t) => t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
  assert.deepEqual(totals({ showMoney: true }), [
    'Total · 3 customers 3 inverters · 18 panels 9.9 kW ₹3,50,000 1 cost not set ₹55,000 ₹1,56,000 ₹1,44,000',
    'Total · 1 customer 1 inverter · 6 panels 3.3 kW ₹1,00,000 ₹0 ₹78,000 ₹22,000'])
  assert.ok(totals({ showMoney: false }).every((t) => !t.includes('₹')))
}

// Priority and Collect: a table per group by default (Dealer column, no dealer pages);
// with the tick, dealer pages with a sub-heading per group. Columns line up in every row.
{
  const list = planItems([
    pay(row('G1', { done: 4 }), 200000, 10000), pay(row('G2', { dealer: 'Sai', done: 3 }), 200000, 20000),
    pay(row('G3', { done: 0, date: '2026-10-01' }), 200000, 0), pay(row('G4', { dealer: 'Sai', done: 3, date: '2026-10-15' }), 200000, 5000),
  ], today)
  const width = (tr) => [...tr.matchAll(/<t[dh]\b([^>]*)>/g)].reduce((a, m) => a + Number(/colspan="(\d+)"/.exec(m[1])?.[1] || 1), 0)
  const order = (html) => [...html.matchAll(/<b>(G\d)<\/b>/g)].map((m) => m[1]).join(' ')
  for (const view of ['priority', 'collect']) for (const showMoney of view === 'collect' ? [true] : [true, false]) {
    const g = planReportHtml(list, F({ view }), { now: today, showMoney })
    const d = planReportHtml(list, F({ view, byDealer: true }), { now: today, showMoney })
    assert.equal(order(g), 'G1 G4 G2 G3')
    assert.ok(!g.includes('data-dealer=') && g.includes('<th>Dealer</th>') && g.includes('<th>Group</th>'))
    assert.equal((g.match(/<section class="group">/g) || []).length, 3)
    assert.equal(order(d), 'G1 G3 G4 G2')
    assert.equal((d.match(/<tr class="gsub">/g) || []).length, 3)
    for (const html of [g, d]) for (const t of html.match(/<table>[\s\S]*?<\/table>/g)) {
      const widths = new Set(t.match(/<tr[\s\S]*?<\/tr>/g).map(width))
      assert.equal(widths.size, 1, `${view} columns ${[...widths]}`)
    }
    if (view === 'collect') assert.ok(g.includes('₹1,75,000')) // Group 2's To collect: 80,000 + 95,000
  }
}

// Groups: panels + inverter done → 1, one of them → 2, neither → by jobs left. All 16 combinations.
{
  const SITE = ['structure', 'wiring', 'inverter', 'panels']
  const expected = {
    '----': 5, 'S---': 4, '-W--': 4, 'SW--': 3,
    '--I-': 2, 'S-I-': 2, '-WI-': 2, 'SWI-': 2,
    '---P': 2, 'S--P': 2, '-W-P': 2, 'SW-P': 2,
    '--IP': 1, 'S-IP': 1, '-WIP': 1, 'SWIP': 1,
  }
  assert.equal(Object.keys(expected).length, 16)
  const combo = Object.keys(expected).map((name) => ({ ...row(name),
    steps: KEYS.map((key) => ({ key, status: SITE.includes(key) && name[SITE.indexOf(key)] !== '-' ? 'done' : 'pending' })) }))
  for (const r of combo) assert.equal(planGroupId(r), expected[r.CONSUMER_NAME], r.CONSUMER_NAME)
  const list = planItems(combo, today)
  assert.equal(list.length, 16) // everyone is still listed, once
  for (const it of list) assert.equal(it.group.id, expected[it.row.CONSUMER_NAME])
  // Moved up, but the pending wiring is still named, and still on the Work plan.
  const sip = list.find((i) => i.row.CONSUMER_NAME === 'S-IP')
  assert.deepEqual(sip.left, ['Wiring', 'Docs', 'DCR', 'RTS', 'Net meter'])
  assert.ok(filterPlan(list, F({ view: 'work' })).includes(sip))
  // All paperwork done but wiring not ticked: still listed, in group 1.
  const late = planItems([{ ...row('Z'), steps: KEYS.map((key) => ({ key, status: key === 'wiring' ? 'pending' : 'done' })) }], today)
  assert.deepEqual(late.map((i) => [i.group.id, i.left]), [[1, ['Wiring']]])
  // Any paperwork step done → group 1, whatever the site work; the rest is still "Left:".
  const PAPER = { document_upload: 'Docs', dcr_ready: 'DCR', rts_upload: 'RTS', net_meter: 'Net meter' }
  for (const [paper, label] of Object.entries(PAPER)) {
    const papers = combo.map((r) => ({ ...r,
      steps: r.steps.map((s) => (s.key === paper ? { ...s, status: 'done' } : s)) }))
    const items = planItems(papers, today)
    assert.equal(items.length, 16)
    for (const it of items) {
      assert.equal(it.group.id, 1, `${paper} ${it.row.CONSUMER_NAME}`)
      assert.ok(!it.left.includes(label))
    }
    const none = items.find((i) => i.row.CONSUMER_NAME === '----')
    assert.deepEqual(none.left, ['Structure', 'Wiring', 'Inverter', 'Panels', ...Object.values(PAPER).filter((l) => l !== label)])
    // The work itself isn't done: still on the Work plan's structure list.
    assert.ok(filterPlan(items, F({ view: 'work' })).includes(none))
  }
  // Only an assigned (not done) document step moves nobody.
  const assigned = { ...combo[0], steps: combo[0].steps.map((s) => (s.key === 'dcr_ready' ? { ...s, assigned_to: 'A' } : s)) }
  assert.equal(planGroupId(assigned), 5)
}

console.log('45-day plan filters: ok')
