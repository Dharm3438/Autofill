import { useState } from 'react'
import { useLocation } from 'react-router-dom'
import { Menu, Sun } from 'lucide-react'
import Sidebar from './Sidebar'
import { VerifyEmailBanner } from './AccountNotices'
import ErrorBoundary from './ErrorBoundary'
import WorkerPayProvider from './workerPay/WorkerPayProvider'

// Icons-only side menu by default; opening it is remembered on this device.
// Storage can be unavailable (private window).
const STORAGE_KEY = 'sidebar.expanded'
function loadExpanded() {
  try { return localStorage.getItem(STORAGE_KEY) === '1' } catch { return false }
}
function saveExpanded(v) {
  try { localStorage.setItem(STORAGE_KEY, v ? '1' : '0') } catch { /* ignore */ }
}

export default function Layout({ children }) {
  const [expanded, setExpanded] = useState(loadExpanded)
  const [mobileOpen, setMobileOpen] = useState(false)
  const { pathname } = useLocation()
  // The phone menu closes itself when one of its links is tapped.

  function toggle() {
    const next = !expanded
    setExpanded(next)
    saveExpanded(next)
  }

  return (
    <WorkerPayProvider>
    <div className="min-h-screen">
      <Sidebar
        expanded={expanded}
        onToggle={toggle}
        mobileOpen={mobileOpen}
        onMobileClose={() => setMobileOpen(false)}
      />
      {mobileOpen && (
        <div className="fixed inset-0 z-[35] bg-black/40 md:hidden" onClick={() => setMobileOpen(false)} aria-hidden="true" />
      )}

      <div className={`min-h-screen flex flex-col transition-[padding] duration-200 ${expanded ? 'md:pl-60' : 'md:pl-[72px]'}`}>
        {/* Phones only: on a computer there is no top bar at all. */}
        <header className="md:hidden sticky top-0 z-30 h-14 flex items-center gap-3 px-4 bg-[#0f2419] text-white">
          <button
            onClick={() => setMobileOpen(true)}
            aria-label="Open menu"
            aria-expanded={mobileOpen}
            className="p-2 -ml-2 rounded-lg text-white/80 hover:bg-white/10"
          >
            <Menu className="w-5 h-5" />
          </button>
          <Sun className="w-5 h-5 text-emerald-300" />
          <span className="font-bold tracking-tight">Rajlaxmi Agency</span>
        </header>
        <VerifyEmailBanner />
        {/* A page that crashes shows a Reload message here; the menu stays usable. */}
        <main className="flex-1 min-w-0"><ErrorBoundary resetKey={pathname}>{children}</ErrorBoundary></main>
      </div>
    </div>
    </WorkerPayProvider>
  )
}
