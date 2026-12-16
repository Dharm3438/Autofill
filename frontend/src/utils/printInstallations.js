// Builds a printable HTML sheet of the installation list currently shown on the
// Installations page and opens it in a new window for printing / save-as-PDF.
//
// The caller passes the already-filtered & sorted rows (exactly what the user
// sees in the UI) plus a description of the active filters, so the printout
// matches the on-screen list one-to-one.
//
// The report does not open the print dialog by itself: the window is opened and
// written by the Installations page, so the browser runs both in one process,
// and an open print dialog froze that page too (Print stuck on its spinner).
// The report has its own Print button instead, and a Download Excel button
// with the same rows (a real .xlsx built in the browser, utils/xlsx.js).
import { stageOf } from './portalStage'

// ₹ with Indian thousands grouping, no decimals (e.g. ₹50,000).
const fmtINR = (n) =>
  `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`

// "YYYY-MM-DD" -> "DD-MM-YYYY" (project convention). Falls back to the raw
// value if it isn't in the expected shape.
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

// Whether a customer has the "Subsidy Received" step marked done, and when.
function subsidyCell(row) {
  const step = (row.steps || []).find((s) => s.key === 'subsidy_received')
  if (!step || step.status !== 'done') return '—'
  const date = fmtDate(step.completed_date)
  return date ? `Yes (${esc(date)})` : 'Yes'
}

// Render the dated received-payment entries as a small stacked list.
function paymentsCell(row) {
  const entries = (row.received_payments || []).filter(
    (e) => e && Number(e.amount) > 0,
  )
  if (entries.length === 0) return '<span class="muted">—</span>'
  return entries
    .map((e) => {
      const date = fmtDate(e.date)
      return `<div class="pay">${esc(fmtINR(e.amount))}${
        date ? ` <span class="muted">${esc(date)}</span>` : ''
      }</div>`
    })
    .join('')
}

// Remaining balance, or "Fully paid" / "Cost not set" from the payment status.
function remainingCell(row, remaining) {
  if (row.payment_status === 'no_cost') return '<td class="amt muted">Cost not set</td>'
  if (remaining > 0) return `<td class="amt due">${esc(fmtINR(remaining))}</td>`
  return '<td class="amt paid">Fully paid</td>'
}

// Where the application stands on the portal (portal_stage on the overview rows).
export function portalStageText(c) {
  return c.portal_stage ? stageOf(c).label : ''
}
function portalStageTag(c) {
  if (!c.portal_stage) return ''
  return `<br><span class="insp ${stageOf(c).owner}">${esc(portalStageText(c))}</span>`
}

// Local "YYYY-MM-DD" (India's day in the browser, not toISOString's UTC day).
function localDay(d) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

// The same report as an .xlsx: title + filters on top, one row per customer,
// money as real numbers (Indian grouping) so it can be summed / sorted, a
// totals row, the header frozen and filter arrows on it.
async function buildReportXlsx(rows, { filterText, generatedText }) {
  const { buildXlsx, colName, STYLE: S } = await import('./xlsx')
  const money = (n) => ({ v: Number(n || 0), s: S.money })
  const text = (v) => ({ v: v || '', s: S.cell })

  const header = [
    '#', 'Consumer No', 'Customer Name', 'Portal stage', 'Mobile', 'City', 'Dealer', 'System Cost',
    'Payments Received', 'Total Received', 'Remaining', 'Payment Status', 'Subsidy Received', 'Subsidy Date',
  ]
  const last = colName(header.length - 1)
  const HEADER_ROW = 5

  const data = rows.map((c, i) => {
    const noCost = c.payment_status === 'no_cost'
    const remaining = Number(c.remaining_payment || 0)
    const payments = (c.received_payments || [])
      .filter((e) => e && Number(e.amount) > 0)
      .map((e) => `${fmtINR(e.amount)}${e.date ? ` (${fmtDate(e.date)})` : ''}`)
      .join('\n')
    const subsidy = (c.steps || []).find((s) => s.key === 'subsidy_received')
    const subsidyDone = subsidy?.status === 'done'
    return [
      { v: i + 1, s: S.cell },
      text(c.CONSUMER_NO),
      text(c.CONSUMER_NAME || 'Unnamed'),
      text(portalStageText(c)),
      text(c.CONSUMER_PHONE),
      text(c.INSTALLATION_CITY),
      text(c.DEALER_NAME),
      noCost ? text('') : money(c.total_payment),
      { v: payments, s: S.wrap },
      money(c.received_payment),
      noCost ? text('') : money(remaining),
      text(noCost ? 'Cost not set' : remaining > 0 ? 'Balance due' : 'Fully paid'),
      text(subsidyDone ? 'Yes' : 'No'),
      text(subsidyDone ? fmtDate(subsidy.completed_date) : ''),
    ]
  })

  const totals = rows.reduce(
    (acc, c) => {
      acc.total += Number(c.total_payment || 0)
      acc.received += Number(c.received_payment || 0)
      acc.remaining += Number(c.remaining_payment || 0)
      return acc
    },
    { total: 0, received: 0, remaining: 0 },
  )

  const sheetRows = [
    [{ v: 'Installation Payment Report', s: S.title }],
    [{ v: `${rows.length} customer${rows.length === 1 ? '' : 's'} · Generated ${generatedText}`, s: S.muted }],
    [{ v: filterText, s: S.muted }],
    [],
    header.map((h) => ({ v: h, s: S.header })),
    ...data,
  ]
  if (rows.length) {
    sheetRows.push([
      { v: `Total (${rows.length})`, s: S.bold }, '', '', '', '', '', '',
      { v: totals.total, s: S.moneyBold }, '',
      { v: totals.received, s: S.moneyBold },
      { v: totals.remaining, s: S.moneyBold },
    ])
  }

  return buildXlsx({
    name: 'Installations',
    rows: sheetRows,
    widths: [5, 15, 28, 18, 12, 16, 18, 13, 24, 14, 13, 14, 10, 12],
    merges: [`A1:${last}1`, `A2:${last}2`, `A3:${last}3`],
    freezeRows: HEADER_ROW,
    autoFilter: `A${HEADER_ROW}:${last}${HEADER_ROW + Math.max(data.length, 1)}`,
  })
}

/**
 * Open a print window for the given installation rows.
 * @param {Array} rows   filtered + sorted customer rows (as shown in the UI)
 * @param {Object} opts  { filters: [{label, value}], generatedAt: Date, win: Window }
 *   `win` — a window already opened by the caller. Pass one when the rows are
 *   fetched after the click: browsers block window.open() once an await has
 *   passed, so the caller opens it first (see openPrintWindow) and fills it here.
 */
export async function printInstallations(rows, opts = {}) {
  const filters = (opts.filters || []).filter((f) => f.value)
  const generatedAt = opts.generatedAt || new Date()

  const generatedText = generatedAt.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
  const filterText = filters.length
    ? filters.map((f) => `${f.label}: ${f.value}`).join('  ·  ')
    : 'No filters applied — showing all customers'

  // Built before the window is written; if it fails the report still prints,
  // just without the Excel button.
  let xlsx = null
  try {
    xlsx = await buildReportXlsx(rows, { filterText, generatedText })
  } catch (err) {
    console.error('Excel export failed', err)
  }

  const filterLine = filters.length
    ? filters.map((f) => `${esc(f.label)}: <b>${esc(f.value)}</b>`).join(' &nbsp;·&nbsp; ')
    : 'No filters applied — showing all customers'

  const bodyRows = rows
    .map((c, i) => {
      const remaining = Number(c.remaining_payment || 0)
      return `
      <tr>
        <td class="num">${i + 1}</td>
        <td>${esc(c.CONSUMER_NO || '—')}</td>
        <td>${esc(c.CONSUMER_NAME || 'Unnamed')}${portalStageTag(c)}</td>
        <td>${esc(c.CONSUMER_PHONE || '—')}</td>
        <td>${esc(c.INSTALLATION_CITY || '—')}</td>
        <td>${esc(c.DEALER_NAME || '—')}</td>
        <td class="amt">${esc(fmtINR(c.total_payment))}</td>
        <td class="payments">${paymentsCell(c)}</td>
        <td class="amt received">${esc(fmtINR(c.received_payment))}</td>
        ${remainingCell(c, remaining)}
        <td class="subsidy">${subsidyCell(c)}</td>
      </tr>`
    })
    .join('')

  // Totals across the printed list.
  const totals = rows.reduce(
    (acc, c) => {
      acc.total += Number(c.total_payment || 0)
      acc.received += Number(c.received_payment || 0)
      acc.remaining += Number(c.remaining_payment || 0)
      return acc
    },
    { total: 0, received: 0, remaining: 0 },
  )

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Installation Payment Report</title>
<style>
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif;
    color: #1a2520; margin: 24px; font-size: 12px;
  }
  .head { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 14px; }
  h1 { font-size: 18px; margin: 0 0 4px; color: #1a3a2a; }
  .meta { font-size: 11px; color: #5a6b62; }
  .filters { margin: 10px 0 14px; padding: 8px 12px; background: #f1f5f2;
    border: 1px solid #dde7e1; border-radius: 8px; font-size: 11px; color: #33473d; }
  table { width: 100%; border-collapse: collapse; }
  thead th {
    background: #1a3a2a; color: #fff; text-align: left; padding: 7px 8px;
    font-size: 10.5px; font-weight: 600; text-transform: uppercase; letter-spacing: .03em;
  }
  tbody td { padding: 6px 8px; border-bottom: 1px solid #e4ebe7; vertical-align: top; }
  tbody tr:nth-child(even) { background: #f7faf8; }
  td.num { color: #8a988f; text-align: right; width: 28px; }
  td.amt { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
  td.received { color: #1f7a4d; }
  td.due { color: #b45309; font-weight: 600; }
  td.paid { color: #1f7a4d; font-weight: 600; }
  td.payments .pay { white-space: nowrap; }
  .insp { display: inline-block; margin-top: 2px; font-size: 9px; font-weight: 700; padding: 0 4px;
    border: 1px solid; border-radius: 3px; white-space: nowrap; }
  .insp.done { color: #1f7a4d; border-color: #86efac; }
  .insp.ours { color: #c2410c; border-color: #fdba74; background: #fff7ed; }
  .insp.discom { color: #0369a1; border-color: #7dd3fc; }
  .insp.portal { color: #6d28d9; border-color: #c4b5fd; }
  .insp.none { color: #6b7280; border-color: #d1d5db; }
  .muted { color: #8a988f; }
  tfoot td { padding: 8px; font-weight: 700; border-top: 2px solid #1a3a2a; }
  tfoot td.amt.received { color: #1f7a4d; }
  tfoot td.amt.due { color: #b45309; }
  .toolbar {
    position: sticky; top: 0; z-index: 1; display: flex; justify-content: flex-end; align-items: center;
    gap: 12px; margin: -24px -24px 16px; padding: 10px 24px; background: #fff; border-bottom: 1px solid #e4ebe7;
  }
  .toolbar span { font-size: 11px; color: #5a6b62; }
  .toolbar button, .toolbar a {
    font: inherit; text-decoration: none; font-size: 13px; font-weight: 600; color: #fff; background: #1a3a2a;
    border: 0; border-radius: 8px; padding: 8px 18px; cursor: pointer;
  }
  .toolbar button:hover, .toolbar a:hover { background: #2d5a3d; }
  .toolbar a.secondary { color: #1a3a2a; background: #fff; border: 1px solid #1a3a2a; padding: 7px 17px; }
  .toolbar a.secondary:hover { background: #f1f5f2; }
  .toolbar a[hidden] { display: none; }
  @media print {
    .toolbar { display: none; }
    body { margin: 0; }
    thead { display: table-header-group; }
    tr { page-break-inside: avoid; }
  }
</style>
</head>
<body>
  <div class="toolbar">
    <span>Print, or choose “Save as PDF” in the print dialog</span>
    <a id="xlsx" class="secondary" hidden title="Download this list as an Excel file">Download Excel</a>
    <button type="button" onclick="window.print()">Print</button>
  </div>

  <div class="head">
    <div>
      <h1>Installation Payment Report</h1>
      <div class="meta">${rows.length} customer${rows.length === 1 ? '' : 's'}</div>
    </div>
    <div class="meta">Generated ${esc(generatedText)}</div>
  </div>

  <div class="filters">${filterLine}</div>

  <table>
    <thead>
      <tr>
        <th>#</th>
        <th>Consumer No</th>
        <th>Customer Name</th>
        <th>Mobile</th>
        <th>City</th>
        <th>Dealer</th>
        <th>System Cost</th>
        <th>Payments Received</th>
        <th>Total Received</th>
        <th>Remaining</th>
        <th>Subsidy</th>
      </tr>
    </thead>
    <tbody>
      ${bodyRows || '<tr><td colspan="11" style="text-align:center;color:#8a988f;padding:24px">No customers to display</td></tr>'}
    </tbody>
    ${
      rows.length
        ? `<tfoot>
      <tr>
        <td colspan="6">Total (${rows.length})</td>
        <td class="amt">${esc(fmtINR(totals.total))}</td>
        <td></td>
        <td class="amt received">${esc(fmtINR(totals.received))}</td>
        <td class="amt due">${esc(fmtINR(totals.remaining))}</td>
        <td></td>
      </tr>
    </tfoot>`
        : ''
    }
  </table>
</body>
</html>`

  const win = opts.win || window.open('', '_blank')
  if (!win || win.closed) return false // popup blocked, or closed while loading
  win.document.open()
  win.document.write(html)
  win.document.close()

  // The file's link is made in the report window itself (its Blob / URL), so
  // it lives as long as that window, whatever the Installations page does.
  const link = win.document.getElementById('xlsx')
  if (xlsx && link) {
    link.href = win.URL.createObjectURL(new win.Blob([xlsx], { type: XLSX_MIME_TYPE }))
    link.download = `installations_${localDay(generatedAt)}.xlsx`
    link.hidden = false
  }
  return true
}

const XLSX_MIME_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'

// Open a blank print window synchronously (inside the click handler) with a
// "Preparing…" note, so it isn't treated as an unrequested popup. Returns null
// if the browser blocked it.
export function openPrintWindow() {
  const win = window.open('', '_blank')
  if (!win) return null
  win.document.write('<p style="font-family:sans-serif;padding:24px;color:#555">Preparing report…</p>')
  return win
}
