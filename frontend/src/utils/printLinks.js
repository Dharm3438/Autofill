// Addresses of the Installations page's two printouts. Each opens in its own
// tab as a page of the app (pages/InstallationPrintPage.jsx) that loads its own
// data, so it keeps working whatever happens to the tab it was opened from.
//
// The choices go after the "#": that part of an address never leaves the
// browser, and a search can be a customer's name or phone.

// params: the overview's filter params; shown: [{label, value}] printed on top.
export function listPrintUrl(params, shown) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v))
  for (const f of shown) if (f.value) q.append('shown', JSON.stringify([f.label, f.value]))
  return `/print/installations#${q}`
}

export function readListPrint(hash) {
  const q = new URLSearchParams(hash.replace(/^#/, ''))
  const filters = []
  for (const s of q.getAll('shown')) {
    try {
      const [label, value] = JSON.parse(s)
      filters.push({ label, value })
    } catch { /* an edited address: that label is just not printed */ }
  }
  q.delete('shown')
  return { params: Object.fromEntries(q), filters }
}

export const planPrintUrl = (dealer) =>
  `/print/45-day-plan${dealer ? `#${new URLSearchParams({ dealer })}` : ''}`

export const readPlanDealer = (hash) =>
  new URLSearchParams(hash.replace(/^#/, '')).get('dealer') || ''
