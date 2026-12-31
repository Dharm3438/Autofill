// "45-day plan" printout (Installations page → 45-day plan): the one
// work-planning report. It opens in its own tab with a filter bar; every filter
// redraws the report at once in the browser (no new request) and is
// remembered per device (localStorage `plan45.filters`; the dealer starts from
// the page's Dealer filter instead).
//
//   Portal     On portal (default) / Portal missing / On hold / All
//   Dealer     All dealers / one dealer
//   Bank loan  All / Bank loan (any bank) / No bank loan / one bank
//   Type       All / Residential / Commercial (blank = Residential)
//   Portal stage  Upload agreement + Submit installation (default) / All / Our
//              move on the portal (any) / one stage (portal_stage,
//              utils/portalStage.js; set by the Portal page's MIS upload).
//              The default goes with Portal = On portal only: picking another
//              Portal choice switches it to All (`stageForPortal`), since
//              portal-missing customers have no stage.
//   View       Groups (default) / List (one table, most days first) /
//              Priority (only customers more than 30 days past the portal
//              date, in the same groups, an empty Action / remarks column) /
//              Collect payment (payments users only: more than 15 days past the
//              portal date and less than ₹1,00,000 received — or less than the
//              total when the system costs under ₹1 lakh; same layout, a
//              "To collect" column, "Cost not set" for customers without a total)
//              Work plan (payments users only: what can be done today with the
//              money in hand — three job lists, each customer on every list
//              whose job is open and whose payment reaches its bar:
//                Structure          structure not up        ₹25,000 received
//                Wiring & inverter  structure up, wiring /  ₹50,000
//                                   inverter not done
//                Panels             structure up, panels    ₹75,000
//                                   not in
//              each bar capped at the customer's own share = total − subsidy
//              (the subsidy comes after the work, so nobody pays it first;
//              `subsidy` on the row: the portal's amount, else ₹0 Commercial,
//              else by kW, subsidyByKw). Own share paid first, then most
//              days. Under each list, "Waiting for money": the job is open but
//              the bar isn't reached, with how much more is needed.)
//   A customer on both sheets stays on both: Collect marks "Also 30+
//   (priority)", Priority marks "Under ₹1L paid".
//   ☐ Each dealer on own pages   page 1 = one line per dealer, then each
//                                dealer on pages of their own (Priority and
//                                Collect: most past 45 days / most to collect
//                                first, one table with a sub-heading per group)
//
// Who is listed: every new customer whose work up to the net meter isn't
// finished and whose Subsidy Received isn't ticked. Old customers never.
// Each is one of three kinds (`kindOf`): on the portal, portal missing
// (`portal_found`, the portal's application list) or on hold (admins only,
// on the portal or not, marked with who / when / why). On-hold customers are
// only shown in their own list (Portal = On hold, or last under All) and are
// never counted in the 45-day numbers, tiles or totals; Priority leaves them
// out. Target: everything done within 45 days of the portal date
// (SUBSIDY_APP_DATE).
//
// Groups (`planGroupId`; by the four site jobs: Structure, Wiring, Inverter,
// Panels). Any paperwork step done (PAPER_JOBS: Docs, DCR, RTS, net meter) puts
// the customer in group 1. Papers can start once the panels or the inverter are
// in, so those two decide next, whatever else is pending ("Left:" still names it):
//   1. Documents started, or panels and inverter both done
//   2. One site job left        (panels or inverter done, the other pending)
//   Neither done → by how many of the four are left:
//   3. Two site jobs left       (structure and wiring done)
//   4. Three site jobs left     (usually only the structure is up)
//   5. Not started
// Customers with all four site jobs and all four paperwork steps done, or with
// Subsidy Received ticked, are left out. Inside a group / list: most days since the portal date first; no portal
// date last (no day count; oldest registered first, "Registered <date>").
// With Portal = Both, the portal-missing customers come after the others in a
// last "Portal missing" table (a sub-heading per group in the Groups view).
//
// Money columns: Total, Received, Subsidy left, Balance. Nobody listed has their
// subsidy in yet, so Balance = total − received − subsidy: what the customer
// still pays from their own pocket (`moneyLeft`; the four always add up).
//
// Rows come from GET /api/installations/overview?all=true&category=new (+
// category=on_hold for admins), loaded by the tab itself:
// pages/InstallationPrintPage.jsx.

import { STAGES, stageOf, DEFAULT_STAGE_FILTER, STAGE_FILTER_LABEL, TO_SUBMIT_STAGES } from './portalStage.js'
import { updatedHtml } from './printInstallations.js'
import { PORTAL_TARGET_DAYS, PORTAL_WARN_DAYS } from './portalDays.js'

// Priority view: customers more than this many days past the portal date.
// Changeable from the plan window's "Priority days" box (`f.priorityDays`); the report
// functions copy it here first (`syncPriority`) so every label and filter reads one value.
export let PRIORITY_DAYS = PORTAL_WARN_DAYS
export const PRIORITY_MIN = 1
export const PRIORITY_MAX = 200
/** A whole number of days from 1 to 200, else the default (30). */
export const cleanPriorityDays = (v) => {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n >= PRIORITY_MIN && n <= PRIORITY_MAX ? n : PORTAL_WARN_DAYS
}
const syncPriority = (f) => { PRIORITY_DAYS = cleanPriorityDays(f?.priorityDays) }

// Collect payment view: more than this many days past the portal date …
export const COLLECT_DAYS = 15
// … and less than this received (₹1,00,000, or the total if it is smaller).
export const COLLECT_TARGET = 100000

// Work plan view: the jobs, each with the payment that lets it start.
export const WORK_JOBS = [
  { id: 'structure', title: 'Structure', bar: 25000, note: 'Structure not up yet.' },
  { id: 'wiring', title: 'Wiring & inverter', bar: 50000, note: 'Structure up; wiring or inverter not done.' },
  { id: 'panels', title: 'Panels', bar: 75000, note: 'Structure up; panels not in.' },
]

export const NO_DEALER = 'Dealer not set'

// The four site jobs the groups are built on ("Wiring" = the Solar Wiring step).
export const SITE_JOBS = [
  { key: 'structure', label: 'Structure' },
  { key: 'wiring', label: 'Wiring' },
  { key: 'inverter', label: 'Inverter' },
  { key: 'panels', label: 'Panels' },
]

// After the site work: what must still happen within the 45 days.
export const PAPER_JOBS = [
  { key: 'document_upload', label: 'Docs' },
  { key: 'dcr_ready', label: 'DCR' },
  { key: 'rts_upload', label: 'RTS' },
  { key: 'net_meter', label: 'Net meter' },
]

// Every checklist step, as boxes (same short codes as the Installations row).
export const STEP_BOXES = [
  { key: 'structure', short: 'S', label: 'Solar Structure' },
  { key: 'painting', short: 'C', label: 'Colour' },
  { key: 'cement_grouting', short: 'G', label: 'Cement Grouting' },
  { key: 'wiring', short: 'W', label: 'Solar Wiring' },
  { key: 'earthing_la', short: 'EL', label: 'Earthing + LA' },
  { key: 'acdb', short: 'A', label: 'ACDB' },
  { key: 'dcdb', short: 'D', label: 'DCDB' },
  { key: 'generation_meter', short: 'M', label: 'Generation Meter' },
  { key: 'inverter', short: 'I', label: 'Inverter' },
  { key: 'panels', short: 'P', label: 'Solar Panels' },
  { key: 'document_upload', short: 'DU', label: 'Documents Ready' },
  { key: 'dcr_ready', short: 'DR', label: 'DCR Ready' },
  { key: 'rts_upload', short: 'RTS', label: 'RTS Upload' },
  { key: 'net_meter', short: 'N', label: 'Net Meter' },
  { key: 'subsidy_received', short: 'SR', label: 'Subsidy Received' },
]

export const PLAN_GROUPS = [
  { id: 1, title: 'Documents started, or panels & inverter done',
    note: 'Finish Docs, DCR, RTS and the net meter. Site work on the "Left:" line: tick it in Manage if it is already done.' },
  { id: 2, title: 'One site job left — panels or inverter done',
    note: 'One of panels / inverter is done, the other is pending: start the documents. Wiring, if pending too, is on the "Left:" line.' },
  { id: 3, title: 'Two site jobs left',
    note: 'Structure and wiring done — inverter and panels left, no documents yet.' },
  { id: 4, title: 'Three site jobs left',
    note: 'Inverter, panels and one more job left — mostly only the structure is up.' },
  { id: 5, title: 'Not started',
    note: 'None of structure / wiring / inverter / panels done yet, no documents either.' },
]

const fmtINR = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`

function fmtDate(d) {
  if (!d) return ''
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d))
  return m ? `${m[3]}-${m[2]}-${m[1]}` : String(d)
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]))
}

// Whole days from "YYYY-MM-DD" to `today` (local midnight Date), or null.
function daysSince(day, today) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ''))
  if (!m) return null
  const then = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Math.round((today - then) / 86400000)
}

// "DD-MM-YYYY" of portal date + 45 days.
function dueDate(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ''))
  if (!m) return ''
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + PORTAL_TARGET_DAYS)
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getDate())}-${p(d.getMonth() + 1)}-${d.getFullYear()}`
}

const isDone = (row, key) => (row.steps || []).some((s) => s.key === key && s.status === 'done')

/** 'hold' (on hold, on the portal or not) | 'found' (on the portal) | 'missing'. */
export const kindOf = (row) => (row.on_hold ? 'hold' : row.portal_found ? 'found' : 'missing')

function tone(days) {
  if (days == null) return 'none'
  if (days > PORTAL_TARGET_DAYS) return 'bad'
  if (days > PORTAL_WARN_DAYS) return 'warn'
  return 'ok'
}

/**
 * The plan group (PLAN_GROUPS id) of one customer: any paperwork step done
 * (Docs, DCR, RTS, net meter) → 1, whatever site work is not ticked; panels and
 * inverter both done → 1, one of them → 2 (even with wiring or structure not ticked),
 * neither → by how many of the four site jobs are left (3, 4, 5). Pure.
 */
export function planGroupId(row) {
  if (PAPER_JOBS.some((j) => isDone(row, j.key))) return 1
  const fitted = ['panels', 'inverter'].filter((k) => isDone(row, k)).length
  if (fitted) return fitted === 2 ? 1 : 2
  return SITE_JOBS.filter((j) => !isDone(row, j.key)).length + 1
}

/**
 * Sort rows into the five groups. Pure; `today` is a local-midnight Date.
 * Returns PLAN_GROUPS with `items` [{row, days, left: [labels]}], each most
 * days first (no portal date last), then name.
 */
export function groupFortyFiveDayPlan(rows, today, { portal = 'found' } = {}) {
  const groups = PLAN_GROUPS.map((g) => ({ ...g, items: [] }))
  for (const row of rows || []) {
    if (row.customer_category === 'old') continue // new customers only, on hold too
    if (kindOf(row) !== portal) continue
    if (isDone(row, 'subsidy_received')) continue // subsidy in: finished
    const siteLeft = SITE_JOBS.filter((j) => !isDone(row, j.key))
    const paperLeft = PAPER_JOBS.filter((j) => !isDone(row, j.key))
    if (!siteLeft.length && !paperLeft.length) continue // finished up to the net meter
    const group = groups.find((g) => g.id === planGroupId(row))
    group.items.push({
      row,
      days: daysSince(row.SUBSIDY_APP_DATE, today),
      left: [...siteLeft, ...paperLeft].map((j) => j.label),
    })
  }
  for (const g of groups) g.items.sort(planOrder)
  return groups
}

// Most days first; no portal date last, oldest registered first among them.
function planOrder(a, b) {
  return (b.days ?? -1e9) - (a.days ?? -1e9)
    || (a.days == null && String(a.row.REGISTERED_DATE || '9999')
      .localeCompare(String(b.row.REGISTERED_DATE || '9999')))
    || String(a.row.CONSUMER_NAME || '').localeCompare(String(b.row.CONSUMER_NAME || ''))
}

/**
 * The 45-day plan's customers in one list, no groups: most days since the
 * portal date first (no portal date last), then name. Pure.
 * Returns [{row, days, left, group}] (`group` = the plan group it would be in).
 */
export function flatFortyFiveDayPlan(rows, today, { portal = 'found' } = {}) {
  return groupFortyFiveDayPlan(rows, today, { portal })
    .flatMap((g) => g.items.map((it) => ({ ...it, group: g })))
    .sort(planOrder)
}

// One small box per step under the customer's name: filled green = done,
// amber = still to do but assigned to a worker, white with a red edge = still
// to do (the short code in all, so it reads in black and white). Same colours
// as the Installations page's step boxes.
const stepOf = (row, key) => (row.steps || []).find((s) => s.key === key)

function stepChips(row) {
  return `<div class="chips">${STEP_BOXES.map((s) => {
    if (isDone(row, s.key)) return `<span class="chip done" title="${esc(s.label)}: done">${esc(s.short)}</span>`
    const who = stepOf(row, s.key)?.assigned_to
    return who
      ? `<span class="chip assigned" title="${esc(s.label)}: assigned to ${esc(who)}">${esc(s.short)}</span>`
      : `<span class="chip" title="${esc(s.label)}: to do">${esc(s.short)}</span>`
  }).join('')}</div>`
}

const clean = (v) => String(v ?? '').trim()

// Two short lines for one row: the inverter ("UTL 3 kW") and the panels
// ("Waaree 550×6"), each with whether it is in. Missing details show in red.
function equipmentHtml(row) {
  const missing = (what) => `<span class="miss">${what}?</span>`
  const inv = `${clean(row.INVERTER_MAKE) ? esc(row.INVERTER_MAKE) : missing('Make')} ${
    row.INVERTER_CAPACITY ? `${esc(row.INVERTER_CAPACITY)} kW` : missing('kW')}`
  const pnl = `${clean(row.PANEL_COMPANY) ? esc(row.PANEL_COMPANY) : missing('Make')} ${
    row.PANEL_WATT ? esc(row.PANEL_WATT) : missing('W')}×${row.NO_OF_PANEL ? esc(row.NO_OF_PANEL) : missing('Qty')}`
  const state = (done) => (done
    ? '<span class="st in">✓ Installed</span>'
    : '<span class="st todo">To install</span>')
  return `<div class="eq">${inv} ${state(isDone(row, 'inverter'))}</div>
    <div class="eq">${pnl} ${state(isDone(row, 'panels'))}</div>`
}

// Residential / Commercial (INSTALLATION_TYPE); blank counts as Residential.
export const typeOf = (row) => (clean(row.INSTALLATION_TYPE).toLowerCase() === 'commercial' ? 'Commercial' : 'Residential')

function typeTag(row) {
  return typeOf(row) === 'Commercial'
    ? '<span class="tag com" title="Commercial">C</span>'
    : '<span class="tag res" title="Residential">R</span>'
}

// Where the application stands on the portal (portal_stage on the overview
// rows); "not on portal" is left out: the Portal missing grouping says it.
function inspectionTag(row) {
  const s = stageOf(row)
  if (!row.portal_stage || s.key === 'not_on_portal') return ''
  return `<span class="tag insp-${s.owner}">${esc(s.label)}</span>`
}

function holdTag(row) {
  if (!row.on_hold) return ''
  const h = row.hold || {}
  const since = fmtDate(String(h.since || '').slice(0, 10))
  const tip = [since && `since ${since}`, h.by_name && `by ${h.by_name}`].filter(Boolean).join(' ')
  return `<span class="tag hold"${tip ? ` title="${esc(tip)}"` : ''}>On hold</span>`
}

function holdLine(row) {
  if (!row.on_hold || !row.hold) return ''
  const h = row.hold
  const since = fmtDate(String(h.since || '').slice(0, 10))
  const bits = [since && `since ${esc(since)}`, h.by_name && `by ${esc(h.by_name)}`, h.reason && `— ${esc(h.reason)}`]
    .filter(Boolean).join(' ')
  return bits ? `<div class="hold-line">On hold ${bits}</div>` : ''
}

function rowHtml(it, n, { showMoney, showDealer = true, remarks = false, markMissing = false, collect = false, badges = null, work = null }) {
  const { row, days, left, kind } = it
  const noCost = row.payment_status === 'no_cost'
  const { subsidy, balance } = moneyLeft(row)
  const sub = [row.CONSUMER_PHONE, row.CONSUMER_NO, row.SUBSIDY_APP_NO].filter(Boolean).map(esc).join(' · ')
  // "Chalisgaon - Chalisgaon R2": the city, then the DISCOM office.
  const place = [row.INSTALLATION_CITY, row.DISCOM_REGISTERED_OFFICE].map(clean).filter(Boolean).map(esc).join(' - ')
  const t = tone(days)
  const daysCell = days == null
    ? '<td class="days none">—<div class="due">No portal date</div></td>'
    : `<td class="days ${t}"><b>${days}</b><div class="due">${days > PORTAL_TARGET_DAYS
      ? `${days - PORTAL_TARGET_DAYS} over`
      : `${PORTAL_TARGET_DAYS - days} left`}</div></td>`
  const money = showMoney
    ? `<td class="amt">${noCost ? '<span class="muted">Not set</span>' : esc(fmtINR(row.total_payment))}</td>
       <td class="amt got">${esc(fmtINR(row.received_payment))}</td>
       <td class="amt ${noCost ? 'muted' : 'sub-amt'}">${noCost ? '—' : esc(fmtINR(subsidy))}</td>
       <td class="amt ${noCost ? 'muted' : balance > 0 ? 'due-amt' : 'got'}">${
  noCost ? '—' : balance > 0 ? esc(fmtINR(balance)) : subsidy > 0 ? fmtINR(0) : 'Paid'}</td>`
    : ''
  return `<tr>
    <td class="num">${n}</td>
    <td class="cust">
      <div class="name"><b>${esc(row.CONSUMER_NAME || 'Unnamed')}</b>
        ${row.NAME_CHANGE ? '<span class="tag nc">Name change</span>' : ''}${holdTag(row)}${inspectionTag(row)}${
  markMissing && kind === 'missing' ? '<span class="tag pm" title="Not on the portal\'s application list">Portal missing</span>' : ''}${
  badges ? badges(it) : ''}</div>
      ${holdLine(row)}
      <div class="sub">${sub || '—'}</div>
      ${place ? `<div class="sub">${place}</div>` : ''}
      ${row.BANK_LOAN ? `<div class="loan">Bank loan: <b>${esc(row.BANK_LOAN)}</b></div>` : ''}
      ${stepChips(row)}
      <div class="left">Left: ${esc(left.join(', '))}</div>
    </td>
    <td class="equip">${equipmentHtml(row)}</td>
    ${showDealer ? `<td class="dealer">${esc(row.DEALER_NAME || '') || '<span class="muted">Not set</span>'}</td>` : ''}
    <td class="c">${row.SOLAR_CAPACITY ? esc(row.SOLAR_CAPACITY) : '—'} ${typeTag(row)}</td>
    <td class="c">${esc(fmtDate(row.SUBSIDY_APP_DATE)) || '—'}
      ${row.SUBSIDY_APP_DATE ? `<div class="due">Due ${esc(dueDate(row.SUBSIDY_APP_DATE))}</div>`
    : row.REGISTERED_DATE ? `<div class="due">Registered ${esc(fmtDate(row.REGISTERED_DATE))}</div>` : ''}</td>
    ${daysCell}
    ${money}
    ${collect ? `<td class="amt due-amt"><b>${esc(fmtINR(toCollect(row)))}</b></td>` : ''}
    ${work ? workCell(row, work) : ''}
    ${remarks ? '<td class="remarks"></td>' : ''}
  </tr>`
}

export function tableHead(showMoney, showDealer = true, remarks = false, collect = false, work = false) {
  return `<tr>
    <th class="num">#</th><th>Customer · steps</th><th>Inverter / panels</th>${showDealer ? '<th>Dealer</th>' : ''}<th class="c">kW</th>
    <th class="c">Portal date</th><th class="c">Days</th>
    ${showMoney ? '<th class="amt">Total</th><th class="amt">Received</th><th class="amt">Subsidy left</th><th class="amt">Balance</th>' : ''}
    ${collect ? '<th class="amt">To collect</th>' : ''}
    ${work ? '<th class="amt">Own share</th>' : ''}
    ${remarks ? `<th class="remarks">${collect ? 'Collected / remarks' : work ? 'Assigned to / date' : 'Action / remarks'}</th>` : ''}
  </tr>`
}

// The last row of a group's table: its totals under each column. A plain row,
// not a <tfoot>: that would print again at the foot of every page.
function totalRow(items, { showMoney, showDealer = true, remarks = false, collect = false }) {
  const m = itemsMoney(items)
  const sum = (fn) => items.reduce((a, { row }) => a + (Number(fn(row)) || 0), 0)
  const kw = Math.round(sum((r) => r.SOLAR_CAPACITY) * 100) / 100
  const noTotal = items.filter(noCost).length
  return `<tr class="gtotal">
    <td colspan="2">Total · ${items.length} customer${items.length === 1 ? '' : 's'}</td>
    <td>${items.length} inverter${items.length === 1 ? '' : 's'} · ${sum((r) => r.NO_OF_PANEL)} panels</td>
    ${showDealer ? '<td></td>' : ''}<td class="c">${kw} kW</td><td></td><td></td>
    ${showMoney ? `<td class="amt">${esc(fmtINR(m.total))}${noTotal ? `<div class="due">${noTotal} cost not set</div>` : ''}</td>
    <td class="amt got">${esc(fmtINR(m.received))}</td><td class="amt sub-amt">${esc(fmtINR(m.subsidy))}</td>
    <td class="amt due-amt">${esc(fmtINR(m.balance))}</td>` : ''}
    ${collect ? `<td class="amt due-amt">${esc(fmtINR(sumToCollect(items)))}</td>` : ''}
    ${remarks ? '<td class="remarks"></td>' : ''}
  </tr>`
}

// `rowOpts`: the Priority / Collect sheets' extra columns and badges (rowHtml's options).
function groupSection(g, startAt, { showMoney, showDealer = true, newPage = true, rowOpts = {} }) {
  if (!g.items.length) {
    return `<h3>${g.id} · ${esc(g.title)} <span class="count">0</span> <span class="none">— none</span></h3>`
  }
  const late = g.items.filter((i) => i.days != null && i.days > PORTAL_TARGET_DAYS).length
  return `<section class="${newPage ? 'group' : 'dgroup'}">
    <h3>${g.id} · ${esc(g.title)} <span class="count">${g.items.length}</span>
      ${late ? `<span class="late-count">${late} past 45 days</span>` : ''}</h3>
    <p class="note">${esc(g.note)}</p>
    <table><thead>${tableHead(showMoney, showDealer, rowOpts.remarks, rowOpts.collect)}</thead>
      <tbody>${g.items.map((it, i) => rowHtml(it, startAt + i, { showMoney, showDealer, ...rowOpts })).join('')}${
  totalRow(g.items, { showMoney, showDealer, ...rowOpts })}</tbody></table>
  </section>`
}

/**
 * Panels and inverters still to install over the given rows, per make + size.
 * `now` = the structure is up (can go up now), `total` = everyone listed.
 * Pure. Returns { panels: [...], inverters: [...] }, biggest first.
 */
export function stillToInstall(rows) {
  const add = (map, key, n, now) => {
    const e = map.get(key) || { key, customers: 0, units: 0, nowCustomers: 0, nowUnits: 0 }
    e.customers += 1; e.units += n
    if (now) { e.nowCustomers += 1; e.nowUnits += n }
    map.set(key, e)
  }
  const panels = new Map()
  const inverters = new Map()
  for (const row of rows) {
    const now = isDone(row, 'structure')
    if (!isDone(row, 'panels')) {
      const make = clean(row.PANEL_COMPANY)
      const key = make && row.PANEL_WATT ? `${make} · ${row.PANEL_WATT} W` : 'Make / watt not set'
      add(panels, key, Number(row.NO_OF_PANEL || 0), now)
    }
    if (!isDone(row, 'inverter')) {
      const make = clean(row.INVERTER_MAKE)
      const key = make && row.INVERTER_CAPACITY ? `${make} · ${row.INVERTER_CAPACITY} kW` : 'Make / kW not set'
      add(inverters, key, 1, now)
    }
  }
  const order = (a, b) => (a.key.endsWith('not set') - b.key.endsWith('not set'))
    || b.units - a.units || a.key.localeCompare(b.key)
  return { panels: [...panels.values()].sort(order), inverters: [...inverters.values()].sort(order) }
}

function needTable(title, unit, list) {
  if (!list.length) return `<h2 class="need">${esc(title)} — nothing left to install</h2>`
  const sum = list.reduce((a, e) => ({
    customers: a.customers + e.customers, units: a.units + e.units,
    nowCustomers: a.nowCustomers + e.nowCustomers, nowUnits: a.nowUnits + e.nowUnits,
  }), { customers: 0, units: 0, nowCustomers: 0, nowUnits: 0 })
  const rowOf = (e) => `<tr>
      <td>${e.key.endsWith('not set') ? `<span class="miss">${esc(e.key)}</span>` : `<b>${esc(e.key)}</b>`}</td>
      <td class="c"><b>${e.nowUnits || ''}</b></td><td class="c">${e.nowCustomers || ''}</td>
      <td class="c"><b>${e.units}</b></td><td class="c">${e.customers}</td></tr>`
  return `<h2 class="need">${esc(title)}</h2>
    <table class="need">
      <thead><tr><th>Make · size</th><th class="c">${unit} — structure up</th><th class="c">Customers</th>
        <th class="c">${unit} — all listed</th><th class="c">Customers</th></tr></thead>
      <tbody>${list.map(rowOf).join('')}</tbody>
      <tfoot><tr><td>Total</td><td class="c">${sum.nowUnits}</td><td class="c">${sum.nowCustomers}</td>
        <td class="c">${sum.units}</td><td class="c">${sum.customers}</td></tr></tfoot>
    </table>`
}


export const PLAN_CSS = `
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: A4 landscape; margin: 8mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
    color: #1a2520; margin: 24px; font-size: 10.5px; }
  h1 { font-size: 20px; margin: 2px 0 6px; color: #1a3a2a; }
  h3 { font-size: 13px; margin: 16px 0 2px; color: #1a3a2a; }
  h3 .count { display: inline-block; min-width: 22px; padding: 0 6px; border-radius: 10px;
    background: #1a3a2a; color: #fff; font-size: 11px; text-align: center; }
  h3 .late-count { font-size: 10.5px; font-weight: 600; color: #b91c1c; margin-left: 6px; }
  h3 .none { font-weight: 400; color: #8a988f; font-size: 11px; }
  .kicker { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; color: #5a6b62; }
  .meta, .note, .legend { color: #5a6b62; font-size: 10.5px; margin: 2px 0; }
  .legend { margin-top: 10px; line-height: 1.6; }
  .muted { color: #8a988f; }
  table { width: 100%; border-collapse: collapse; }
  th { background: #1a3a2a; color: #fff; text-align: left; padding: 5px 4px; font-size: 9.5px; font-weight: 600; }
  td { padding: 4px; border: 1px solid #d5e0d9; vertical-align: top; }
  td.num, th.num { width: 22px; text-align: right; color: #8a988f; }
  td.cust { min-width: 240px; }
  td.cust .name b { font-size: 11px; }
  td.dealer { max-width: 110px; }
  .sub { color: #5a6b62; font-size: 9.5px; }
  .left { margin-top: 2px; font-size: 9.5px; color: #92400e; }
  .c { text-align: center; white-space: nowrap; }
  .tag { display: inline-block; font-size: 8.5px; font-weight: 700; padding: 0 4px; border-radius: 3px;
    border: 1px solid; vertical-align: 1px; }
  .tag.res { color: #1d4ed8; border-color: #93c5fd; }
  .tag.com { color: #7c2d12; border-color: #fdba74; }
  .tag.nc { color: #6d28d9; border-color: #c4b5fd; margin-left: 4px; }
  .tag.pm { color: #8a4b00; border-color: #fcd34d; background: #fffbeb; margin-left: 4px; }
  .tag.p30 { color: #b91c1c; border-color: #fca5a5; margin-left: 4px; }
  .tag.pay { color: #8a4b00; border-color: #fcd34d; background: #fffbeb; margin-left: 4px; }
  .tag.paid { color: #1f7a4d; border-color: #86efac; background: #f0fdf4; margin-left: 4px; }
  .tag.nocost { color: #475569; border-color: #cbd5e1; background: #f1f5f9; margin-left: 4px; }
  .tag.hold { color: #b91c1c; border-color: #fca5a5; background: #fef2f2; margin-left: 4px; }
  .tag.insp-done { color: #1f7a4d; border-color: #86efac; margin-left: 4px; }
  .tag.insp-ours { color: #c2410c; border-color: #fdba74; background: #fff7ed; margin-left: 4px; }
  .tag.insp-discom { color: #0369a1; border-color: #7dd3fc; margin-left: 4px; }
  .tag.insp-portal { color: #6d28d9; border-color: #c4b5fd; margin-left: 4px; }
  .tag.insp-none { color: #6b7280; border-color: #d1d5db; margin-left: 4px; }
  .hold-line { font-size: 9.5px; color: #b91c1c; }
  th.remarks, td.remarks { width: 150px; min-width: 150px; }
  td.days { text-align: center; white-space: nowrap; width: 46px; }
  td.days b { font-size: 14px; }
  .due { font-size: 8.5px; color: #5a6b62; font-weight: 400; }
  td.days.ok b, .ok { color: #1f7a4d; }
  td.days.warn b, .warn { color: #b45309; }
  td.days.bad b, .bad { color: #b91c1c; }
  td.days.bad { background: #fef2f2; }
  .chips { display: flex; flex-wrap: nowrap; gap: 2px; margin-top: 3px; }
  .chip { display: inline-block; min-width: 17px; padding: 1px 2px; text-align: center; font-size: 7.5px;
    font-weight: 700; line-height: 10px; border: 1px solid #fca5a5; border-radius: 2px; color: #b91c1c; background: #fff; }
  .chip.done { background: #1f7a4d; border-color: #1f7a4d; color: #fff; }
  .chip.assigned { background: #fde68a; border-color: #d97706; color: #78350f; }
  td.equip { font-size: 10px; }
  .eq { white-space: nowrap; line-height: 1.5; }
  .loan { font-size: 9.5px; color: #1d4ed8; }
  .st { font-size: 8.5px; font-weight: 700; margin-left: 3px; }
  .st.in { color: #1f7a4d; }
  .st.todo { color: #b45309; }
  .miss { color: #b91c1c; font-weight: 600; }
  table.need { margin-top: 6px; font-size: 11px; width: auto; min-width: 60%; }
  table.need td, table.need th { padding: 4px 8px; }
  h2.need { font-size: 14px; margin: 16px 0 2px; color: #1a3a2a; }
  .amt { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .got { color: #1f7a4d; }
  .due-amt { color: #b45309; font-weight: 600; }
  .sub-amt { color: #6d28d9; }
  table.sum { margin-top: 12px; font-size: 12px; }
  table.sum td, table.sum th { padding: 6px 8px; }
  table.sum th { font-size: 10.5px; }
  tfoot td { font-weight: 700; border-top: 2px solid #1a3a2a; }
  tr.gtotal td { font-weight: 700; font-size: 11px; background: #eef4f0; border-top: 2px solid #1a3a2a; padding: 6px 4px;
    white-space: nowrap; }
  tr.gtotal { break-before: avoid; page-break-before: avoid; }
  section.group { break-before: page; page-break-before: always; }
  .toolbar { position: sticky; top: 0; z-index: 1; display: flex; justify-content: flex-end; align-items: center;
    gap: 12px; margin: -24px -24px 16px; padding: 10px 24px; background: #fff; border-bottom: 1px solid #e4ebe7; }
  .toolbar span { font-size: 11px; color: #5a6b62; }
  .toolbar button { font: inherit; font-size: 13px; font-weight: 600; color: #fff; background: #1a3a2a;
    border: 0; border-radius: 8px; padding: 8px 18px; cursor: pointer; }
  @media print {
    .toolbar { display: none; }
    body { margin: 0; }
    thead { display: table-header-group; }
    tr { page-break-inside: avoid; break-inside: avoid; }
    h3, .note { break-after: avoid; page-break-after: avoid; }
  }
`

const DEALER_CSS = `
  section.dealer { break-before: page; page-break-before: always; margin-top: 28px; }
  @media print { section.dealer { margin-top: 0; } }
  h2 { font-size: 20px; margin: 2px 0; color: #1a3a2a; }
  .dhead { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px;
    border-bottom: 2px solid #1a3a2a; padding-bottom: 6px; }
  .tiles { display: flex; gap: 8px; }
  .tiles div { border: 1px solid #cfdcd4; border-radius: 6px; padding: 4px 10px; text-align: center; }
  .tiles span { display: block; font-size: 9px; text-transform: uppercase; color: #5a6b62; }
  .tiles b { font-size: 15px; }
  .toolbar select { font: inherit; font-size: 13px; padding: 6px 8px; border-radius: 8px; border: 1px solid #cfdcd4; }
  .hidden { display: none !important; }
  section.missing h3 { color: #8a4b00; }
  section.dealer .dhead { break-after: avoid; page-break-after: avoid; margin-bottom: 6px; }
  section.held h3 { color: #b91c1c; }
  tr.held td { color: #8a988f; }
  tr.gsub { break-after: avoid; page-break-after: avoid; }
  tr.gsub td { background: #f1f5f2; font-weight: 600; color: #1a3a2a; font-size: 10px; padding: 3px 6px; }
`

// The filters as this tab has them (all of them, Dealer and Type too), so a refresh keeps them.
const TAB_KEY = 'plan45.tab'

const FILTER_CSS = `
  .toolbar { flex-wrap: wrap; justify-content: flex-start; gap: 8px 14px; }
  .toolbar label { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: #1a2520; }
  .toolbar label span { font-size: 11px; color: #5a6b62; }
  .toolbar select { font: inherit; font-size: 13px; padding: 6px 8px; border-radius: 8px; border: 1px solid #cfdcd4;
    background: #fff; max-width: 240px; }
  .toolbar select.on, .toolbar input[type=number].on { border-color: #d97706; background: #fffbeb; }
  .toolbar input[type=number] { font: inherit; font-size: 13px; width: 64px; padding: 6px 8px; border-radius: 8px;
    border: 1px solid #cfdcd4; background: #fff; }
  .toolbar label.tick { font-size: 13px; font-weight: 600; cursor: pointer; }
  .toolbar label.tick input { width: 16px; height: 16px; accent-color: #1a3a2a; }
  .toolbar button.secondary { color: #1a3a2a; background: #fff; border: 1px solid #1a3a2a; }
  .toolbar button.secondary:hover { background: #f1f5f2; }
  .toolbar .updated { margin-left: auto; font-size: 11px; color: #5a6b62; }
  tr.extra td { border-top: 2px solid #d5e0d9; }
  h3.waiting { color: #b45309; margin-top: 14px; }
  p.empty { margin: 14px 0; font-size: 13px; color: #b45309; font-weight: 600; }
  @media (max-width: 700px) {
    body { margin: 12px; }
    .toolbar { position: static; margin: -12px -12px 12px; padding: 8px 12px; } /* not pinned: it is tall here */
    .toolbar .updated { margin-left: 0; }
    #report > section { overflow-x: auto; } /* wide tables scroll inside, the page stays screen-wide */
  }
  @media print { #report > section { overflow: visible; } }
`

// ── Filters ────────────────────────────────────────────────────────────────

export const PORTAL_CHOICES = [['found', 'On portal'], ['missing', 'Portal missing'], ['hold', 'On hold'], ['all', 'All']]
export const VIEW_CHOICES = [['groups', 'Groups'], ['list', 'List'], ['priority', 'Priority'],
  ['collect', `Collect payment (${COLLECT_DAYS}+ days)`], ['work', 'Work plan (by payment)']]
// Views that need payment amounts (offered only to payments users).
export const MONEY_VIEWS = ['collect', 'work']
export const LOAN_ANY = '*any'
export const LOAN_NONE = '*none'
export const TYPE_CHOICES = ['Residential', 'Commercial']
export const PLAN_FILTER_DEFAULTS = { portal: 'found', dealer: '', loan: '', type: '', stage: DEFAULT_STAGE_FILTER, view: 'groups', byDealer: false, priorityDays: PORTAL_WARN_DAYS }
// The Portal stage picker: '' = all, the default = upload agreement + submit installation,
// 'ours' = every stage whose next move is ours, else one stage key.
export const STAGE_OURS = 'ours'
const stageChoice = (v) => v === '' || v === DEFAULT_STAGE_FILTER || v === STAGE_OURS || STAGES.some((s) => s.key === v)
function stageMatch(row, stage) {
  if (!stage) return true
  const s = stageOf(row)
  if (stage === DEFAULT_STAGE_FILTER) return TO_SUBMIT_STAGES.includes(s.key)
  return stage === STAGE_OURS ? s.owner === 'ours' : s.key === stage
}
/**
 * The stage filter after the Portal picker moves `from` → `to`: the default
 * only fits customers on the portal, so it gives way to All elsewhere and
 * comes back with On portal. A stage picked by hand stays. Pure.
 */
export function stageForPortal(stage, from, to) {
  if (to !== 'found') return stage === DEFAULT_STAGE_FILTER ? '' : stage
  return from !== 'found' && !stage ? DEFAULT_STAGE_FILTER : stage
}
const stageLabel = (stage) => (stage === STAGE_OURS ? 'Portal: our move'
  : stage === DEFAULT_STAGE_FILTER ? STAGE_FILTER_LABEL[stage]
  : stage ? `Portal: ${(STAGES.find((s) => s.key === stage) || {}).label || stage}` : '')
const PREFS_KEY = 'plan45.filters'

// Day bands over plan items ({days}), as in the summary.
const isOver = (i) => i.days != null && i.days > PORTAL_TARGET_DAYS
const isSoon = (i) => i.days != null && i.days > PORTAL_TARGET_DAYS - 7 && i.days <= PORTAL_TARGET_DAYS
const isOk = (i) => i.days != null && i.days <= PORTAL_TARGET_DAYS - 7
const isPriority = (i) => i.days != null && i.days > PRIORITY_DAYS

/** What to collect before starting: ₹1 lakh, or the total when it is smaller (no total: ₹1 lakh). */
export function collectTarget(row) {
  return row.payment_status === 'no_cost' ? COLLECT_TARGET : Math.min(Number(row.total_payment || 0), COLLECT_TARGET)
}
/** Still to collect towards that target (0 = enough received). */
export const toCollect = (row) => Math.max(0, collectTarget(row) - Number(row.received_payment || 0))
const sumToCollect = (items) => items.reduce((a, i) => a + toCollect(i.row), 0)
export const isCollect = (i) => i.days != null && i.days > COLLECT_DAYS && toCollect(i.row) > 0
const noCost = (i) => i.row.payment_status === 'no_cost'

// ── Work plan maths ──
// Subsidy by kW as this plan counts it: ₹30,000/kW up to 2 kW, a flat ₹60,000
// from 2 to under 3 kW, ₹78,000 from 3 kW. On purpose not the app's
// subsidy_for_kw (models/installation.py), which adds ₹18,000/kW between 2 and 3.
export function subsidyByKw(kw) {
  const n = Number(kw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n >= 3 ? 78000 : Math.round(30000 * Math.min(n, 2))
}
/** The subsidy the customer will get: the portal's own amount, else ₹0 Commercial, else by kW. */
export function subsidyOf(row) {
  if (row.subsidy_source === 'portal' && typeof row.subsidy === 'number') return row.subsidy
  return typeOf(row) === 'Commercial' ? 0 : subsidyByKw(row.SOLAR_CAPACITY)
}
/**
 * What is still to come: {subsidy, balance}. `subsidy` = the part of the
 * remaining amount the subsidy covers (all of it, or less once the customer has
 * paid past their own share); `balance` = the rest. Zeros without a total. Pure.
 */
export function moneyLeft(row) {
  if (row.payment_status === 'no_cost') return { subsidy: 0, balance: 0 }
  const remaining = Math.max(0, Number(row.remaining_payment || 0))
  const subsidy = Math.min(subsidyOf(row), remaining)
  return { subsidy, balance: remaining - subsidy }
}
const subsidySource = (row) => row.subsidy_source || (typeOf(row) === 'Commercial' ? 'commercial' : 'kw')
/** What the customer pays before the subsidy: total − subsidy; null without a total. */
export function ownShare(row) {
  if (row.payment_status === 'no_cost' || !(Number(row.total_payment) > 0)) return null
  return Math.max(0, Number(row.total_payment) - subsidyOf(row))
}
const received = (row) => Number(row.received_payment || 0)
export const ownSharePaid = (row) => ownShare(row) != null && received(row) >= ownShare(row)
const jobOf = (id) => WORK_JOBS.find((j) => j.id === id)
/** The payment that lets a job start: the job's bar, or the own share when smaller. */
export function jobBar(row, jobId) {
  const own = ownShare(row)
  const bar = jobOf(jobId).bar
  return own == null ? bar : Math.min(bar, own)
}
/** Still needed before the job can start (0 = ready). */
export const needMore = (row, jobId) => Math.max(0, jobBar(row, jobId) - received(row))
/** Is the job still open for this customer? */
export function jobOpen(row, jobId) {
  const up = isDone(row, 'structure')
  if (jobId === 'structure') return !up
  if (jobId === 'wiring') return up && (!isDone(row, 'wiring') || !isDone(row, 'inverter'))
  return up && !isDone(row, 'panels')
}
// Own share paid first, then most days (no portal date last).
const workOrder = (a, b) => ownSharePaid(b.row) - ownSharePaid(a.row) || planOrder(a, b)

/**
 * Work plan view: per job {job, ready, waiting}; ready = the job is open and
 * enough is received (own share paid first, then most days), waiting = open
 * but not enough yet (most days first). A customer can be on several jobs. Pure.
 */
export function workPlan(items) {
  return WORK_JOBS.map((job) => {
    const open = items.filter((it) => jobOpen(it.row, job.id))
    return {
      job,
      ready: open.filter((it) => needMore(it.row, job.id) === 0).sort(workOrder),
      waiting: open.filter((it) => needMore(it.row, job.id) > 0).sort(planOrder),
    }
  })
}

function itemsMoney(items) {
  return items.reduce((a, { row }) => {
    const left = moneyLeft(row)
    if (row.payment_status !== 'no_cost') a.total += Number(row.total_payment || 0)
    a.subsidy += left.subsidy
    a.balance += left.balance
    a.received += Number(row.received_payment || 0)
    return a
  }, { total: 0, received: 0, subsidy: 0, balance: 0 })
}

export const dealerOf = (row) => clean(row.DEALER_NAME) || NO_DEALER

/**
 * Every customer the report can show, each with its group (`group`), its
 * kind (`kind`: found | missing | hold, and `missing` = kind missing), `days`
 * and `left`. Pure; `today` is a local-midnight Date.
 */
export function planItems(rows, today) {
  const tag = (kind) => (g) => g.items.map((it) => ({ ...it, group: g, kind, missing: kind === 'missing' }))
  return ['found', 'missing', 'hold'].flatMap((kind) => groupFortyFiveDayPlan(rows, today, { portal: kind }).flatMap(tag(kind)))
}

function loanMatch(row, loan) {
  if (!loan) return true
  const bank = clean(row.BANK_LOAN)
  if (loan === LOAN_ANY) return !!bank
  if (loan === LOAN_NONE) return !bank
  return bank.toLowerCase() === loan.toLowerCase()
}

/** The items the filters keep; `skip` leaves one filter out (to count a picker's options). Pure. */
export function filterPlan(items, f, skip = '') {
  syncPriority(f)
  const priority = f.view === 'priority'
  const collect = f.view === 'collect'
  return items.filter((it) => (skip === 'portal' || f.portal === 'all' || it.kind === f.portal)
    && (!priority || (it.kind !== 'hold' && isPriority(it))) // Priority: 30+ days, never on hold
    && (!collect || (it.kind !== 'hold' && isCollect(it))) // Collect: 15+ days, under ₹1 lakh, never on hold
    && (f.view !== 'work' || (it.kind !== 'hold' && WORK_JOBS.some((j) => jobOpen(it.row, j.id)))) // Work plan: a site job open, never on hold
    && (skip === 'dealer' || !f.dealer || dealerOf(it.row) === f.dealer)
    && (skip === 'loan' || loanMatch(it.row, f.loan))
    && (skip === 'type' || !f.type || typeOf(it.row) === f.type)
    && (skip === 'stage' || stageMatch(it.row, f.stage)))
}

/** The Dealer and Bank loan pickers' options, each counted under the other filters. Pure. */
export function planChoices(items, f) {
  const tally = (list, key) => {
    const m = new Map()
    for (const it of list) {
      const k = key(it)
      if (k) m.set(k, (m.get(k) || 0) + 1)
    }
    return m
  }
  const sorted = (m) => [...m.entries()].sort(([a], [b]) => (a === NO_DEALER) - (b === NO_DEALER) || a.localeCompare(b))
  const dealerBase = filterPlan(items, f, 'dealer')
  const loanBase = filterPlan(items, f, 'loan')
  const typeBase = filterPlan(items, f, 'type')
  const stageBase = filterPlan(items, f, 'stage')
  const dealers = tally(dealerBase, (it) => dealerOf(it.row))
  if (f.dealer && !dealers.has(f.dealer)) dealers.set(f.dealer, 0)
  const banks = tally(loanBase, (it) => clean(it.row.BANK_LOAN))
  const special = f.loan === LOAN_ANY || f.loan === LOAN_NONE
  if (f.loan && !special && ![...banks.keys()].some((b) => b.toLowerCase() === f.loan.toLowerCase())) banks.set(f.loan, 0)
  return {
    dealers: sorted(dealers),
    dealerTotal: dealerBase.length,
    banks: sorted(banks),
    loanTotal: loanBase.length,
    loanAny: loanBase.filter((it) => clean(it.row.BANK_LOAN)).length,
    loanNone: loanBase.filter((it) => !clean(it.row.BANK_LOAN)).length,
    typeTotal: typeBase.length,
    types: TYPE_CHOICES.map((t) => [t, typeBase.filter((it) => typeOf(it.row) === t).length]),
    stageTotal: stageBase.length,
    stageToSubmit: stageBase.filter((it) => stageMatch(it.row, DEFAULT_STAGE_FILTER)).length,
    stageOurs: stageBase.filter((it) => stageMatch(it.row, STAGE_OURS)).length,
    // Every stage someone is at, plus the chosen one (even at 0).
    stages: STAGES.map((s) => [s.key, s.label, stageBase.filter((it) => stageOf(it.row).key === s.key).length])
      .filter(([k, , n]) => n || k === f.stage),
  }
}

const loanLabel = (loan) => (loan === LOAN_ANY ? 'Bank loan (any bank)'
  : loan === LOAN_NONE ? 'No bank loan' : loan ? `Bank loan: ${loan}` : '')
const portalLabel = (p) => (PORTAL_CHOICES.find(([k]) => k === p) || PORTAL_CHOICES[0])[1]

/** "45-day plan · Portal missing · Om Traders · Bank loan: SBI · Commercial" */
export function planTitle(f) {
  syncPriority(f)
  return ['45-day plan', f.view === 'priority' ? `Priority (${PRIORITY_DAYS}+ days)`
    : f.view === 'collect' ? `Collect payment (${COLLECT_DAYS}+ days)`
      : f.view === 'work' ? 'Work plan (by payment)' : '',
    f.portal !== 'found' ? portalLabel(f.portal) : '', f.dealer, loanLabel(f.loan), f.type, stageLabel(f.stage)]
    .filter(Boolean).join(' · ')
}

// ── Report ─────────────────────────────────────────────────────────────────

const byGroup = (items) => PLAN_GROUPS.map((pg) => ({
  ...pg, items: items.filter((i) => i.group.id === pg.id).sort(planOrder),
}))
// Portal missing items in one table: group 1 first, then the plan's order.
const groupOrder = (a, b) => a.group.id - b.group.id || planOrder(a, b)

function colCount(showMoney, showDealer, remarks = false, collect = false) {
  return 6 + (showDealer ? 1 : 0) + (showMoney ? 4 : 0) + (remarks ? 1 : 0) + (collect ? 1 : 0)
}

// Table rows with a sub-heading where the group changes (`items` in groupOrder).
function subHeadedRows(items, startAt, { showMoney, showDealer, rowOpts = {} }) {
  return items.map((it, i) => {
    const head = items[i - 1]?.group.id !== it.group.id
      ? `<tr class="gsub"><td colspan="${colCount(showMoney, showDealer, rowOpts.remarks, rowOpts.collect)}">${it.group.id} · ${esc(it.group.title)}</td></tr>`
      : ''
    return head + rowHtml(it, startAt + i, { showMoney, showDealer, ...rowOpts })
  }).join('')
}

// One table: a list (most days first), or the Portal missing customers with
// a sub-heading per group (`subHeads`).
function tableSection(title, items, startAt, { showMoney, showDealer, newPage, note = '', subHeads = false, missing = false, onHold = false }) {
  if (!items.length) return ''
  const late = onHold ? 0 : items.filter(isOver).length
  const held = onHold ? 0 : items.filter((i) => i.row.on_hold).length
  const noDate = items.filter((i) => i.days == null).length
  const rows = subHeads ? subHeadedRows(items, startAt, { showMoney, showDealer })
    : items.map((it, i) => rowHtml(it, startAt + i, { showMoney, showDealer })).join('')
  return `<section class="${newPage ? 'group' : 'dgroup'}${missing ? ' missing' : ''}${onHold ? ' held' : ''}">
    <h3>${esc(title)} <span class="count">${items.length}</span>
      ${late ? `<span class="late-count">${late} past 45 days</span>` : ''}
      ${held ? `<span class="late-count">${held} on hold</span>` : ''}</h3>
    ${note || noDate ? `<p class="note">${esc(note)}
      ${noDate ? `${noDate} without a portal date (no day count; oldest registered first).` : ''}</p>` : ''}
    <table><thead>${tableHead(showMoney, showDealer)}</thead><tbody>${rows}${totalRow(items, { showMoney, showDealer })}</tbody></table>
  </section>`
}

const MISSING_NOTE = "In the app but not on the portal's application list, work up to the net meter not finished."
const HOLD_NOTE = 'On hold (on the portal or not), work up to the net meter not finished. Not counted in the 45-day numbers above.'

// The customers' pages: the main part (the Portal filter's customers; with
// Both, the ones on the portal) in groups or one list, then with Both the
// portal-missing ones in a last table. Returns {html, next number}.
function bodyHtml(main, extra, f, { showMoney, showDealer, newPage, startAt = 1, held = [] }) {
  let n = startAt
  let html = ''
  if (f.view === 'list') {
    const title = f.portal === 'missing' ? 'Portal missing — most days first'
      : f.portal === 'hold' ? 'On hold — most days first' : 'All customers, most days first'
    html += tableSection(title, [...main].sort(planOrder), n,
      { showMoney, showDealer, newPage, missing: f.portal === 'missing', onHold: f.portal === 'hold' })
    n += main.length
  } else {
    for (const g of byGroup(main)) {
      if (!g.items.length && !newPage) continue // dealer pages: only the groups they have
      html += groupSection(g, n, { showMoney, showDealer, newPage })
      n += g.items.length
    }
  }
  if (extra.length) {
    html += tableSection('Portal missing', [...extra].sort(f.view === 'list' ? planOrder : groupOrder), n,
      { showMoney, showDealer, newPage, note: MISSING_NOTE, subHeads: f.view !== 'list', missing: true })
    n += extra.length
  }
  if (held.length) {
    html += tableSection('On hold', [...held].sort(f.view === 'list' ? planOrder : groupOrder), n,
      { showMoney, showDealer, newPage, note: HOLD_NOTE, subHeads: f.view !== 'list', onHold: true })
    n += held.length
  }
  return { html, next: n }
}

// Split shown items: with Portal = All the portal-missing ones come after the
// others and the on-hold ones last (`held`, never counted with the rest).
function parts(items, f) {
  return f.portal === 'all'
    ? { main: items.filter((i) => i.kind === 'found'), extra: items.filter((i) => i.kind === 'missing'),
      held: items.filter((i) => i.kind === 'hold') }
    : { main: items, extra: [], held: [] }
}

function filterLine(f) {
  return [
    `<b>${esc(portalLabel(f.portal))}</b>`,
    f.dealer ? `Dealer: <b>${esc(f.dealer)}</b>` : 'All dealers',
    f.loan ? `<b>${esc(loanLabel(f.loan))}</b>` : '',
    f.type ? `<b>${esc(f.type)}</b>` : '',
    f.stage ? `<b>${esc(stageLabel(f.stage))}</b>` : '',
    f.view === 'list' ? 'One list' : f.view === 'priority' ? `Priority: ${PRIORITY_DAYS}+ days${f.byDealer ? '' : ', by group'}`
      : f.view === 'collect' ? `Collect payment: ${COLLECT_DAYS}+ days, under ${fmtINR(COLLECT_TARGET)} received${f.byDealer ? '' : ', by group'}`
        : f.view === 'work' ? 'Work plan: by job and payment received' : 'Groups',
    f.byDealer && f.view !== 'work' ? 'each dealer on own pages' : '',
  ].filter(Boolean).join(' · ')
}

function whoMeta(f) {
  const found = "New customers on the portal (not on hold) whose work up to the net meter isn't finished and whose subsidy hasn't come in."
  const missing = "New customers (not on hold) who are not on the portal's application list, work up to the net meter not finished, subsidy not in."
  const hold = 'New customers on hold (on the portal or not), work up to the net meter not finished, subsidy not in. Not part of the 45-day numbers.'
  return f.portal === 'found' ? found
    : f.portal === 'missing' ? missing
      : f.portal === 'hold' ? hold
        : `${found} Then a “Portal missing” table: ${missing.charAt(0).toLowerCase()}${missing.slice(1)} Last, an “On hold” table (not counted): ${hold.charAt(0).toLowerCase()}${hold.slice(1)}`
}

const SUBSIDY_RULE = `the portal's amount when it shows one, else by kW: ₹30,000/kW up to 2 kW,
  ₹60,000 from 2 to under 3 kW, ₹78,000 from 3 kW; ₹0 for Commercial.`

function legend(groups = true, showMoney = true) {
  return `${groups ? `<p class="legend"><b>Groups:</b> ${PLAN_GROUPS.map((g) => `${g.id} = ${esc(g.title)}`).join(' · ')}</p>` : ''}
    <p class="legend"><b>Steps:</b> ${STEP_BOXES.map((s) => `${esc(s.short)} = ${esc(s.label)}`).join(' · ')}
      &nbsp;·&nbsp; green box = done, amber box = assigned to a worker, white box = still to do.
      <b>Days</b> = since the portal date: <span class="ok">green</span> up to ${PORTAL_WARN_DAYS},
      <span class="warn">amber</span> ${PORTAL_WARN_DAYS + 1}–${PORTAL_TARGET_DAYS},
      <span class="bad">red</span> over ${PORTAL_TARGET_DAYS}.</p>
    ${showMoney ? `<p class="legend"><b>Balance</b> = total − received − subsidy left. Subsidy = ${SUBSIDY_RULE}</p>` : ''}`
}

function needTables(items) {
  const need = stillToInstall(items.map((i) => i.row))
  return `${needTable('Panels still to install', 'Panels', need.panels)}
    ${needTable('Inverters still to install', 'Inverters', need.inverters)}
    <p class="note">"Structure up" = can be installed now; "all listed" also counts customers whose structure isn't up yet.</p>`
}

// Page 1 when not split by dealer: one line per group.
function summary(main, extra, f, { printedText, showMoney, held = [] }) {
  const groups = byGroup(main)
  const noDateCol = f.portal !== 'found'
  const count = (list, fn) => list.filter(fn).length || ''
  const noDate = (i) => i.days == null
  const cells = (items) => {
    const m = itemsMoney(items)
    return `<td class="c"><b>${items.length}</b></td>
      <td class="c bad">${count(items, isOver)}</td><td class="c warn">${count(items, isSoon)}</td>
      <td class="c">${count(items, isOk)}</td>
      ${noDateCol ? `<td class="c muted">${count(items, noDate)}</td>` : ''}
      ${showMoney ? `<td class="amt">${esc(fmtINR(m.total))}</td><td class="amt got">${esc(fmtINR(m.received))}</td><td class="amt sub-amt">${esc(fmtINR(m.subsidy))}</td><td class="amt due-amt">${esc(fmtINR(m.balance))}</td>` : ''}`
  }
  return `<section class="summary">
    <div class="kicker">${esc(planTitle(f))} · ${esc(printedText)}</div>
    <h1>Installations — ${esc(planTitle(f))}</h1>
    <p class="meta">${filterLine(f)}</p>
    <p class="meta">${esc(whoMeta(f))}
      Target: done within ${PORTAL_TARGET_DAYS} days of the portal date. Most urgent first.</p>
    <table class="sum">
      <thead><tr><th>Group</th><th class="c">Customers</th><th class="c">Past 45 days</th>
        <th class="c">39–45 days</th><th class="c">Under 39 days</th>
        ${noDateCol ? '<th class="c">No portal date</th>' : ''}
        ${showMoney ? '<th class="amt">Total</th><th class="amt">Received</th><th class="amt">Subsidy left</th><th class="amt">Balance</th>' : ''}</tr></thead>
      <tbody>${groups.map((g) => `<tr><td><b>${g.id} · ${esc(g.title)}</b></td>${cells(g.items)}</tr>`).join('')}
        ${extra.length ? `<tr class="extra"><td><b>Portal missing</b> <span class="muted">(own table)</span></td>${cells(extra)}</tr>` : ''}</tbody>
      <tfoot><tr><td>Total</td>${cells([...main, ...extra])}</tr>
        ${held.length ? `<tr class="held"><td>On hold <span class="muted">(last table, not counted)</span></td>${cells(held)}</tr>` : ''}</tfoot>
    </table>
    ${main.length || extra.length || held.length ? '' : '<p class="empty">Nobody matches these filters.</p>'}
    ${needTables([...main, ...extra])}
    ${legend(true, showMoney)}
  </section>`
}

/** Items → dealers A–Z ("Dealer not set" last), each {dealer, main, extra}. Pure. */
export function planByDealer(items, f) {
  const m = new Map()
  for (const it of items) {
    const d = dealerOf(it.row)
    if (!m.has(d)) m.set(d, [])
    m.get(d).push(it)
  }
  return [...m.entries()]
    .sort(([a], [b]) => (a === NO_DEALER) - (b === NO_DEALER) || a.localeCompare(b))
    .map(([dealer, list]) => ({ dealer, ...parts(list, f) }))
}

// Page 1 when split by dealer: one line per dealer.
function dealerSummary(dealers, f, { printedText, showMoney }) {
  const both = f.portal === 'all'
  const cells = (main, extra, held) => {
    const m = itemsMoney([...main, ...extra])
    return `${byGroup(main).map((g) => `<td class="c">${g.items.length || ''}</td>`).join('')}
      <td class="c"><b>${main.length}</b></td>
      <td class="c bad">${main.filter(isOver).length || ''}</td>
      <td class="c warn">${main.filter(isSoon).length || ''}</td>
      <td class="c">${main.filter(isOk).length || ''}</td>
      ${both ? `<td class="c muted">${extra.length || ''}</td>` : ''}
      ${both ? `<td class="c muted">${held.length || ''}</td>` : ''}
      ${showMoney ? `<td class="amt got">${esc(fmtINR(m.received))}</td><td class="amt sub-amt">${esc(fmtINR(m.subsidy))}</td><td class="amt due-amt">${esc(fmtINR(m.balance))}</td>` : ''}`
  }
  const allMain = dealers.flatMap((d) => d.main)
  const allExtra = dealers.flatMap((d) => d.extra)
  const allHeld = dealers.flatMap((d) => d.held)
  return `<section class="summary">
    <div class="kicker">${esc(planTitle(f))} · by dealer · ${esc(printedText)}</div>
    <h1>Installations — ${esc(planTitle(f))}, by dealer</h1>
    <p class="meta">${filterLine(f)}</p>
    <p class="meta">${esc(whoMeta(f))} Each dealer follows on pages of their own.
      Target: done within ${PORTAL_TARGET_DAYS} days of the portal date.</p>
    <table class="sum">
      <thead><tr><th>Dealer</th>${PLAN_GROUPS.map((g) => `<th class="c" title="${esc(g.title)}">Group ${g.id}</th>`).join('')}
        <th class="c">${both ? 'On portal' : 'Customers'}</th><th class="c">Past 45 days</th><th class="c">39–45 days</th><th class="c">Under 39 days</th>
        ${both ? '<th class="c" title="Not on the portal\'s list: own table of each dealer">Portal missing</th>' : ''}
        ${both ? '<th class="c" title="On hold: last table of each dealer, not counted">On hold</th>' : ''}
        ${showMoney ? '<th class="amt">Received</th><th class="amt">Subsidy left</th><th class="amt">Balance</th>' : ''}</tr></thead>
      <tbody>${dealers.map((d) => `<tr><td><b>${esc(d.dealer)}</b></td>${cells(d.main, d.extra, d.held)}</tr>`).join('')
  || `<tr><td colspan="15" class="muted c">Nobody matches these filters</td></tr>`}</tbody>
      ${dealers.length ? `<tfoot><tr><td>Total (${dealers.length} dealer${dealers.length === 1 ? '' : 's'})</td>${cells(allMain, allExtra, allHeld)}</tr></tfoot>` : ''}
    </table>
    ${needTables([...allMain, ...allExtra])}
    ${legend(true, showMoney)}
  </section>`
}

function dealerSection(d, f, { phone, showMoney, printedText }) {
  const items = [...d.main, ...d.extra]
  const m = itemsMoney(items)
  const tile = (label, value, cls = '') => `<div><span>${label}</span><b class="${cls}">${value}</b></div>`
  const { html } = bodyHtml(d.main, d.extra, f, { showMoney, showDealer: false, newPage: false, held: d.held })
  return `<section class="dealer" data-dealer="${esc(d.dealer)}">
    <div class="dhead">
      <div>
        <div class="kicker">${esc(planTitle({ ...f, dealer: '' }))} · ${esc(printedText)}</div>
        <h2>${esc(d.dealer)}</h2>
        ${phone ? `<div class="sub">Mobile: <b>${esc(phone)}</b></div>` : ''}
      </div>
      <div class="tiles">
        ${tile('Customers', items.length)}
        ${tile('Past 45 days', items.filter(isOver).length, 'bad')}
        ${tile('39–45 days', items.filter(isSoon).length, 'warn')}
        ${tile('Under 39 days', items.filter(isOk).length, 'ok')}
        ${showMoney ? `${tile('Received', esc(fmtINR(m.received)), 'got')}${tile('Subsidy left', esc(fmtINR(m.subsidy)), 'sub-amt')}${tile('Balance', esc(fmtINR(m.balance)), 'due-amt')}` : ''}
        ${d.extra.length ? tile('Portal missing', d.extra.length) : ''}
        ${d.held.length ? tile('On hold', d.held.length, 'bad') : ''}
      </div>
    </div>
    ${html}
  </section>`
}

// ── Priority / Collect sheets: shared layout ───────────────────────────────

// Page 1's table body: one line per group, or (split) one line per dealer.
function sheetSummaryRows(shown, dealers, f, { dealerPhones, cells, cols, nobody }) {
  if (!shown.length) return `<tbody><tr><td colspan="${cols}" class="muted c">${nobody}</td></tr></tbody>`
  if (!f.byDealer) {
    return `<tbody>${byGroup(shown).map((g) => `<tr><td><b>${g.id} · ${esc(g.title)}</b></td>${cells(g.items)}</tr>`).join('')}</tbody>
      <tfoot><tr><td>Total</td>${cells(shown)}</tr></tfoot>`
  }
  return `<tbody>${dealers.map((d) => `<tr><td><b>${esc(d.dealer)}</b></td>
        <td>${esc(dealerPhones[d.dealer] || '')}</td>${cells(d.items)}</tr>`).join('')}</tbody>
      <tfoot><tr><td>Total (${dealers.length} dealer${dealers.length === 1 ? '' : 's'})</td><td></td>${cells(shown)}</tr></tfoot>`
}

// The customers: a table per group (Dealer column), or (split) each dealer on
// pages of their own, one table with a sub-heading per group.
function sheetSections(shown, dealers, f, { showMoney, printedText, dealerPhones, rowOpts, tiles }) {
  if (!shown.length) return ''
  if (!f.byDealer) {
    let n = 1
    return byGroup(shown).map((g) => {
      const html = groupSection(g, n, { showMoney, rowOpts })
      n += g.items.length
      return html
    }).join('')
  }
  return dealers.map((d) => {
    const phone = dealerPhones[d.dealer]
    return `<section class="dealer" data-dealer="${esc(d.dealer)}">
      <div class="dhead">
        <div>
          <div class="kicker">${esc(planTitle({ ...f, dealer: '' }))} · ${esc(printedText)}</div>
          <h2>${esc(d.dealer)}</h2>
          ${phone ? `<div class="sub">Mobile: <b>${esc(phone)}</b></div>` : ''}
        </div>
        <div class="tiles">${tiles(d).map(([label, value, cls = '']) => `<div><span>${label}</span><b class="${cls}">${value}</b></div>`).join('')}</div>
      </div>
      <table><thead>${tableHead(showMoney, false, rowOpts.remarks, rowOpts.collect)}</thead>
        <tbody>${subHeadedRows([...d.items].sort(groupOrder), 1, { showMoney, showDealer: false, rowOpts })}${
  totalRow(d.items, { showMoney, showDealer: false, ...rowOpts })}</tbody></table>
    </section>`
  }).join('')
}

// ── Priority view ──────────────────────────────────────────────────────────

/**
 * Priority view: the shown items (already 30+ days, no on hold) by dealer,
 * each most days first; the dealer with the most customers past 45 days
 * first, then the most past 30, then A–Z ("Dealer not set" last). Pure.
 */
export function priorityByDealer(items) {
  const m = new Map()
  for (const it of items) {
    const d = dealerOf(it.row)
    if (!m.has(d)) m.set(d, [])
    m.get(d).push(it)
  }
  return [...m.entries()]
    .map(([dealer, list]) => ({ dealer, items: [...list].sort(planOrder), over: list.filter(isOver).length }))
    .sort((a, b) => (a.dealer === NO_DEALER) - (b.dealer === NO_DEALER)
      || b.over - a.over || b.items.length - a.items.length || a.dealer.localeCompare(b.dealer))
}

const priorityNote = (f) => `Customers more than ${PRIORITY_DAYS} days past the portal date whose work up to the net meter
  isn't finished and whose subsidy hasn't come in. On-hold customers and customers without a portal date are left out.
  ${f.byDealer ? `Dealers with the most customers past ${PORTAL_TARGET_DAYS} days come first; inside each dealer by group, most days first.`
    : 'By group (what is still to do); inside each group, most days first.'}`

function priorityHtml(shown, f, { showMoney, printedText, dealerPhones }) {
  const dealers = priorityByDealer(shown)
  const markMissing = f.portal === 'all'
  const mid = (i) => !isOver(i) // 31–45 days (everything shown is past 30)
  const cells = (items) => {
    const m = itemsMoney(items)
    const oldest = items.reduce((a, i) => Math.max(a, i.days ?? 0), 0)
    return `<td class="c"><b>${items.length}</b></td>
      <td class="c bad">${items.filter(isOver).length || ''}</td>
      <td class="c warn">${items.filter(mid).length || ''}</td>
      <td class="c">${items.length ? oldest : ''}</td>
      ${showMoney ? `<td class="amt got">${esc(fmtINR(m.received))}</td><td class="amt sub-amt">${esc(fmtINR(m.subsidy))}</td><td class="amt due-amt">${esc(fmtINR(m.balance))}</td>` : ''}`
  }
  const head = `<section class="summary">
    <div class="kicker">${esc(planTitle(f))} · ${esc(printedText)}</div>
    <h1>Installations — ${esc(planTitle(f))}</h1>
    <p class="meta">${filterLine(f)}</p>
    <p class="meta">${priorityNote(f)}</p>
    <table class="sum">
      <thead><tr>${f.byDealer ? '<th>Dealer</th><th>Mobile</th>' : '<th>Group</th>'}<th class="c">Customers ${PRIORITY_DAYS}+ days</th>
        <th class="c">Past ${PORTAL_TARGET_DAYS} days</th><th class="c">${PRIORITY_DAYS + 1}–${PORTAL_TARGET_DAYS} days</th>
        <th class="c">Most days</th>
        ${showMoney ? '<th class="amt">Received</th><th class="amt">Subsidy left</th><th class="amt">Balance</th>' : ''}</tr></thead>
      ${sheetSummaryRows(shown, dealers, f, { dealerPhones, cells, cols: 9, nobody: `Nobody is past ${PRIORITY_DAYS} days under these filters` })}
    </table>
    ${legend(false, showMoney)}
  </section>`
  return head + sheetSections(shown, dealers, f, {
    showMoney, printedText, dealerPhones,
    rowOpts: { remarks: true, markMissing, badges: showMoney ? priorityBadges : null },
    tiles: (d) => {
      const m = itemsMoney(d.items)
      return [
        ['Customers', d.items.length],
        [`Past ${PORTAL_TARGET_DAYS} days`, d.over, 'bad'],
        [`${PRIORITY_DAYS + 1}–${PORTAL_TARGET_DAYS} days`, d.items.length - d.over, 'warn'],
        ...(showMoney ? [['Received', esc(fmtINR(m.received)), 'got'], ['Subsidy left', esc(fmtINR(m.subsidy)), 'sub-amt'],
          ['Balance', esc(fmtINR(m.balance)), 'due-amt']] : []),
      ]
    },
  })
}

// The overlap between the two sheets is kept: each marks the other.
const priorityBadges = (it) => (it.days != null && it.days > COLLECT_DAYS && toCollect(it.row) > 0
  ? `<span class="tag pay" title="${esc(fmtINR(toCollect(it.row)))} still to collect before work (Collect payment sheet)">Under ₹1L paid</span>` : '')
const collectBadges = (it) => (noCost(it) ? '<span class="tag nocost" title="No system cost entered">Cost not set</span>' : '')
  + (isPriority(it) ? `<span class="tag p30" title="Also on the Priority (${PRIORITY_DAYS}+ days) sheet">Also ${PRIORITY_DAYS}+ (priority)</span>` : '')

/**
 * Collect payment view: the shown items by dealer, each most days first; the
 * dealer with the most still to collect first, then the most customers, then
 * A–Z ("Dealer not set" last). Pure.
 */
export function collectByDealer(items) {
  const m = new Map()
  for (const it of items) {
    const d = dealerOf(it.row)
    if (!m.has(d)) m.set(d, [])
    m.get(d).push(it)
  }
  return [...m.entries()]
    .map(([dealer, list]) => ({ dealer, items: [...list].sort(planOrder), due: sumToCollect(list) }))
    .sort((a, b) => (a.dealer === NO_DEALER) - (b.dealer === NO_DEALER)
      || b.due - a.due || b.items.length - a.items.length || a.dealer.localeCompare(b.dealer))
}

const collectNote = (f) => `Customers more than ${COLLECT_DAYS} days past the portal date who have paid less than
  ${fmtINR(COLLECT_TARGET)} (or less than the total, when the system costs less): collect this first, then start the work.
  Work up to the net meter not finished, subsidy not in; on-hold customers and customers without a portal date are left out.
  “To collect” = ${fmtINR(COLLECT_TARGET)} (or the total) − received.
  ${f.byDealer ? 'Dealers with the most to collect come first; inside each dealer by group, most days first.'
    : 'By group (what is still to do); inside each group, most days first.'}`

function collectHtml(shown, f, { showMoney, printedText, dealerPhones }) {
  const dealers = collectByDealer(shown)
  const markMissing = f.portal === 'all'
  const cells = (items) => {
    const m = itemsMoney(items)
    const oldest = items.reduce((a, i) => Math.max(a, i.days ?? 0), 0)
    return `<td class="c"><b>${items.length}</b></td>
      <td class="c bad">${items.filter(isPriority).length || ''}</td>
      <td class="c muted">${items.filter(noCost).length || ''}</td>
      <td class="c">${items.length ? oldest : ''}</td>
      <td class="amt got">${esc(fmtINR(m.received))}</td>
      <td class="amt due-amt"><b>${esc(fmtINR(sumToCollect(items)))}</b></td>`
  }
  const head = `<section class="summary">
    <div class="kicker">${esc(planTitle(f))} · ${esc(printedText)}</div>
    <h1>Installations — ${esc(planTitle(f))}</h1>
    <p class="meta">${filterLine(f)}</p>
    <p class="meta">${collectNote(f)}</p>
    <table class="sum">
      <thead><tr>${f.byDealer ? '<th>Dealer</th><th>Mobile</th>' : '<th>Group</th>'}<th class="c">Customers</th>
        <th class="c">Also ${PRIORITY_DAYS}+ (priority)</th><th class="c">Cost not set</th><th class="c">Most days</th>
        <th class="amt">Received</th><th class="amt">To collect</th></tr></thead>
      ${sheetSummaryRows(shown, dealers, f, { dealerPhones, cells, cols: 8, nobody: `Nobody to collect from under these filters` })}
    </table>
    ${legend(false, showMoney)}
  </section>`
  return head + sheetSections(shown, dealers, f, {
    showMoney, printedText, dealerPhones,
    rowOpts: { remarks: true, collect: true, markMissing, badges: collectBadges },
    tiles: (d) => {
      const m = itemsMoney(d.items)
      return [
        ['Customers', d.items.length],
        [`Also ${PRIORITY_DAYS}+`, d.items.filter(isPriority).length, 'bad'],
        ['Received', esc(fmtINR(m.received)), 'got'],
        ['To collect', esc(fmtINR(d.due)), 'due-amt'],
      ]
    },
  })
}

// ── Work plan view ─────────────────────────────────────────────────────────

const SUBSIDY_HOW = { portal: 'portal', kw: 'est. by kW', commercial: 'commercial' }

// The Own share cell: own share, the subsidy it leaves out, and what the job still needs.
function workCell(row, { job, need }) {
  const own = ownShare(row)
  const sub = `Subsidy ${fmtINR(subsidyOf(row))} (${SUBSIDY_HOW[subsidySource(row)] || 'est.'})`
  const state = need > 0
    ? `<div class="bad"><b>Needs ${esc(fmtINR(need))} more</b></div><div class="due">for ${esc(job.title.toLowerCase())} (${esc(fmtINR(jobBar(row, job.id)))})</div>`
    : ownSharePaid(row) ? '<div class="ok"><b>Own share paid</b></div>' : '<div class="ok">Ready</div>'
  return `<td class="amt">${own == null ? '<span class="muted">Cost not set</span>' : `<b>${esc(fmtINR(own))}</b>`}
    <div class="due">${esc(sub)}</div>${state}</td>`
}

const workBadges = (it) => (ownSharePaid(it.row) ? '<span class="tag paid" title="Paid everything except the subsidy">Own share paid</span>' : '')
  + (noCost(it) ? '<span class="tag nocost" title="No system cost entered: judged on the ₹ amounts alone">Cost not set</span>' : '')

const WORK_NOTE = `What can be done now with the money received. A customer is on every list whose job is still open:
  ${WORK_JOBS.map((j) => `<b>${esc(j.title)}</b> from ${esc(fmtINR(j.bar))} received`).join(', ')}
  — or from their own share (total − subsidy) when that is smaller, as the subsidy is paid only after it reaches them.
  Own share paid first, then most days since the portal date; no portal date last.
  Under each list, "Waiting for money": the job is open but not enough is received yet. On-hold customers are left out.`

function workHtml(shown, f, { showMoney, printedText }) {
  const plan = workPlan(shown)
  const sumNeed = (p) => p.waiting.reduce((a, i) => a + needMore(i.row, p.job.id), 0)
  const head = `<section class="summary">
    <div class="kicker">${esc(planTitle(f))} · ${esc(printedText)}</div>
    <h1>Installations — ${esc(planTitle(f))}</h1>
    <p class="meta">${filterLine(f)}</p>
    <p class="meta">${WORK_NOTE}</p>
    <table class="sum">
      <thead><tr><th>Job</th><th class="amt">Starts from</th><th class="c">Ready now</th><th class="c">Own share paid</th>
        <th class="c">Past ${PORTAL_TARGET_DAYS} days</th><th class="c">Waiting for money</th><th class="amt">Needed to start them</th></tr></thead>
      <tbody>${plan.map((p) => `<tr><td><b>${esc(p.job.title)}</b></td><td class="amt">${esc(fmtINR(p.job.bar))}</td>
        <td class="c"><b>${p.ready.length}</b></td>
        <td class="c ok">${p.ready.filter((i) => ownSharePaid(i.row)).length || ''}</td>
        <td class="c bad">${p.ready.filter(isOver).length || ''}</td>
        <td class="c warn">${p.waiting.length || ''}</td>
        <td class="amt due-amt">${p.waiting.length ? esc(fmtINR(sumNeed(p))) : ''}</td></tr>`).join('')}</tbody>
    </table>
    <p class="note">A customer can be on more than one list (for example wiring and panels, once the structure is up).</p>
    ${legend(false, showMoney)}
  </section>`
  const table = (items, job) => `<table><thead>${tableHead(showMoney, true, true, false, true)}</thead>
    <tbody>${items.map((it, i) => rowHtml(it, i + 1, { showMoney, showDealer: true, remarks: true,
    markMissing: f.portal === 'all', badges: workBadges, work: { job, need: needMore(it.row, job.id) } })).join('')}</tbody></table>`
  const sections = plan.map((p) => `<section class="group work" data-job="${esc(p.job.id)}">
    <h3>${esc(p.job.title)} — ready now <span class="count">${p.ready.length}</span>
      ${p.ready.filter(isOver).length ? `<span class="late-count">${p.ready.filter(isOver).length} past 45 days</span>` : ''}</h3>
    <p class="note">${esc(p.job.note)} Received at least ${esc(fmtINR(p.job.bar))} (or the own share). Own share paid first, then most days.</p>
    ${p.ready.length ? table(p.ready, p.job) : '<p class="empty">Nobody is ready for this job under these filters.</p>'}
    ${p.waiting.length ? `<h3 class="waiting">${esc(p.job.title)} — waiting for money <span class="count">${p.waiting.length}</span>
      <span class="late-count">${esc(fmtINR(sumNeed(p)))} needed</span></h3>
      <p class="note">The job is open but less than ${esc(fmtINR(p.job.bar))} (or the own share) is received. Collect the amount shown, then they move up.</p>
      ${table(p.waiting, p.job)}` : ''}
  </section>`).join('')
  return head + sections
}

/**
 * The report under the filters `f`, as the HTML that goes under the filter
 * bar. Pure (given `now`).
 */
export function planReportHtml(items, f, { showMoney = true, now = new Date(), dealerPhones = {} } = {}) {
  syncPriority(f)
  const printedText = now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  const shown = filterPlan(items, f)
  if (f.view === 'priority') {
    if (f.portal === 'hold') {
      return `<section class="summary"><h1>Installations — ${esc(planTitle(f))}</h1>
        <p class="empty">The Priority view leaves out on-hold customers. Pick another Portal choice, or the Groups / List view to see who is on hold.</p></section>`
    }
    return priorityHtml(shown, f, { showMoney, printedText, dealerPhones })
  }
  if (f.view === 'collect') {
    if (!showMoney) {
      return `<section class="summary"><h1>Installations — ${esc(planTitle(f))}</h1>
        <p class="empty">The Collect payment view needs the payment amounts.</p></section>`
    }
    if (f.portal === 'hold') {
      return `<section class="summary"><h1>Installations — ${esc(planTitle(f))}</h1>
        <p class="empty">The Collect payment view leaves out on-hold customers. Pick another Portal choice, or the Groups / List view to see who is on hold.</p></section>`
    }
    return collectHtml(shown, f, { showMoney, printedText, dealerPhones })
  }
  if (f.view === 'work') {
    if (!showMoney) {
      return `<section class="summary"><h1>Installations — ${esc(planTitle(f))}</h1>
        <p class="empty">The Work plan view needs the payment amounts.</p></section>`
    }
    if (f.portal === 'hold') {
      return `<section class="summary"><h1>Installations — ${esc(planTitle(f))}</h1>
        <p class="empty">The Work plan view leaves out on-hold customers. Pick another Portal choice, or the Groups / List view to see who is on hold.</p></section>`
    }
    return workHtml(shown, f, { showMoney, printedText })
  }
  if (f.byDealer) {
    const dealers = planByDealer(shown, f)
    return dealerSummary(dealers, f, { printedText, showMoney })
      + dealers.map((d) => dealerSection(d, f, { phone: dealerPhones[d.dealer], showMoney, printedText })).join('')
  }
  const { main, extra, held } = parts(shown, f)
  return summary(main, extra, f, { printedText, showMoney, held })
    + bodyHtml(main, extra, f, { showMoney, showDealer: true, newPage: true, held }).html
}

// ── The window ─────────────────────────────────────────────────────────────

const opt = (value, label, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`

// The filters this tab had before it was refreshed ({} for a newly opened plan).
function readTab(tab) {
  try {
    const p = JSON.parse(tab?.getItem(TAB_KEY) || 'null')
    if (!p) return {}
    return {
      ...readPrefs({ getItem: () => JSON.stringify({ ...p, portalStage: p.stage }) }),
      dealer: typeof p.dealer === 'string' ? p.dealer : '',
      type: TYPE_CHOICES.includes(p.type) ? p.type : '',
    }
  } catch {
    return {}
  }
}

function readPrefs(storage) {
  try {
    const p = JSON.parse(storage?.getItem(PREFS_KEY) || '{}')
    if (p.portal === 'both') p.portal = 'all' // the old "Both"
    return {
      portal: PORTAL_CHOICES.some(([k]) => k === p.portal) ? p.portal : PLAN_FILTER_DEFAULTS.portal,
      view: VIEW_CHOICES.some(([k]) => k === p.view) ? p.view : PLAN_FILTER_DEFAULTS.view,
      loan: typeof p.loan === 'string' ? p.loan : '',
      // Type isn't remembered: the plan always opens on All.
      // Saved as `portalStage`: the older `stage` is ignored, so everyone starts on the default once.
      stage: stageChoice(p.portalStage) ? p.portalStage : PLAN_FILTER_DEFAULTS.stage,
      byDealer: p.byDealer === true,
      priorityDays: cleanPriorityDays(p.priorityDays),
    }
  } catch {
    return {}
  }
}

/**
 * Write the 45-day plan with its filter bar over the page in `win` (its own tab:
 * pages/InstallationPrintPage.jsx).
 * @param {Array} rows  overview rows (all=true, category=new; + category=on_hold for admins)
 * @param {Object} opts { win, showMoney, dealerPhones: {name: mobile}, dealer (start on this dealer) }
 */
export function printFortyFiveDayPlan(rows, opts = {}) {
  const { win } = opts
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const items = planItems(rows, today)
  const showMoney = opts.showMoney !== false
  const storage = (() => { try { return window.localStorage } catch { return null } })()
  const tab = (() => { try { return window.sessionStorage } catch { return null } })()
  const f = { ...PLAN_FILTER_DEFAULTS, ...readPrefs(storage), dealer: opts.dealer || '', ...readTab(tab) }
  f.stage = stageForPortal(f.stage, f.portal, f.portal)
  const views = VIEW_CHOICES.filter(([k]) => showMoney || !MONEY_VIEWS.includes(k))
  if (!views.some(([k]) => k === f.view)) f.view = PLAN_FILTER_DEFAULTS.view

  win.document.open()
  win.document.write(`<!doctype html>
<html><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(planTitle(f))}</title>
<style>${PLAN_CSS}${DEALER_CSS}${FILTER_CSS}</style></head>
<body>
  <div class="toolbar">
    <label><span>Portal</span><select id="f-portal">${PORTAL_CHOICES.map(([k, l]) => opt(k, l, k === f.portal)).join('')}</select></label>
    <label><span>Dealer</span><select id="f-dealer"></select></label>
    <label><span>Bank loan</span><select id="f-loan"></select></label>
    <label><span>Type</span><select id="f-type"></select></label>
    <label><span>Portal stage</span><select id="f-stage"></select></label>
    <label><span>View</span><select id="f-view">${views.map(([k, l]) => opt(k, k === 'priority' ? `Priority (${f.priorityDays}+ days)` : l, k === f.view)).join('')}</select></label>
    <label id="f-days-box" title="Priority view: customers more than this many days past the portal date"><span>Priority days</span><input type="number" id="f-days" min="${PRIORITY_MIN}" max="${PRIORITY_MAX}" step="1" value="${f.priorityDays}" /></label>
    <label class="tick"><input type="checkbox" id="f-split"${f.byDealer ? ' checked' : ''} /> Each dealer on own pages</label>
    ${updatedHtml(now)}
    <button type="button" onclick="window.print()">Print</button>
  </div>
  <div id="report"></div>
</body></html>`)
  win.document.close()

  const doc = win.document
  const $ = (id) => doc.getElementById(id)
  function pickers() {
    const c = planChoices(items, f)
    $('f-dealer').innerHTML = opt('', `All dealers (${c.dealerTotal})`, !f.dealer)
      + c.dealers.map(([d, n]) => opt(d, `${d} (${n})`, d === f.dealer)).join('')
    $('f-loan').innerHTML = opt('', `All (${c.loanTotal})`, !f.loan)
      + opt(LOAN_ANY, `Bank loan — any bank (${c.loanAny})`, f.loan === LOAN_ANY)
      + opt(LOAN_NONE, `No bank loan (${c.loanNone})`, f.loan === LOAN_NONE)
      + (c.banks.length ? `<optgroup label="One bank">${c.banks.map(([b, n]) => opt(b, `${b} (${n})`,
        b.toLowerCase() === f.loan.toLowerCase())).join('')}</optgroup>` : '')
    $('f-type').innerHTML = opt('', `All (${c.typeTotal})`, !f.type)
      + c.types.map(([t, n]) => opt(t, `${t} (${n})`, t === f.type)).join('')
    $('f-stage').innerHTML = opt('', `All (${c.stageTotal})`, !f.stage)
      + opt(DEFAULT_STAGE_FILTER, `${STAGE_FILTER_LABEL[DEFAULT_STAGE_FILTER]} (${c.stageToSubmit})`, f.stage === DEFAULT_STAGE_FILTER)
      + opt(STAGE_OURS, `Our move on the portal (${c.stageOurs})`, f.stage === STAGE_OURS)
      + `<optgroup label="One stage">${c.stages.map(([k, l, n]) => opt(k, `${l} (${n})`, k === f.stage)).join('')}</optgroup>`
  }
  function render() {
    pickers()
    $('f-view').querySelector('option[value="priority"]').textContent = `Priority (${f.priorityDays}+ days)`
    $('f-days-box').style.display = f.view === 'priority' || f.view === 'collect' ? '' : 'none'
    $('f-days').classList.toggle('on', f.priorityDays !== PORTAL_WARN_DAYS)
    for (const [id, active] of [['f-dealer', !!f.dealer], ['f-loan', !!f.loan], ['f-type', !!f.type], ['f-stage', !!f.stage], ['f-portal', f.portal !== 'found']]) {
      $(id).classList.toggle('on', active)
    }
    doc.title = planTitle(f)
    $('report').innerHTML = planReportHtml(items, f, { showMoney, now, dealerPhones: opts.dealerPhones || {} })
    try {
      storage?.setItem(PREFS_KEY, JSON.stringify({ portal: f.portal, view: f.view, loan: f.loan, portalStage: f.stage, byDealer: f.byDealer, priorityDays: f.priorityDays }))
      tab?.setItem(TAB_KEY, JSON.stringify(f))
    } catch { /* private mode: not remembered */ }
  }
  const on = (id, key, read = (el) => el.value) => $(id).addEventListener('change', (e) => {
    f[key] = read(e.target)
    render()
  })
  $('f-portal').addEventListener('change', (e) => {
    f.stage = stageForPortal(f.stage, f.portal, e.target.value)
    f.portal = e.target.value
    render()
  })
  on('f-dealer', 'dealer')
  on('f-loan', 'loan')
  on('f-type', 'type')
  on('f-stage', 'stage')
  on('f-view', 'view')
  on('f-split', 'byDealer', (el) => el.checked)
  // Any number of days (1–200); a blank or wrong entry goes back to the last good value.
  $('f-days').addEventListener('change', (e) => {
    const n = Math.floor(Number(e.target.value))
    if (Number.isFinite(n) && n >= PRIORITY_MIN && n <= PRIORITY_MAX) f.priorityDays = n
    e.target.value = f.priorityDays
    render()
  })
  render()
}
