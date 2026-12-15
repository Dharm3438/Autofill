// "45-day plan" printout (Installations page → 45-day plan).
//
// Every new customer (not on hold) who is on the government portal and whose
// work up to the net meter isn't finished, in priority groups so the office
// sees what to push next. Target: everything done within 45 days of the
// portal date (SUBSIDY_APP_DATE).
//
// Groups (by the four site jobs: Structure, Wiring, Inverter, Panels):
//   1. Site work done — paperwork / net meter pending (Docs, DCR, RTS, Net meter)
//   2. One site job left        (usually the panels)
//   3. Two site jobs left       (usually inverter + panels)
//   4. Three site jobs left     (usually only the structure is up)
//   5. Not started
// Customers with all four site jobs and all four paperwork steps done are left
// out. Inside a group: most days since the portal date first.
//
// Rows come from GET /api/installations/overview?all=true&category=new&portal=found
// (no on-hold customers). Opened like the other prints: the page opens the
// window inside the click (openPrintWindow) and fills it here.
//
// The same report for **Portal missing** customers (`portal: 'missing'`: in the
// app but not on the portal's application list, `?portal=missing`): same groups,
// rows and summary. Many have no portal date, so no day count: they come after
// the dated ones in each group, oldest registered first, and show the
// registered date instead. This version also lists customers **on hold**
// (`?category=on_hold`, any category; admins only), marked "On hold" with
// who / when / why, because some of them have work done that was forgotten.
//
// **Dealer-wise 45-day plan** (`byDealer: true`): the same
// customers, groups and rows as the 45-day plan, split by dealer so each
// dealer can be handed their own pages. Page 1 = one line per dealer (group
// counts, past 45 / 39–45 / under 39 days, money); then each dealer starts on
// a new page (name, mobile from the dealer list, tiles) with their customers in
// the same five groups, numbered from 1, then one last table "Portal missing":
// the dealer's customers not on the portal's list (the Portal missing plan's
// rules, new and on hold), with a sub-heading per group, numbered on. Dealers
// with only portal-missing customers get pages too. The window's Show picker
// prints one dealer.
//
// **45-day plan, one list** (`flat: true`): the 45-day plan's customers, rows
// and badges in one table with no groups, the most days since the portal date
// first.

import { PORTAL_TARGET_DAYS, PORTAL_WARN_DAYS } from './portalDays'
import { NO_DEALER } from './printPendingByDealer'
import { addDealerSend } from './dealerReportShare'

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
  { id: 1, title: 'Site work done — paperwork & net meter pending',
    note: 'Structure, wiring, inverter and panels are done. Finish Docs, DCR, RTS and the net meter.' },
  { id: 2, title: 'One site job left',
    note: 'Three of structure / wiring / inverter / panels done — mostly only the panels left.' },
  { id: 3, title: 'Two site jobs left',
    note: 'Two of structure / wiring / inverter / panels done — mostly inverter and panels left.' },
  { id: 4, title: 'Three site jobs left',
    note: 'Only one of structure / wiring / inverter / panels done — mostly only the structure is up.' },
  { id: 5, title: 'Not started',
    note: 'None of structure / wiring / inverter / panels done yet.' },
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

// The two versions of the report (`portal` option).
export const PLAN_MODES = {
  found: {
    title: '45-day plan',
    heading: 'Installations — 45-day plan',
    meta: "New customers on the portal (not on hold) whose work up to the net meter isn't finished.",
  },
  missing: {
    title: 'Portal missing plan',
    heading: 'Installations — Portal missing plan',
    meta: "New and on-hold customers in the app who are not on the portal's application list and whose work up to the net meter isn't finished. On-hold customers are marked “On hold”. Customers without a portal date have no day count: they come last in each group, oldest registered first.",
  },
}

const isDone = (row, key) => (row.steps || []).some((s) => s.key === key && s.status === 'done')

function tone(days) {
  if (days == null) return 'none'
  if (days > PORTAL_TARGET_DAYS) return 'bad'
  if (days > PORTAL_WARN_DAYS) return 'warn'
  return 'ok'
}

/**
 * Sort rows into the five groups. Pure; `today` is a local-midnight Date.
 * Returns PLAN_GROUPS with `items` [{row, days, left: [labels]}], each most
 * days first (no portal date last), then name.
 */
export function groupFortyFiveDayPlan(rows, today, { portal = 'found' } = {}) {
  const groups = PLAN_GROUPS.map((g) => ({ ...g, items: [] }))
  const wanted = portal === 'missing'
  for (const row of rows || []) {
    // On hold: only in the Portal missing version (any category). Otherwise new only.
    if (row.on_hold ? !wanted : row.customer_category === 'old') continue
    if (Boolean(row.portal_found) !== !wanted) continue
    const siteLeft = SITE_JOBS.filter((j) => !isDone(row, j.key))
    const paperLeft = PAPER_JOBS.filter((j) => !isDone(row, j.key))
    if (!siteLeft.length && !paperLeft.length) continue // finished up to the net meter
    const group = groups[siteLeft.length] // 0 left → group 1 … 4 left → group 5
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
// white = still to do (the short code in both, so it reads in black and white).
function stepChips(row) {
  return `<div class="chips">${STEP_BOXES.map((s) => (isDone(row, s.key)
    ? `<span class="chip done" title="${esc(s.label)}: done">${esc(s.short)}</span>`
    : `<span class="chip" title="${esc(s.label)}: to do">${esc(s.short)}</span>`)).join('')}</div>`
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

function typeTag(t) {
  if (t === 'Commercial') return '<span class="tag com" title="Commercial">C</span>'
  if (t === 'Residential') return '<span class="tag res" title="Residential">R</span>'
  return ''
}

// Inspection done / pending (INSPECTION_DONE on the overview rows).
function inspectionTag(row) {
  if (row.INSPECTION_DONE == null) return ''
  return row.INSPECTION_DONE
    ? '<span class="tag insp-done">Inspection done</span>'
    : '<span class="tag insp-pending">Inspection pending</span>'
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

function rowHtml({ row, days, left }, n, { showMoney, showDealer = true }) {
  const noCost = row.payment_status === 'no_cost'
  const balance = Number(row.remaining_payment || 0)
  const sub = [row.CONSUMER_PHONE, row.CONSUMER_NO, row.SUBSIDY_APP_NO].filter(Boolean).map(esc).join(' · ')
  const t = tone(days)
  const daysCell = days == null
    ? '<td class="days none">—<div class="due">No portal date</div></td>'
    : `<td class="days ${t}"><b>${days}</b><div class="due">${days > PORTAL_TARGET_DAYS
      ? `${days - PORTAL_TARGET_DAYS} over`
      : `${PORTAL_TARGET_DAYS - days} left`}</div></td>`
  const money = showMoney
    ? `<td class="amt">${noCost ? '<span class="muted">Not set</span>' : esc(fmtINR(row.total_payment))}</td>
       <td class="amt got">${esc(fmtINR(row.received_payment))}</td>
       <td class="amt ${noCost ? 'muted' : balance > 0 ? 'due-amt' : 'got'}">${
  noCost ? '—' : balance > 0 ? esc(fmtINR(balance)) : 'Paid'}</td>`
    : ''
  return `<tr>
    <td class="num">${n}</td>
    <td class="cust">
      <div class="name"><b>${esc(row.CONSUMER_NAME || 'Unnamed')}</b>
        ${row.NAME_CHANGE ? '<span class="tag nc">Name change</span>' : ''}${holdTag(row)}${inspectionTag(row)}</div>
      ${holdLine(row)}
      <div class="sub">${sub || '—'}</div>
      ${row.INSTALLATION_CITY ? `<div class="sub">${esc(row.INSTALLATION_CITY)}</div>` : ''}
      ${row.BANK_LOAN ? `<div class="loan">Bank loan: <b>${esc(row.BANK_LOAN)}</b></div>` : ''}
      ${stepChips(row)}
      <div class="left">Left: ${esc(left.join(', '))}</div>
    </td>
    <td class="equip">${equipmentHtml(row)}</td>
    ${showDealer ? `<td class="dealer">${esc(row.DEALER_NAME || '') || '<span class="muted">Not set</span>'}</td>` : ''}
    <td class="c">${row.SOLAR_CAPACITY ? esc(row.SOLAR_CAPACITY) : '—'} ${typeTag(row.INSTALLATION_TYPE)}</td>
    <td class="c">${esc(fmtDate(row.SUBSIDY_APP_DATE)) || '—'}
      ${row.SUBSIDY_APP_DATE ? `<div class="due">Due ${esc(dueDate(row.SUBSIDY_APP_DATE))}</div>`
    : row.REGISTERED_DATE ? `<div class="due">Registered ${esc(fmtDate(row.REGISTERED_DATE))}</div>` : ''}</td>
    ${daysCell}
    ${money}
  </tr>`
}

export function tableHead(showMoney, showDealer = true) {
  return `<tr>
    <th class="num">#</th><th>Customer · steps</th><th>Inverter / panels</th>${showDealer ? '<th>Dealer</th>' : ''}<th class="c">kW</th>
    <th class="c">Portal date</th><th class="c">Days</th>
    ${showMoney ? '<th class="amt">Total</th><th class="amt">Received</th><th class="amt">Balance</th>' : ''}
  </tr>`
}

function groupSection(g, startAt, { showMoney, showDealer = true, newPage = true }) {
  if (!g.items.length) {
    return `<h3>${g.id} · ${esc(g.title)} <span class="count">0</span> <span class="none">— none</span></h3>`
  }
  const late = g.items.filter((i) => i.days != null && i.days > PORTAL_TARGET_DAYS).length
  return `<section class="${newPage ? 'group' : 'dgroup'}">
    <h3>${g.id} · ${esc(g.title)} <span class="count">${g.items.length}</span>
      ${late ? `<span class="late-count">${late} past 45 days</span>` : ''}</h3>
    <p class="note">${esc(g.note)}</p>
    <table><thead>${tableHead(showMoney, showDealer)}</thead>
      <tbody>${g.items.map((it, i) => rowHtml(it, startAt + i, { showMoney, showDealer })).join('')}</tbody></table>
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

function summary(groups, printedText, showMoney, mode) {
  const noDateCol = mode === PLAN_MODES.missing
  const count = (g, f) => g.items.filter(f).length
  const over = (i) => i.days != null && i.days > PORTAL_TARGET_DAYS
  const soon = (i) => i.days != null && i.days > PORTAL_TARGET_DAYS - 7 && i.days <= PORTAL_TARGET_DAYS
  const ok = (i) => i.days != null && i.days <= PORTAL_TARGET_DAYS - 7
  const noDate = (i) => i.days == null
  const held = (i) => i.row.on_hold
  const money = (g) => g.items.reduce((a, { row }) => {
    if (row.payment_status !== 'no_cost') a.balance += Number(row.remaining_payment || 0)
    a.received += Number(row.received_payment || 0)
    return a
  }, { received: 0, balance: 0 })
  const all = groups.flatMap((g) => g.items)
  const totalMoney = money({ items: all })
  const line = (g) => {
    const m = money(g)
    return `<tr>
      <td><b>${g.id} · ${esc(g.title)}</b></td>
      <td class="c"><b>${g.items.length}</b></td>
      <td class="c bad">${count(g, over) || ''}</td>
      <td class="c warn">${count(g, soon) || ''}</td>
      <td class="c">${count(g, ok) || ''}</td>
      ${noDateCol ? `<td class="c muted">${count(g, noDate) || ''}</td><td class="c bad">${count(g, held) || ''}</td>` : ''}
      ${showMoney ? `<td class="amt got">${esc(fmtINR(m.received))}</td><td class="amt due-amt">${esc(fmtINR(m.balance))}</td>` : ''}
    </tr>`
  }
  return `<section class="summary">
    <div class="kicker">${esc(mode.title)} · ${esc(printedText)}</div>
    <h1>${esc(mode.heading)}</h1>
    <p class="meta">${esc(mode.meta)}
      Target: done within ${PORTAL_TARGET_DAYS} days of the portal date. Most urgent first in every group.</p>
    <table class="sum">
      <thead><tr><th>Group</th><th class="c">Customers</th><th class="c">Past 45 days</th>
        <th class="c">39–45 days</th><th class="c">Under 39 days</th>
        ${noDateCol ? '<th class="c">No portal date</th><th class="c">On hold</th>' : ''}
        ${showMoney ? '<th class="amt">Received</th><th class="amt">Balance</th>' : ''}</tr></thead>
      <tbody>${groups.map(line).join('')}</tbody>
      <tfoot><tr><td>Total</td><td class="c">${all.length}</td>
        <td class="c">${all.filter(over).length}</td><td class="c">${all.filter(soon).length}</td>
        <td class="c">${all.filter(ok).length}</td>
        ${noDateCol ? `<td class="c">${all.filter(noDate).length}</td><td class="c">${all.filter(held).length}</td>` : ''}
        ${showMoney ? `<td class="amt">${esc(fmtINR(totalMoney.received))}</td><td class="amt">${esc(fmtINR(totalMoney.balance))}</td>` : ''}
      </tr></tfoot>
    </table>
    ${(() => {
    const need = stillToInstall(all.map((i) => i.row))
    return `${needTable('Panels still to install', 'Panels', need.panels)}
      ${needTable('Inverters still to install', 'Inverters', need.inverters)}
      <p class="note">"Structure up" = can be installed now; "all listed" also counts customers whose structure isn't up yet.</p>`
  })()}
    <p class="legend"><b>Steps:</b> ${STEP_BOXES.map((s) => `${esc(s.short)} = ${esc(s.label)}`).join(' · ')}
      &nbsp;·&nbsp; green box = done, white box = still to do.
      <b>Days</b> = since the portal date: <span class="ok">green</span> up to ${PORTAL_WARN_DAYS},
      <span class="warn">amber</span> ${PORTAL_WARN_DAYS + 1}–${PORTAL_TARGET_DAYS},
      <span class="bad">red</span> over ${PORTAL_TARGET_DAYS}.</p>
  </section>`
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
  .tag.hold { color: #b91c1c; border-color: #fca5a5; background: #fef2f2; margin-left: 4px; }
  .tag.insp-done { color: #1f7a4d; border-color: #86efac; margin-left: 4px; }
  .tag.insp-pending { color: #c2410c; border-color: #fdba74; background: #fff7ed; margin-left: 4px; }
  .hold-line { font-size: 9.5px; color: #b91c1c; }
  td.days { text-align: center; white-space: nowrap; width: 46px; }
  td.days b { font-size: 14px; }
  .due { font-size: 8.5px; color: #5a6b62; font-weight: 400; }
  td.days.ok b, .ok { color: #1f7a4d; }
  td.days.warn b, .warn { color: #b45309; }
  td.days.bad b, .bad { color: #b91c1c; }
  td.days.bad { background: #fef2f2; }
  .chips { display: flex; flex-wrap: nowrap; gap: 2px; margin-top: 3px; }
  .chip { display: inline-block; min-width: 17px; padding: 1px 2px; text-align: center; font-size: 7.5px;
    font-weight: 700; line-height: 10px; border: 1px solid #9aa8a0; border-radius: 2px; color: #4b5a52; background: #fff; }
  .chip.done { background: #1f7a4d; border-color: #1f7a4d; color: #fff; }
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
  table.sum { margin-top: 12px; font-size: 12px; }
  table.sum td, table.sum th { padding: 6px 8px; }
  table.sum th { font-size: 10.5px; }
  tfoot td { font-weight: 700; border-top: 2px solid #1a3a2a; }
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

/** The whole report as an HTML document. */
export function fortyFiveDayPlanHtml(rows, { showMoney = true, now = new Date(), portal = 'found' } = {}) {
  const mode = PLAN_MODES[portal] || PLAN_MODES.found
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const printedText = now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  const groups = groupFortyFiveDayPlan(rows, today, { portal })
  let n = 1
  const sections = groups.map((g) => {
    const html = groupSection(g, n, { showMoney })
    n += g.items.length
    return html
  }).join('')
  return `<!doctype html>
<html><head><meta charset="utf-8" />
<title>${esc(mode.title)}</title>
<style>${PLAN_CSS}</style></head>
<body>
  <div class="toolbar">
    <span>Landscape A4 · each group starts on a new page</span>
    <button type="button" onclick="window.print()">Print</button>
  </div>
  ${summary(groups, printedText, showMoney, mode)}
  ${sections}
</body></html>`
}

// ── 45-day plan, one list ──────────────────────────────────────────────────
// The same customers, rows, badges and summary figures as the 45-day plan, but
// in one table (no groups), the most days since the portal date first.

function flatSummary(items, printedText, showMoney) {
  const m = itemsMoney(items)
  return `<section class="summary">
    <div class="kicker">45-day plan — one list · ${esc(printedText)}</div>
    <h1>Installations — 45-day plan (one list)</h1>
    <p class="meta">${esc(PLAN_MODES.found.meta)}
      Target: done within ${PORTAL_TARGET_DAYS} days of the portal date. One table, not grouped:
      the most days since the portal date first.</p>
    <table class="sum">
      <thead><tr><th class="c">Customers</th><th class="c">Past 45 days</th>
        <th class="c">39–45 days</th><th class="c">Under 39 days</th>
        ${showMoney ? '<th class="amt">Received</th><th class="amt">Balance</th>' : ''}</tr></thead>
      <tbody><tr><td class="c"><b>${items.length}</b></td>
        <td class="c bad">${items.filter(isOver).length || ''}</td>
        <td class="c warn">${items.filter(isSoon).length || ''}</td>
        <td class="c">${items.filter(isOk).length || ''}</td>
        ${showMoney ? `<td class="amt got">${esc(fmtINR(m.received))}</td><td class="amt due-amt">${esc(fmtINR(m.balance))}</td>` : ''}
      </tr></tbody>
    </table>
    ${(() => {
    const need = stillToInstall(items.map((i) => i.row))
    return `${needTable('Panels still to install', 'Panels', need.panels)}
      ${needTable('Inverters still to install', 'Inverters', need.inverters)}
      <p class="note">"Structure up" = can be installed now; "all listed" also counts customers whose structure isn't up yet.</p>`
  })()}
    <p class="legend"><b>Steps:</b> ${STEP_BOXES.map((s) => `${esc(s.short)} = ${esc(s.label)}`).join(' · ')}
      &nbsp;·&nbsp; green box = done, white box = still to do.
      <b>Days</b> = since the portal date: <span class="ok">green</span> up to ${PORTAL_WARN_DAYS},
      <span class="warn">amber</span> ${PORTAL_WARN_DAYS + 1}–${PORTAL_TARGET_DAYS},
      <span class="bad">red</span> over ${PORTAL_TARGET_DAYS}.</p>
  </section>`
}

/** The one-list 45-day plan as an HTML document. */
export function flatPlanHtml(rows, { showMoney = true, now = new Date() } = {}) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const printedText = now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  const items = flatFortyFiveDayPlan(rows, today)
  const late = items.filter(isOver).length
  const list = items.length
    ? `<section class="group">
    <h3>All customers, most days first <span class="count">${items.length}</span>
      ${late ? `<span class="late-count">${late} past 45 days</span>` : ''}</h3>
    <table><thead>${tableHead(showMoney)}</thead>
      <tbody>${items.map((it, i) => rowHtml(it, i + 1, { showMoney })).join('')}</tbody></table>
  </section>`
    : '<h3>No customers to list <span class="none">— none</span></h3>'
  return `<!doctype html>
<html><head><meta charset="utf-8" />
<title>45-day plan — one list</title>
<style>${PLAN_CSS}</style></head>
<body>
  <div class="toolbar">
    <span>Landscape A4 · one table, most days first</span>
    <button type="button" onclick="window.print()">Print</button>
  </div>
  ${flatSummary(items, printedText, showMoney)}
  ${list}
</body></html>`
}

// ── Dealer-wise 45-day plan ────────────────────────────────────────────────

// Day bands over plan items ({days}), as in the summary.
const isOver = (i) => i.days != null && i.days > PORTAL_TARGET_DAYS
const isSoon = (i) => i.days != null && i.days > PORTAL_TARGET_DAYS - 7 && i.days <= PORTAL_TARGET_DAYS
const isOk = (i) => i.days != null && i.days <= PORTAL_TARGET_DAYS - 7

function itemsMoney(items) {
  return items.reduce((a, { row }) => {
    if (row.payment_status !== 'no_cost') a.balance += Number(row.remaining_payment || 0)
    a.received += Number(row.received_payment || 0)
    return a
  }, { received: 0, balance: 0 })
}

/**
 * The 45-day plan split by dealer. Pure; `today` is a local-midnight Date.
 * Returns [{dealer, groups: PLAN_GROUPS with items, items, missing}],
 * dealers A–Z with "Dealer not set" last; dealers with nobody listed left out.
 * `groups` / `items` = customers on the portal (the 45-day plan's order inside
 * each group); `missing` = the dealer's Portal missing customers (the Portal
 * missing plan's rules: new and on hold), group 1 first, then that plan's order
 * — printed as one extra table at the end of the dealer's pages.
 */
export function groupPlanByDealer(rows, today) {
  const byDealer = new Map()
  const dealerOf = (item) => {
    const dealer = clean(item.row.DEALER_NAME) || NO_DEALER
    if (!byDealer.has(dealer)) {
      byDealer.set(dealer, {
        dealer, groups: PLAN_GROUPS.map((pg) => ({ ...pg, items: [] })), items: [], missing: [],
      })
    }
    return byDealer.get(dealer)
  }
  groupFortyFiveDayPlan(rows, today, { portal: 'found' }).forEach((g, gi) => {
    for (const item of g.items) {
      const d = dealerOf(item)
      d.groups[gi].items.push(item)
      d.items.push(item)
    }
  })
  groupFortyFiveDayPlan(rows, today, { portal: 'missing' }).forEach((g) => {
    for (const item of g.items) dealerOf(item).missing.push({ ...item, group: g })
  })
  return [...byDealer.values()].sort((a, b) => (a.dealer === NO_DEALER) - (b.dealer === NO_DEALER)
    || a.dealer.localeCompare(b.dealer))
}

function dealerSummary(dealers, printedText, showMoney, dealerFilter) {
  const all = dealers.flatMap((d) => d.items)
  const cells = (items, groups, missing) => {
    const m = itemsMoney(items)
    return `${groups.map((g) => `<td class="c">${g.items.length || ''}</td>`).join('')}
      <td class="c"><b>${items.length}</b></td>
      <td class="c bad">${items.filter(isOver).length || ''}</td>
      <td class="c warn">${items.filter(isSoon).length || ''}</td>
      <td class="c">${items.filter(isOk).length || ''}</td>
      ${showMoney ? `<td class="amt got">${esc(fmtINR(m.received))}</td><td class="amt due-amt">${esc(fmtINR(m.balance))}</td>` : ''}
      <td class="c muted">${missing.length || ''}</td>`
  }
  const allMissing = dealers.flatMap((d) => d.missing)
  const totalGroups = PLAN_GROUPS.map((pg, gi) => ({ items: dealers.flatMap((d) => d.groups[gi].items) }))
  const need = stillToInstall(all.map((i) => i.row))
  return `<section class="summary">
    <div class="kicker">45-day plan by dealer · ${esc(printedText)}</div>
    <h1>Installations — 45-day plan by dealer</h1>
    <p class="meta">New customers on the portal (not on hold) whose work up to the net meter isn't finished, one dealer per page.
      Each dealer's customers not on the portal's list (new and on hold) follow in a last table, "Portal missing".
      ${dealerFilter ? `Dealer: <b>${esc(dealerFilter)}</b>.` : ''}
      Target: done within ${PORTAL_TARGET_DAYS} days of the portal date. Most urgent first in every group.</p>
    <table class="sum">
      <thead><tr><th>Dealer</th>${PLAN_GROUPS.map((g) => `<th class="c" title="${esc(g.title)}">Group ${g.id}</th>`).join('')}
        <th class="c">Customers</th><th class="c">Past 45 days</th><th class="c">39–45 days</th><th class="c">Under 39 days</th>
        ${showMoney ? '<th class="amt">Received</th><th class="amt">Balance</th>' : ''}
        <th class="c" title="Not on the portal's list: last table of each dealer">Portal missing</th></tr></thead>
      <tbody>${dealers.map((d) => `<tr><td><b>${esc(d.dealer)}</b></td>${cells(d.items, d.groups, d.missing)}</tr>`).join('')
  || '<tr><td colspan="13" class="muted c">Nobody listed</td></tr>'}</tbody>
      ${dealers.length ? `<tfoot><tr><td>Total (${dealers.length} dealers)</td>${cells(all, totalGroups, allMissing)}</tr></tfoot>` : ''}
    </table>
    <p class="legend"><b>Groups:</b> ${PLAN_GROUPS.map((g) => `${g.id} = ${esc(g.title)}`).join(' · ')}</p>
    ${needTable('Panels still to install', 'Panels', need.panels)}
    ${needTable('Inverters still to install', 'Inverters', need.inverters)}
    <p class="note">"Structure up" = can be installed now; "all listed" also counts customers whose structure isn't up yet.
      Portal missing customers are not counted here.</p>
    <p class="legend"><b>Steps:</b> ${STEP_BOXES.map((s) => `${esc(s.short)} = ${esc(s.label)}`).join(' · ')}
      &nbsp;·&nbsp; green box = done, white box = still to do.
      <b>Days</b> = since the portal date: <span class="ok">green</span> up to ${PORTAL_WARN_DAYS},
      <span class="warn">amber</span> ${PORTAL_WARN_DAYS + 1}–${PORTAL_TARGET_DAYS},
      <span class="bad">red</span> over ${PORTAL_TARGET_DAYS}.</p>
  </section>`
}

// The dealer's Portal missing customers: one table, numbered on from the
// portal ones, each row with its group (the same five groups).
function missingSection(missing, startAt, { showMoney }) {
  if (!missing.length) return ''
  const held = missing.filter((i) => i.row.on_hold).length
  const noDate = missing.filter((i) => i.days == null).length
  const rows = missing.map((it, i) => {
    const prev = missing[i - 1]
    const head = !prev || prev.group.id !== it.group.id
      ? `<tr class="gsub"><td colspan="${showMoney ? 9 : 6}">${it.group.id} · ${esc(it.group.title)}</td></tr>`
      : ''
    return head + rowHtml(it, startAt + i, { showMoney, showDealer: false })
  }).join('')
  return `<section class="dgroup missing">
    <h3>Portal missing <span class="count">${missing.length}</span>
      ${held ? `<span class="late-count">${held} on hold</span>` : ''}</h3>
    <p class="note">In the app but not on the portal's application list, work up to the net meter not finished.
      ${noDate ? `${noDate} without a portal date (no day count; oldest registered first in their group).` : ''}</p>
    <table><thead>${tableHead(showMoney, false)}</thead><tbody>${rows}</tbody></table>
  </section>`
}

function dealerSection(d, { phone, showMoney, printedText }) {
  const m = itemsMoney(d.items)
  const tile = (label, value, cls = '') => `<div><span>${label}</span><b class="${cls}">${value}</b></div>`
  let n = 1
  // Only the groups this dealer has customers in (saves paper).
  const groups = d.groups.filter((g) => g.items.length).map((g) => {
    const html = groupSection(g, n, { showMoney, showDealer: false, newPage: false })
    n += g.items.length
    return html
  }).join('')
  return `<section class="dealer" data-dealer="${esc(d.dealer)}">
    <div class="dhead">
      <div>
        <div class="kicker">45-day plan · ${esc(printedText)}</div>
        <h2>${esc(d.dealer)}</h2>
        ${phone ? `<div class="sub">Mobile: <b>${esc(phone)}</b></div>` : ''}
      </div>
      <div class="tiles">
        ${tile('Customers', d.items.length)}
        ${tile('Past 45 days', d.items.filter(isOver).length, 'bad')}
        ${tile('39–45 days', d.items.filter(isSoon).length, 'warn')}
        ${tile('Under 39 days', d.items.filter(isOk).length, 'ok')}
        ${showMoney ? `${tile('Received', esc(fmtINR(m.received)), 'got')}${tile('Balance', esc(fmtINR(m.balance)), 'due-amt')}` : ''}
        ${d.missing.length ? tile('Portal missing', d.missing.length) : ''}
      </div>
    </div>
    ${groups}
    ${missingSection(d.missing, n, { showMoney })}
  </section>`
}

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
  tr.gsub td { background: #f1f5f2; font-weight: 600; color: #1a3a2a; font-size: 10px; padding: 3px 6px; }
`

/** The dealer-wise report as an HTML document. */
export function dealerPlanHtml(rows, { showMoney = true, now = new Date(), dealerPhones = {}, dealerFilter = '' } = {}) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const printedText = now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  const dealers = groupPlanByDealer(rows, today)
  const options = dealers.map((d) => `<option value="${esc(d.dealer)}">${esc(d.dealer)} (${d.items.length}${
    d.missing.length ? ` + ${d.missing.length} portal missing` : ''})</option>`).join('')
  return `<!doctype html>
<html><head><meta charset="utf-8" />
<title>45-day plan by dealer</title>
<style>${PLAN_CSS}${DEALER_CSS}</style></head>
<body>
  <div class="toolbar">
    <span>Landscape A4 · each dealer on their own pages</span>
    <label><span>Show</span>
      <select onchange="(function(v){
        document.querySelectorAll('section.dealer').forEach(function(s){
          s.classList.toggle('hidden', v !== '' && s.getAttribute('data-dealer') !== v) });
        document.querySelector('section.summary').classList.toggle('hidden', v !== '');
      })(this.value)">
        <option value="">All dealers + summary</option>${options}
      </select></label>
    <button type="button" onclick="window.print()">Print</button>
  </div>
  ${dealerSummary(dealers, printedText, showMoney, dealerFilter)}
  ${dealers.map((d) => dealerSection(d, { phone: dealerPhones[d.dealer], showMoney, printedText })).join('')}
</body></html>`
}

/**
 * Fill `win` with the report.
 * @param {Array} rows   overview rows (all=true, category=new, portal=found|missing)
 * @param {Object} opts  { win, showMoney, portal: 'found' (default) | 'missing',
 *                         byDealer (rows of both kinds: portal found per group,
 *                         portal missing in a last table), dealerPhones: {name: mobile}, dealerFilter,
 *                         flat (the 45-day plan's customers in one table, most days first) }
 * @returns {boolean} false if the window was closed
 */
export function printFortyFiveDayPlan(rows, opts = {}) {
  const showMoney = opts.showMoney !== false
  const html = opts.flat
    ? flatPlanHtml(rows, { showMoney })
    : opts.byDealer
    ? dealerPlanHtml(rows, { showMoney, dealerPhones: opts.dealerPhones, dealerFilter: opts.dealerFilter })
    : fortyFiveDayPlanHtml(rows, { showMoney, portal: opts.portal })
  const win = opts.win || window.open('', '_blank')
  if (!win || win.closed) return false
  win.document.open()
  win.document.write(html)
  win.document.close()
  if (opts.byDealer) addDealerSend(win, dealerSendInfo(rows, { showMoney, dealerPhones: opts.dealerPhones }))
  return true
}

// What "Send to dealers" needs for the dealer-wise plan: per dealer the
// mobile and the WhatsApp summary lines.
function dealerSendInfo(rows, { showMoney, dealerPhones = {}, now = new Date() }) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const dateText = now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  return {
    title: '45-day plan',
    dateText,
    dealers: groupPlanByDealer(rows, today).map((d) => {
      const m = itemsMoney([...d.items, ...d.missing])
      const n = d.items.length + d.missing.length
      return {
        dealer: d.dealer,
        phone: dealerPhones[d.dealer],
        count: `${n} customer${n === 1 ? '' : 's'}`,
        lines: [
          `Customers on the 45-day plan: *${d.items.length}*`,
          d.items.length ? `• Past ${PORTAL_TARGET_DAYS} days: ${d.items.filter(isOver).length}` : '',
          d.items.length ? `• ${PORTAL_TARGET_DAYS - 6}–${PORTAL_TARGET_DAYS} days: ${d.items.filter(isSoon).length}` : '',
          d.items.length ? `• Under ${PORTAL_TARGET_DAYS - 6} days: ${d.items.filter(isOk).length}` : '',
          d.missing.length ? `Not on the portal yet: ${d.missing.length}` : '',
          showMoney ? `Received ${fmtINR(m.received)} · Balance ${fmtINR(m.balance)}` : '',
        ],
      }
    }),
  }
}
