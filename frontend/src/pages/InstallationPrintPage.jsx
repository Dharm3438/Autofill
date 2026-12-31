import { useCallback, useEffect, useState } from 'react'
import { getInstallationOverview } from '../api/installations'
import { useAuth } from '../context/AuthContext'
import { useCatalog } from '../context/CatalogContext'
import { PERM } from '../utils/access'
import { printInstallations } from '../utils/printInstallations'
import { printFortyFiveDayPlan } from '../utils/printFortyFiveDayPlan'
import { readListPrint, readPlanDealer } from '../utils/printLinks'
import PageLoading from '../components/PageLoading'

// The Installations page's Print list and 45-day plan, each in its own tab
// (/print/installations, /print/45-day-plan; addresses in utils/printLinks.js).
// The tab loads its own data and then writes the report over the whole page, so
// none of the app's styles or night mode reach the paper. Its Refresh button
// (or the browser's) simply loads the page again with the latest data.
// They used to be drawn by the Installations tab into a blank window: their
// filters went dead once that tab was reloaded or closed.
export default function InstallationPrintPage({ plan = false }) {
  const { can } = useAuth()
  const { items: catalogItems, loaded: catalogLoaded } = useCatalog()
  const canHold = can(PERM.CUSTOMERS_HOLD)
  const showMoney = can(PERM.PAYMENTS_LIST)
  const [rows, setRows] = useState(null)
  const [failed, setFailed] = useState(false)

  const load = useCallback(() => {
    const ask = (params) => getInstallationOverview({ ...params, all: true, summary: false, meta: false })
      .then((res) => res.data.data)
    // The plan: every new customer (+ every on-hold one for the On hold list, admins only).
    const wanted = !plan ? [readListPrint(window.location.hash).params]
      : ['new', ...(canHold ? ['on_hold'] : [])].map((category) => ({ category, sort: 'portal_date_asc' }))
    Promise.all(wanted.map(ask))
      .then((lists) => setRows(lists.flat()))
      .catch(() => setFailed(true))
  }, [plan, canHold])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    if (!rows) return
    if (!plan) {
      printInstallations(rows, { win: window, filters: readListPrint(window.location.hash).filters })
      return
    }
    if (!catalogLoaded) return   // the dealers' mobiles
    printFortyFiveDayPlan(rows, {
      win: window,
      showMoney,
      dealer: readPlanDealer(window.location.hash),
      dealerPhones: Object.fromEntries(
        (catalogItems.dealer || []).filter((d) => d.phone).map((d) => [d.value, d.phone]),
      ),
    })
  }, [rows, plan, showMoney, catalogLoaded, catalogItems])

  if (!failed) return <PageLoading full />
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-4 px-6 text-center">
      <p className="text-gray-800 dark:text-gray-100">Couldn&apos;t load the customers for this report.</p>
      <button
        type="button"
        onClick={() => { setFailed(false); load() }}
        className="h-10 px-5 rounded-lg text-sm font-semibold bg-[#1a3a2a] text-white hover:bg-[#2d5a3d]"
      >
        Try again
      </button>
    </div>
  )
}
