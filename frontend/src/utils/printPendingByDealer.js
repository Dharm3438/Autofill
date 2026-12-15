// "Pending work by dealer" printout (Installations page → Pending by dealer).
//
// Every new customer (not on hold) with any step before Subsidy Received still
// pending, grouped by dealer: page 1 is a summary (one line per dealer), then
// each dealer starts on a page of their own, so the office can hand every
// dealer just their pages. A dealer's page has two sections, each customer in
// exactly one of them:
//   1. Structure pending
//   2. Structure done, other work pending
// Each row ticks the steps before the subsidy (✓ done, empty box = pending) and
// shows the money (total, received, balance) and a blank Remarks column.
//
// The rows come from GET /api/installations/overview?all=true&category=new
// (already without on-hold customers). Opened like printInstallations: the
// page opens the window inside the click (openPrintWindow) and fills it here.

// The steps a dealer's sheet ticks: everything before Subsidy Received. Only
// the "Solar Wiring" step itself stands for wiring (not earthing / ACDB / DCDB
// / generation meter).
export const PENDING_COLUMNS = [
  { key: 'structure', label: 'Structure' },
  { key: 'painting', label: 'Colour' },
  { key: 'cement_grouting', label: 'Grouting' },
  { key: 'wiring', label: 'Wiring' },
  { key: 'inverter', label: 'Inverter' },
  { key: 'panels', label: 'Panels' },
  { key: 'document_upload', label: 'Docs' },
  { key: 'dcr_ready', label: 'DCR' },
  { key: 'rts_upload', label: 'RTS' },
  { key: 'net_meter', label: 'Net meter' },
]

export const NO_DEALER = 'Dealer not set'

import { addDealerSend } from './dealerReportShare'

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

// Whole days from "YYYY-MM-DD" to today (local day), or null.
function daysSince(day, today) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ''))
  if (!m) return null
  const then = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Math.max(0, Math.round((today - then) / 86400000))
}

const isDone = (row, key) => (row.steps || []).some((s) => s.key === key && s.status === 'done')
const stepDate = (row, key) => (row.steps || []).find((s) => s.key === key)?.completed_date || null

/**
 * Group the overview rows into dealers → two sections. Pure (tested by hand
 * from the browser console if needed); `today` is a local-midnight Date.
 * Returns [{ dealer, structure: [...], other: [...], money: {...} }], dealers
 * A–Z with "Dealer not set" last. Rows with every column done are left out.
 */
export function groupPendingByDealer(rows, today) {
  const byDealer = new Map()
  for (const row of rows || []) {
    if (row.customer_category === 'old' || row.on_hold) continue
    const pending = PENDING_COLUMNS.filter((c) => !isDone(row, c.key))
    if (!pending.length) continue
    const structureDone = isDone(row, 'structure')
    const since = structureDone ? stepDate(row, 'structure') : row.REGISTERED_DATE
    const item = { row, pending: pending.length, days: daysSince(since, today) }
    const dealer = (row.DEALER_NAME || '').trim() || NO_DEALER
    if (!byDealer.has(dealer)) {
      byDealer.set(dealer, {
        dealer, structure: [], other: [],
        money: { total: 0, received: 0, balance: 0, noCost: 0 },
      })
    }
    const g = byDealer.get(dealer)
    ;(structureDone ? g.other : g.structure).push(item)
    const noCost = row.payment_status === 'no_cost'
    if (noCost) g.money.noCost += 1
    else {
      g.money.total += Number(row.total_payment || 0)
      g.money.balance += Number(row.remaining_payment || 0)
    }
    g.money.received += Number(row.received_payment || 0)
  }
  // Longest waiting first; no date last; then name.
  const order = (a, b) => (b.days ?? -1) - (a.days ?? -1)
    || String(a.row.CONSUMER_NAME || '').localeCompare(String(b.row.CONSUMER_NAME || ''))
  const groups = [...byDealer.values()]
  for (const g of groups) { g.structure.sort(order); g.other.sort(order) }
  return groups.sort((a, b) => (a.dealer === NO_DEALER) - (b.dealer === NO_DEALER)
    || a.dealer.localeCompare(b.dealer))
}

// A wait this long (days) prints in bold red.
const LATE_DAYS = 14

// Inspection done / pending beside the name (INSPECTION_DONE on the overview rows).
function inspectionTag(row) {
  if (row.INSPECTION_DONE == null) return ''
  return row.INSPECTION_DONE
    ? ' <span class="insp done">Inspection done</span>'
    : ' <span class="insp pending">Inspection pending</span>'
}

function customerRows(items, startAt, showMoney) {
  return items.map(({ row, days }, i) => {
    const noCost = row.payment_status === 'no_cost'
    const balance = Number(row.remaining_payment || 0)
    const steps = PENDING_COLUMNS.map((c) => (isDone(row, c.key)
      ? '<td class="step done">✓</td>'
      : '<td class="step"><span class="box"></span></td>')).join('')
    const sub = [row.CONSUMER_NO, row.CONSUMER_PHONE].filter(Boolean).map(esc).join(' · ')
    const kw = row.SOLAR_CAPACITY ? `${esc(row.SOLAR_CAPACITY)}` : '—'
    const money = showMoney
      ? `<td class="amt">${noCost ? '<span class="muted">Not set</span>' : esc(fmtINR(row.total_payment))}</td>
        <td class="amt got">${esc(fmtINR(row.received_payment))}</td>
        <td class="amt ${noCost ? 'muted' : balance > 0 ? 'due' : 'got'}">${
  noCost ? '—' : balance > 0 ? esc(fmtINR(balance)) : 'Paid'}</td>`
      : ''
    return `<tr>
        <td class="num">${startAt + i}</td>
        <td class="cust"><b>${esc(row.CONSUMER_NAME || 'Unnamed')}</b>${inspectionTag(row)}
          <div class="sub">${sub || '—'}</div>
          ${row.INSTALLATION_CITY ? `<div class="sub">${esc(row.INSTALLATION_CITY)}</div>` : ''}</td>
        <td class="c">${kw}</td>
        <td class="c">${esc(fmtDate(row.REGISTERED_DATE)) || '—'}</td>
        <td class="c ${days != null && days >= LATE_DAYS ? 'late' : ''}">${days ?? '—'}</td>
        ${steps}
        ${money}
        <td class="remarks"></td>
      </tr>`
  }).join('')
}

function sectionTable(title, note, items, startAt, showMoney, daysLabel) {
  const head = `<tr>
      <th class="num">#</th><th>Customer</th><th class="c">kW</th><th class="c">Registered</th>
      <th class="c">${daysLabel}</th>
      ${PENDING_COLUMNS.map((c) => `<th class="step">${esc(c.label)}</th>`).join('')}
      ${showMoney ? '<th class="amt">Total</th><th class="amt">Received</th><th class="amt">Balance</th>' : ''}
      <th>Remarks</th></tr>`
  // An empty section is one line, not a table (it would push a page over).
  if (!items.length) return `<h3>${esc(title)} <span class="count">0</span> <span class="none">— none</span></h3>`
  return `<h3>${esc(title)} <span class="count">${items.length}</span></h3>
    <p class="note">${esc(note)}</p>
    <table><thead>${head}</thead><tbody>${customerRows(items, startAt, showMoney)}</tbody></table>`
}

function dealerPage(g, { phone, showMoney, printedText }) {
  const n = g.structure.length + g.other.length
  const m = g.money
  const moneyLine = showMoney
    ? `<div class="tiles">
        <div><span>Total</span><b>${esc(fmtINR(m.total))}</b></div>
        <div><span>Received</span><b class="got">${esc(fmtINR(m.received))}</b></div>
        <div><span>Balance</span><b class="due">${esc(fmtINR(m.balance))}</b></div>
        ${m.noCost ? `<div><span>Cost not set</span><b>${m.noCost}</b></div>` : ''}
      </div>`
    : ''
  return `<section class="dealer" data-dealer="${esc(g.dealer)}">
    <div class="dhead">
      <div>
        <div class="kicker">Pending work · ${esc(printedText)}</div>
        <h2>${esc(g.dealer)}</h2>
        ${phone ? `<div class="meta">Mobile ${esc(phone)}</div>` : ''}
      </div>
      <div class="counts">
        <div><span>Customers</span><b>${n}</b></div>
        <div><span>Structure pending</span><b>${g.structure.length}</b></div>
        <div><span>Other work pending</span><b>${g.other.length}</b></div>
      </div>
    </div>
    ${moneyLine}
    <p class="legend">✓ = done &nbsp;·&nbsp; empty box = still to do &nbsp;·&nbsp; oldest first</p>
    ${sectionTable('1 · Structure pending', 'Work not started yet. Days = since registered.',
    g.structure, 1, showMoney, 'Days')}
    ${sectionTable('2 · Structure done — other work pending',
    'Structure is up; the empty boxes are still to do. Days = since the structure was done.',
    g.other, g.structure.length + 1, showMoney, 'Days')}
  </section>`
}

function summaryPage(groups, { showMoney, printedText, dealerFilter }) {
  const tot = groups.reduce((a, g) => {
    a.s += g.structure.length; a.o += g.other.length
    a.total += g.money.total; a.received += g.money.received; a.balance += g.money.balance
    return a
  }, { s: 0, o: 0, total: 0, received: 0, balance: 0 })
  const rows = groups.map((g) => `<tr data-dealer="${esc(g.dealer)}">
      <td><b>${esc(g.dealer)}</b></td>
      <td class="c">${g.structure.length}</td><td class="c">${g.other.length}</td>
      <td class="c"><b>${g.structure.length + g.other.length}</b></td>
      ${showMoney ? `<td class="amt">${esc(fmtINR(g.money.total))}</td>
        <td class="amt got">${esc(fmtINR(g.money.received))}</td>
        <td class="amt due">${esc(fmtINR(g.money.balance))}</td>` : ''}
    </tr>`).join('')
  return `<section class="summary">
    <div class="kicker">Pending work · ${esc(printedText)}</div>
    <h1>Pending work by dealer</h1>
    <p class="meta">New customers (not on hold) with any step before Subsidy Received still to do.
      ${dealerFilter ? `Dealer: <b>${esc(dealerFilter)}</b>.` : ''} Each dealer follows on a page of their own.</p>
    <table class="sum">
      <thead><tr><th>Dealer</th><th class="c">Structure pending</th><th class="c">Other work pending</th>
        <th class="c">Total</th>
        ${showMoney ? '<th class="amt">Sale value</th><th class="amt">Received</th><th class="amt">Balance</th>' : ''}
      </tr></thead>
      <tbody>${rows || `<tr><td colspan="7" class="empty">Nothing pending</td></tr>`}</tbody>
      ${groups.length ? `<tfoot><tr><td>Total (${groups.length} dealers)</td>
        <td class="c">${tot.s}</td><td class="c">${tot.o}</td><td class="c">${tot.s + tot.o}</td>
        ${showMoney ? `<td class="amt">${esc(fmtINR(tot.total))}</td>
          <td class="amt got">${esc(fmtINR(tot.received))}</td>
          <td class="amt due">${esc(fmtINR(tot.balance))}</td>` : ''}</tr></tfoot>` : ''}
    </table>
  </section>`
}

/**
 * Fill `win` with the report.
 * @param {Array} rows   overview rows (all=true, category=new)
 * @param {Object} opts  { win, dealerPhones: {name: mobile}, showMoney, dealerFilter }
 * @returns {boolean} false if the window was closed
 */
export function printPendingByDealer(rows, opts = {}) {
  const now = new Date()
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const printedText = now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  const showMoney = opts.showMoney !== false
  const phones = opts.dealerPhones || {}
  const groups = groupPendingByDealer(rows, today)

  const options = groups.map((g) => `<option value="${esc(g.dealer)}">${esc(g.dealer)} (${
    g.structure.length + g.other.length})</option>`).join('')

  const html = `<!doctype html>
<html><head><meta charset="utf-8" />
<title>Pending work by dealer</title>
<style>
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: A4 landscape; margin: 10mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
    color: #1a2520; margin: 24px; font-size: 11px; }
  h1 { font-size: 20px; margin: 2px 0 6px; color: #1a3a2a; }
  h2 { font-size: 20px; margin: 2px 0; color: #1a3a2a; }
  h3 { font-size: 13px; margin: 14px 0 2px; color: #1a3a2a; }
  h3 .count { display: inline-block; min-width: 22px; padding: 0 6px; border-radius: 10px;
    background: #1a3a2a; color: #fff; font-size: 11px; text-align: center; }
  .kicker { font-size: 10px; letter-spacing: .06em; text-transform: uppercase; color: #5a6b62; }
  .meta, .note, .legend { color: #5a6b62; font-size: 10.5px; margin: 2px 0; }
  .legend { margin-top: 8px; }
  .muted { color: #8a988f; }
  section.dealer { break-before: page; page-break-before: always; }
  .dhead { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px;
    border-bottom: 2px solid #1a3a2a; padding-bottom: 6px; }
  .counts, .tiles { display: flex; gap: 8px; }
  .counts div, .tiles div { border: 1px solid #cfdcd4; border-radius: 6px; padding: 4px 10px; text-align: center; }
  .counts span, .tiles span { display: block; font-size: 9px; text-transform: uppercase; color: #5a6b62; }
  .counts b, .tiles b { font-size: 15px; }
  .tiles { margin-top: 8px; }
  table { width: 100%; border-collapse: collapse; }
  th { background: #1a3a2a; color: #fff; text-align: left; padding: 5px 4px; font-size: 9.5px;
    font-weight: 600; }
  td { padding: 4px; border: 1px solid #d5e0d9; vertical-align: top; }
  td.num, th.num { width: 22px; text-align: right; color: #8a988f; }
  td.cust { min-width: 150px; }
  .sub { color: #5a6b62; font-size: 9.5px; }
  .insp { display: inline-block; font-size: 8.5px; font-weight: 700; padding: 0 4px; border: 1px solid;
    border-radius: 3px; white-space: nowrap; margin-left: 3px; }
  .insp.done { color: #1f7a4d; border-color: #86efac; }
  .insp.pending { color: #c2410c; border-color: #fdba74; background: #fff7ed; }
  .c { text-align: center; white-space: nowrap; }
  td.late { color: #b91c1c; font-weight: 700; }
  th.step { text-align: center; font-size: 8.5px; padding: 5px 1px; width: 40px; }
  td.step { text-align: center; vertical-align: middle; width: 40px; }
  td.step.done { color: #1f7a4d; font-weight: 700; font-size: 13px; }
  .box { display: inline-block; width: 12px; height: 12px; border: 1.5px solid #9aa8a0; border-radius: 2px; }
  .amt { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .got { color: #1f7a4d; }
  .due { color: #b45309; font-weight: 600; }
  td.remarks { width: 120px; }
  h3 .none { font-weight: 400; color: #8a988f; font-size: 11px; }
  td.empty { text-align: center; color: #8a988f; padding: 12px; }
  table.sum { margin-top: 12px; font-size: 12px; }
  table.sum td, table.sum th { padding: 6px 8px; }
  table.sum th { font-size: 10.5px; }
  tfoot td { font-weight: 700; border-top: 2px solid #1a3a2a; }
  .toolbar { position: sticky; top: 0; z-index: 1; display: flex; justify-content: flex-end; align-items: center;
    gap: 12px; margin: -24px -24px 16px; padding: 10px 24px; background: #fff; border-bottom: 1px solid #e4ebe7; }
  .toolbar span { font-size: 11px; color: #5a6b62; }
  .toolbar select { font: inherit; font-size: 13px; padding: 6px 8px; border-radius: 8px; border: 1px solid #cfdcd4; }
  .toolbar button { font: inherit; font-size: 13px; font-weight: 600; color: #fff; background: #1a3a2a;
    border: 0; border-radius: 8px; padding: 8px 18px; cursor: pointer; }
  .hidden { display: none !important; }
  @media print {
    .toolbar { display: none; }
    body { margin: 0; }
    thead { display: table-header-group; }
    tr { page-break-inside: avoid; break-inside: avoid; }
    h3, .note { break-after: avoid; page-break-after: avoid; }
  }
</style></head>
<body>
  <div class="toolbar">
    <span>Landscape A4 · each dealer on their own pages</span>
    <label><span>Show</span>
      <select id="pick" onchange="(function(v){
        document.querySelectorAll('section.dealer').forEach(function(s){
          s.classList.toggle('hidden', v !== '' && s.getAttribute('data-dealer') !== v) });
        document.querySelector('section.summary').classList.toggle('hidden', v !== '');
      })(this.value)">
        <option value="">All dealers + summary</option>${options}
      </select></label>
    <button type="button" onclick="window.print()">Print</button>
  </div>
  ${summaryPage(groups, { showMoney, printedText, dealerFilter: opts.dealerFilter })}
  ${groups.map((g) => dealerPage(g, { phone: phones[g.dealer], showMoney, printedText })).join('')}
</body></html>`

  const win = opts.win || window.open('', '_blank')
  if (!win || win.closed) return false
  win.document.open()
  win.document.write(html)
  win.document.close()
  addDealerSend(win, {
    title: 'Pending work',
    dateText: printedText,
    dealers: groups.map((g) => {
      const n = g.structure.length + g.other.length
      return {
        dealer: g.dealer,
        phone: phones[g.dealer],
        count: `${n} customer${n === 1 ? '' : 's'}`,
        lines: [
          `Customers with work pending: *${n}*`,
          `• Structure pending: ${g.structure.length}`,
          `• Structure done, other work pending: ${g.other.length}`,
          showMoney ? `Received ${fmtINR(g.money.received)} · Balance ${fmtINR(g.money.balance)}` : '',
        ],
      }
    }),
  })
  return true
}
