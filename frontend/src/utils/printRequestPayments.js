// "Request payments" printout (Request payments page → Print).
//
// Page 1 is a summary (tiles, one line per card, one line per dealer); then
// each dealer starts on a page of their own, so the office can hand every
// dealer just their pages. A dealer's page lists every customer (most due
// first) with their system, stage, subsidy (and where that figure comes from),
// every payment by date, Total / Received / Balance / Due now, a blank
// "Collected / remarks" box and signature lines.
//
// The rows are GET /api/payments/due?details=true, already cut down by the
// page to what it shows (period or search, card, dealer). Opened like the
// other printouts: the page opens the window inside the click
// (openPrintWindow) and fills it here.

export const NO_DEALER = 'Dealer not set'

import { addDealerSend } from './dealerReportShare'

const fmtINR = (n) => `${n < 0 ? '−' : ''}₹${Math.abs(Number(n || 0)).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`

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

// The page's five cards, in order (every customer is in one).
export const STAGE_LABELS = {
  not_started: 'Not started',
  before_panels: 'Before panels',
  installed: 'Panels installed',
  balance: 'Subsidy / balance',
  paid_up: 'Paid up',
}
const CARDS = Object.keys(STAGE_LABELS)
const MONEY_STAGES = ['before_panels', 'installed', 'balance']

const sum = (rows, k) => rows.reduce((a, r) => a + (r[k] || 0), 0)
const MODE = { cash: 'Cash', online: 'Online', cheque: 'Cheque' }
// Where the subsidy figure comes from (server's subsidy_source).
const SUBSIDY_FROM = { portal: 'portal', kw: 'by kW', commercial: 'commercial' }

/** Customers → dealers, in the order given (`dealerOrder`), each most due first. */
export function groupByDealer(rows, dealerOrder = []) {
  const m = new Map()
  for (const r of rows || []) {
    const d = (r.dealer || '').trim() || NO_DEALER
    if (!m.has(d)) m.set(d, [])
    m.get(d).push(r)
  }
  const rank = new Map(dealerOrder.map((d, i) => [(d || '').trim() || NO_DEALER, i]))
  return [...m.entries()]
    .sort(([a], [b]) => (rank.get(a) ?? 1e9) - (rank.get(b) ?? 1e9)
      || (a === NO_DEALER) - (b === NO_DEALER) || a.localeCompare(b))
    .map(([dealer, list]) => ({
      dealer,
      rows: [...list].sort((a, b) => b.due - a.due || a.name.localeCompare(b.name)),
    }))
}

function paymentLine(p) {
  const how = p.tally ? `Tally ${p.tally}`
    : p.mode === 'cheque' ? ['Cheque', p.cheque_bank, p.cheque_no].filter(Boolean).join(' ')
      : MODE[p.mode] || ''
  return `<tr><td>${p.date ? fmtDate(p.date) : '<span class="muted">No date</span>'}</td>
    <td>${esc(how)}</td><td class="amt${p.amount < 0 ? ' neg' : ''}">${esc(fmtINR(p.amount))}</td>
    <td class="muted">${esc(p.receipt_no || '')}</td></tr>`
}

function systemCell(r) {
  const inv = [r.inverter_make, r.inverter_kw ? `${r.inverter_kw} kW` : ''].filter(Boolean).join(' ')
  const pan = [r.panel_company, r.panel_watt ? `${r.panel_watt} W` : ''].filter(Boolean).join(' ')
  return `${r.kw ? `<b>${esc(r.kw)} kW</b>` : '<span class="muted">kW not set</span>'}
    <div class="sub">Inverter ${inv ? esc(inv) : '<span class="muted">not set</span>'}</div>
    <div class="sub">Panels ${pan ? esc(pan) : '<span class="muted">not set</span>'}${r.panels ? ` × ${esc(r.panels)}` : ''}</div>`
}

function stageCell(r, labels) {
  const subsidy = r.subsidy_source === 'commercial'
    ? 'No subsidy (commercial)'
    : `Subsidy ${fmtINR(r.subsidy)} <span class="muted">(${SUBSIDY_FROM[r.subsidy_source] || 'by kW'})</span>`
  return `<span class="badge s-${esc(r.stage)}">${esc(labels[r.stage] || r.stage)}</span>
    ${r.subsidy_pending ? '<div class="sub">subsidy pending</div>' : ''}
    ${r.since ? `<div class="sub">since ${esc(fmtDate(r.since))}</div>` : ''}
    <div class="sub">${subsidy}</div>`
}

function moneyCells(r) {
  if (!r.cost_set) {
    return `<td class="amt nocost">Cost not set</td><td class="amt">${esc(fmtINR(r.received))}</td>
      <td class="amt muted">—</td><td class="amt muted">—</td>`
  }
  return `<td class="amt">${esc(fmtINR(r.total))}</td><td class="amt got">${esc(fmtINR(r.received))}</td>
    <td class="amt">${esc(fmtINR(r.balance))}</td>
    <td class="amt">${r.due > 0 ? `<span class="due">${esc(fmtINR(r.due))}</span>` : '<span class="muted">—</span>'}</td>`
}

function totals(rows) {
  return {
    count: rows.length,
    total: sum(rows, 'total'), received: sum(rows, 'received'),
    balance: sum(rows, 'balance'), due: sum(rows, 'due'),
    owing: rows.filter((r) => r.due > 0).length,
  }
}

function dealerPage(g, { phone, labels, filterText, printedText }) {
  const t = totals(g.rows)
  const body = g.rows.map((r, i) => `<tr>
    <td class="num">${i + 1}</td>
    <td><b>${esc(r.name)}</b>
      <div class="sub">${esc([r.phone, r.consumer_no].filter(Boolean).join(' · '))}</div>
      <div class="sub">${esc([r.city, r.registered ? `Reg. ${fmtDate(r.registered)}` : ''].filter(Boolean).join(' · '))}</div></td>
    <td>${systemCell(r)}</td>
    <td>${stageCell(r, labels)}</td>
    <td>${(r.payments || []).length
      ? `<table class="pays"><colgroup><col style="width:19%"><col style="width:37%"><col style="width:18%"><col style="width:26%"></colgroup>${r.payments.map(paymentLine).join('')}</table>`
      : '<span class="muted">No payment yet</span>'}</td>
    ${moneyCells(r)}
    <td><div class="blank"></div></td>
  </tr>`).join('')
  return `<section class="dealer" data-dealer="${esc(g.dealer)}">
    ${head(`Request payments — ${g.dealer}`, filterText, printedText)}
    <div class="strip"><b>${esc(g.dealer)}</b>
      ${phone ? `<span>Mobile ${esc(phone)}</span>` : ''}
      <span>${t.count} customer${t.count === 1 ? '' : 's'}</span>
      <span>Received ${esc(fmtINR(t.received))}</span>
      <span>Balance ${esc(fmtINR(t.balance))}</span>
      <span class="due">Due now ${esc(fmtINR(t.due))}</span></div>
    <table>
      <thead><tr><th class="num">#</th><th style="width:14%">Customer</th><th style="width:12%">System</th>
        <th style="width:12%">Stage</th><th style="width:30%">Payments (date · mode · amount · receipt)</th>
        <th class="amt">Total</th><th class="amt">Received</th><th class="amt">Balance</th><th class="amt">Due now</th>
        <th style="width:10%">Collected / remarks</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><td colspan="5">Total — ${esc(g.dealer)}</td>
        <td class="amt">${esc(fmtINR(t.total))}</td><td class="amt">${esc(fmtINR(t.received))}</td>
        <td class="amt">${esc(fmtINR(t.balance))}</td><td class="amt">${esc(fmtINR(t.due))}</td><td></td></tr></tfoot>
    </table>
    <div class="sign"><div>Dealer's signature</div><div>Checked by (office)</div><div>Authorised signatory</div></div>
  </section>`
}

function head(title, filterText, printedText) {
  return `<div class="head"><div><h1>${esc(title)}</h1><div class="meta">${esc(filterText)}</div></div>
    <div class="right"><b>Rajlaxmi Agency</b><br>Printed ${esc(printedText)}</div></div>`
}

function summaryPage(rows, groups, { labels, phones, filterText, printedText }) {
  const t = totals(rows)
  const tile = (k, v, cls = '') => `<div class="tile ${cls}"><span>${k}</span><b>${v}</b></div>`
  const stageRows = CARDS.map((key) => {
    const r = rows.filter((x) => x.stage === key)
    if (!r.length) return ''
    const s = totals(r)
    return `<tr><td><span class="badge s-${esc(key)}">${esc(labels[key] || key)}</span></td>
      <td class="c">${s.count}</td><td class="amt">${esc(fmtINR(s.total))}</td>
      <td class="amt got">${esc(fmtINR(s.received))}</td><td class="amt">${esc(fmtINR(s.balance))}</td>
      <td class="amt due">${esc(fmtINR(s.due))}</td></tr>`
  }).join('')
  const noCost = rows.filter((r) => !r.cost_set).length
  const moneyStages = MONEY_STAGES
  const dealerRows = groups.map((g) => {
    const s = totals(g.rows)
    const st = (k) => esc(fmtINR(sum(g.rows.filter((r) => r.stage === k), 'due')))
    return `<tr data-dealer="${esc(g.dealer)}"><td><b>${esc(g.dealer)}</b></td><td>${esc(phones[g.dealer] || '')}</td>
      <td class="c">${s.count}</td><td class="amt">${esc(fmtINR(s.total))}</td>
      <td class="amt got">${esc(fmtINR(s.received))}</td><td class="amt">${esc(fmtINR(s.balance))}</td>
      ${moneyStages.map((k) => `<td class="amt">${st(k)}</td>`).join('')}
      <td class="amt due">${esc(fmtINR(s.due))}</td></tr>`
  }).join('')
  return `<section class="summary">
    ${head('Request payments — Summary', filterText, printedText)}
    <div class="tiles">
      ${tile('Customers', t.count)}${tile('Sale value', esc(fmtINR(t.total)))}
      ${tile('Received', esc(fmtINR(t.received)))}${tile('Balance (incl. subsidy)', esc(fmtINR(t.balance)))}
      ${tile('Due now', esc(fmtINR(t.due)), 'duet')}${tile('Owing now', t.owing)}
    </div>
    ${noCost ? `<p class="meta warn">${noCost} customer${noCost === 1 ? ' has' : 's have'} no system cost saved: nothing is due for them until it is set.</p>` : ''}
    <h3>By stage</h3>
    <table class="sum"><thead><tr><th>Stage</th><th class="c">Customers</th><th class="amt">Sale value</th>
      <th class="amt">Received</th><th class="amt">Balance</th><th class="amt">Due now</th></tr></thead>
      <tbody>${stageRows}</tbody>
      <tfoot><tr><td>Total</td><td class="c">${t.count}</td><td class="amt">${esc(fmtINR(t.total))}</td>
        <td class="amt">${esc(fmtINR(t.received))}</td><td class="amt">${esc(fmtINR(t.balance))}</td>
        <td class="amt">${esc(fmtINR(t.due))}</td></tr></tfoot></table>
    <h3>By dealer</h3>
    <table class="sum"><thead><tr><th>Dealer</th><th>Mobile</th><th class="c">Customers</th><th class="amt">Sale value</th>
      <th class="amt">Received</th><th class="amt">Balance</th>
      ${moneyStages.map((k) => `<th class="amt">${esc(labels[k] || k)}</th>`).join('')}
      <th class="amt">Due now</th></tr></thead>
      <tbody>${dealerRows}</tbody>
      <tfoot><tr><td>Total (${groups.length} dealer${groups.length === 1 ? '' : 's'})</td><td></td><td class="c">${t.count}</td>
        <td class="amt">${esc(fmtINR(t.total))}</td><td class="amt">${esc(fmtINR(t.received))}</td>
        <td class="amt">${esc(fmtINR(t.balance))}</td>${moneyStages.map(() => '<td></td>').join('')}
        <td class="amt">${esc(fmtINR(t.due))}</td></tr></tfoot></table>
    <p class="meta legend">Due now: before panels / panels installed = own share (cost − subsidy) not yet paid;
      subsidy / balance = everything still unpaid. Subsidy: <b>portal</b> = the amount on the subsidy portal,
      <b>by kW</b> = worked out from the system size (₹30,000/kW up to 2 kW + ₹18,000/kW to 3 kW, max ₹78,000),
      <b>commercial</b> = no subsidy.</p>
  </section>`
}

/**
 * Fill `win` with the report.
 * @param {Array} rows  /payments/due?details=true rows, already filtered like the page
 * @param {Object} opts { win, dealerOrder: [names], dealerPhones: {name: mobile}, filterText }
 * @returns {boolean} false if the window was closed
 */
export function printRequestPayments(rows, opts = {}) {
  const now = new Date()
  const printedText = now.toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
  const labels = STAGE_LABELS
  const phones = opts.dealerPhones || {}
  const groups = groupByDealer(rows, opts.dealerOrder)
  const filterText = opts.filterText || 'New customers, not on hold'
  const options = groups.map((g) => `<option value="${esc(g.dealer)}">${esc(g.dealer)} (${g.rows.length})</option>`).join('')

  const html = `<!doctype html>
<html><head><meta charset="utf-8" />
<title>Request payments</title>
<style>
  * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @page { size: A4 landscape; margin: 8mm; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
    color: #1a2520; margin: 24px; font-size: 10.5px; }
  h1 { font-size: 18px; margin: 0; color: #1a3a2a; }
  h3 { font-size: 13px; margin: 12px 0 4px; color: #1a3a2a; }
  .head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px;
    border-bottom: 3px solid #1a3a2a; padding-bottom: 6px; margin-bottom: 8px; }
  .head .right { text-align: right; color: #5a6b62; font-size: 10px; }
  .meta { color: #5a6b62; font-size: 10.5px; margin: 2px 0; }
  .warn { color: #b45309; }
  .legend { margin-top: 10px; }
  .muted { color: #8a988f; }
  .sub { color: #5a6b62; font-size: 9.5px; }
  section.dealer { break-before: page; page-break-before: always; }
  .tiles { display: grid; grid-template-columns: repeat(6, 1fr); gap: 6px; margin-bottom: 6px; }
  .tile { border: 1px solid #cfdcd4; border-radius: 5px; padding: 5px 8px; }
  .tile span { display: block; font-size: 9.5px; color: #5a6b62; }
  .tile b { font-size: 15px; }
  .tile.duet b { color: #b91c1c; }
  .strip { display: flex; flex-wrap: wrap; gap: 18px; align-items: baseline; background: #f1f5f3;
    border: 1px solid #cfdcd4; border-radius: 5px; padding: 5px 8px; margin-bottom: 6px; }
  .strip b { font-size: 13px; }
  table { width: 100%; border-collapse: collapse; }
  th { background: #1a3a2a; color: #fff; text-align: left; padding: 4px 5px; font-size: 9.5px; font-weight: 600; }
  td { padding: 4px 5px; border-bottom: 1px solid #d5e0d9; vertical-align: top; }
  td.num, th.num { width: 22px; text-align: right; color: #8a988f; }
  th.num { color: #fff; }
  .c { text-align: center; }
  .amt { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  .got { color: #1f7a4d; }
  .due { color: #b91c1c; font-weight: 700; }
  .neg { color: #b91c1c; }
  .nocost { color: #be123c; font-weight: 600; }
  table.pays { table-layout: fixed; }
  table.pays td { border: 0; padding: 0 5px 1px 0; font-size: 9.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  table.sum td, table.sum th { padding: 5px 7px; }
  tfoot td { font-weight: 700; border-top: 2px solid #1a3a2a; background: #f1f5f3; }
  .badge { display: inline-block; border: 1px solid #9aa8a0; border-radius: 3px; padding: 0 4px; font-size: 9px; white-space: nowrap; }
  .s-not_started { color: #4b5563; }
  .s-before_panels { color: #0369a1; border-color: #7dd3fc; }
  .s-installed { color: #b45309; border-color: #fcd34d; }
  .s-balance { color: #047857; border-color: #6ee7b7; }
  .s-paid_up { color: #0f766e; border-color: #5eead4; }
  .blank { border: 1px solid #9aa8a0; height: 20px; }
  .sign { display: flex; justify-content: space-between; margin-top: 28px; color: #5a6b62; }
  .sign div { border-top: 1px solid #5a6b62; width: 55mm; padding-top: 3px; text-align: center; }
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
  ${summaryPage(rows, groups, { labels, phones, filterText, printedText })}
  ${groups.map((g) => dealerPage(g, { phone: phones[g.dealer], labels, filterText, printedText })).join('')}
</body></html>`

  const win = opts.win || window.open('', '_blank')
  if (!win || win.closed) return false
  win.document.open()
  win.document.write(html)
  win.document.close()
  const dateText = now.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
  addDealerSend(win, {
    title: 'Payment status',
    dateText,
    width: 1240, // wider than the paper so payment dates and receipt numbers aren't cut off
    dealers: groups.map((g) => {
      const t = totals(g.rows)
      return {
        dealer: g.dealer,
        phone: phones[g.dealer],
        count: `${t.count} customer${t.count === 1 ? '' : 's'}${t.due > 0 ? ` · due now ${fmtINR(t.due)}` : ''}`,
        lines: [
          filterText,
          `Customers: *${t.count}*`,
          `Total ${fmtINR(t.total)} · Received ${fmtINR(t.received)} · Balance ${fmtINR(t.balance)}`,
          t.due > 0 ? `*Due now: ${fmtINR(t.due)}* (${t.owing} customer${t.owing === 1 ? '' : 's'})` : 'Nothing due right now.',
        ],
      }
    }),
  })
  return true
}
