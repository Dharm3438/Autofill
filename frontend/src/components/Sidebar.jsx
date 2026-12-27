import { NavLink, useNavigate } from 'react-router-dom'
import {
  Camera, LayoutDashboard, ListChecks, Users, Wrench, FileText, HandCoins, TrendingUp, History, ShieldCheck, HardHat, BadgeCheck,
  MessageCircle, Sun, Moon, LogOut, PanelLeftClose, PanelLeftOpen, Wallet, X,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { useAuth } from '../context/AuthContext'
import { useTheme } from '../context/ThemeContext'
import { logout } from '../api/auth'
import { PERM, CUSTOMERS_VIEW, ROLE_NAMES } from '../utils/access'
import { useWorkerPay } from '../utils/useWorkerPay'
import { useSiteWorkLook } from '../utils/siteWorkBadge'

// Every page in the app, grouped. A link shows only for someone who can open
// its page; a group with no links left is dropped.
const GROUPS = [
  { label: 'Overview', links: [
    { path: '/dashboard', Icon: LayoutDashboard, label: 'Dashboard', perm: PERM.DASHBOARD_VIEW },
    { path: '/today', Icon: ListChecks, label: 'Today', perm: PERM.TODAY_VIEW },
  ] },
  { label: 'Customers', links: [
    { path: '/customers', Icon: Users, label: 'Customers', perm: CUSTOMERS_VIEW },
    { path: '/installations', Icon: Wrench, label: 'Installations', perm: PERM.INSTALLATIONS_READ },
    { path: '/site-work', Icon: HardHat, label: 'Site work', perm: PERM.SITE_REVIEW, badge: 'siteWork' },
    { path: '/inverter-photos', Icon: Camera, label: 'Inverter photos', perm: PERM.SITE_REVIEW },
    { path: '/quotations', Icon: FileText, label: 'Quotations', perm: PERM.QUOTATIONS_MANAGE },
  ] },
  { label: 'Money', links: [
    { path: '/payments', Icon: HandCoins, label: 'Request payments', perm: PERM.PAYMENTS_MANAGE },
    // Not a page: opens the Worker payments window over the page you are on.
    { window: 'workerPay', Icon: Wallet, label: 'Worker payments', perm: PERM.WORKER_PAYMENTS_RECORD },
    { path: '/sales', Icon: TrendingUp, label: 'Sales', perm: PERM.SALES_VIEW },
    { path: '/portal', Icon: BadgeCheck, label: 'Portal', perm: PERM.SUBSIDY_CHECK },
    { path: '/dealer-updates', Icon: MessageCircle, label: 'Dealer WhatsApp', perm: PERM.DEALER_UPDATES },
  ] },
  { label: 'Admin', links: [
    { path: '/activity', Icon: History, label: 'Activity', perm: PERM.ACTIVITY_VIEW },
    { path: '/users', Icon: ShieldCheck, label: 'Users', perm: PERM.USERS_MANAGE },
  ] },
]

// The app's side menu. On a computer it is always there: icons only
// (`expanded` false, the default) or icons with names. On a phone it slides in
// over the page (`mobileOpen`) and always shows the names.
// `md:` classes are the computer layout; without them, the phone drawer.
export default function Sidebar({ expanded, onToggle, mobileOpen, onMobileClose }) {
  const { user, setUser, can } = useAuth()
  const { isDark, toggleTheme } = useTheme()
  const navigate = useNavigate()
  const openWorkerPay = useWorkerPay()
  // Site work: how many customers need a look (amber count beside the link).
  const siteWorkLook = useSiteWorkLook(can(PERM.SITE_REVIEW))
  const badges = { siteWork: siteWorkLook ? { n: siteWorkLook, title: `${siteWorkLook} need a look` } : null }

  const groups = GROUPS
    .map((g) => ({ ...g, links: g.links.filter((l) => can(l.perm)) }))
    .filter((g) => g.links.length > 0)

  // Names and group titles hide on a computer when collapsed; the phone
  // drawer always shows them.
  const label = expanded ? '' : 'md:hidden'
  const iconOnly = expanded ? '' : 'md:justify-center md:px-0'

  async function handleLogout() {
    try {
      await logout()
    } catch { /* signed out on this device either way */ }
    setUser(null)
    navigate('/login')
    toast.success('Logged out')
  }

  const name = user?.name || user?.email || ''
  const role = (user?.roles || []).map((r) => ROLE_NAMES[r] || r).join(', ')
  const footerBtn = `flex items-center gap-3 h-10 px-3 rounded-lg text-sm text-white/70 hover:bg-white/10 hover:text-white transition-colors ${iconOnly}`

  return (
    <aside
      aria-label="Main menu"
      className={`fixed inset-y-0 left-0 z-40 flex flex-col bg-[#0f2419] text-white w-64 transition-[width,transform] duration-200
        ${expanded ? 'md:w-60' : 'md:w-[72px]'}
        ${mobileOpen ? 'translate-x-0 shadow-2xl' : '-translate-x-full'} md:translate-x-0 md:shadow-none`}
    >
      {/* Brand */}
      <div className={`flex items-center gap-3 h-16 px-4 flex-shrink-0 ${expanded ? '' : 'md:justify-center md:px-0'}`}>
        <div className="w-9 h-9 rounded-xl bg-emerald-400/15 flex items-center justify-center flex-shrink-0">
          <Sun className="w-5 h-5 text-emerald-300" />
        </div>
        <div className={`min-w-0 flex-1 leading-tight ${label}`}>
          <p className="font-bold text-[15px] truncate">Rajlaxmi Agency</p>
          <p className="text-xs text-white/55 truncate">Solar operations</p>
        </div>
        <button
          onClick={onMobileClose}
          aria-label="Close menu"
          className="md:hidden p-2 -mr-2 rounded-lg text-white/70 hover:bg-white/10 hover:text-white"
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* Pages */}
      <nav className="flex-1 overflow-y-auto overflow-x-hidden px-3 pb-3">
        {groups.map((g, i) => (
          <div key={g.label} className={i > 0 ? 'mt-4' : 'mt-1'}>
            <p className={`px-3 mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-white/45 ${label}`}>{g.label}</p>
            {/* Collapsed: a thin line stands in for the group title. */}
            {!expanded && i > 0 && <div className="hidden md:block h-px bg-white/10 mx-2 -mt-2 mb-2" />}
            <div className="space-y-0.5">
              {g.links.map((link) => (link.window ? (
                <button
                  key={link.window}
                  type="button"
                  onClick={() => { onMobileClose?.(); openWorkerPay() }}
                  title={expanded ? undefined : link.label}
                  aria-label={link.label}
                  className={`w-full flex items-center gap-3 h-10 px-3 rounded-lg text-sm font-medium text-white/70 hover:bg-white/[.06] hover:text-white transition-colors ${iconOnly}`}
                >
                  <link.Icon className="w-[18px] h-[18px] flex-shrink-0" />
                  <span className={`truncate flex-1 text-left ${label}`}>{link.label}</span>
                </button>
              ) : (
                <NavLink
                  key={link.path}
                  to={link.path}
                  onClick={onMobileClose}
                  title={expanded ? undefined : link.label}
                  aria-label={link.label}
                  className={({ isActive }) => `relative flex items-center gap-3 h-10 px-3 rounded-lg text-sm font-medium transition-colors ${iconOnly} ${
                    isActive ? 'bg-white/12 text-white' : 'text-white/70 hover:bg-white/[.06] hover:text-white'
                  }`}
                >
                  {({ isActive }) => {
                    const badge = link.badge && badges[link.badge]
                    return (
                      <>
                        {/* The current page: a thin green bar on the left edge. */}
                        {isActive && <span aria-hidden="true" className="absolute left-0 top-2 bottom-2 w-[3px] rounded-full bg-emerald-300" />}
                        <link.Icon className={`w-[18px] h-[18px] flex-shrink-0 ${isActive ? 'text-emerald-300' : ''}`} />
                        <span className={`truncate flex-1 ${label}`}>{link.label}</span>
                        {badge && (
                          <>
                            <span title={badge.title} className={`min-w-[20px] h-5 px-1.5 rounded-full bg-amber-400 text-[#1f1300] text-[11px] font-bold leading-5 text-center tabular-nums ${label}`}>
                              {badge.n > 99 ? '99+' : badge.n}
                            </span>
                            {/* Collapsed menu: a dot on the icon instead. */}
                            {!expanded && <span title={badge.title} aria-hidden="true" className="hidden md:block absolute top-1.5 right-3.5 w-2 h-2 rounded-full bg-amber-400 ring-2 ring-[#0f2419]" />}
                          </>
                        )}
                      </>
                    )
                  }}
                </NavLink>
              )))}
            </div>
          </div>
        ))}
      </nav>

      {/* Account, night mode, log out, collapse */}
      <div className="flex-shrink-0 border-t border-white/10 p-3 space-y-0.5">
        {name && (
          <NavLink
            to="/account"
            onClick={onMobileClose}
            title={expanded ? 'Account settings' : `${name} — account settings`}
            className={({ isActive }) => `flex items-center gap-3 px-2 py-2 rounded-lg transition-colors ${expanded ? '' : 'md:justify-center md:px-0'} ${isActive ? 'bg-white/12' : 'hover:bg-white/10'}`}
          >
            <span className="w-8 h-8 rounded-full bg-emerald-600/40 flex items-center justify-center text-sm font-bold flex-shrink-0">
              {name[0].toUpperCase()}
            </span>
            <span className={`min-w-0 leading-tight ${label}`}>
              <span className="block text-sm font-semibold truncate">{name}</span>
              {role && <span className="block text-xs text-white/55 truncate">{role}</span>}
            </span>
          </NavLink>
        )}
        <button onClick={toggleTheme} title={isDark ? 'Day mode' : 'Night mode'} aria-label={isDark ? 'Day mode' : 'Night mode'} className={`w-full ${footerBtn}`}>
          {isDark ? <Sun className="w-[18px] h-[18px] flex-shrink-0" /> : <Moon className="w-[18px] h-[18px] flex-shrink-0" />}
          <span className={label}>{isDark ? 'Day mode' : 'Night mode'}</span>
        </button>
        <button onClick={handleLogout} title="Log out" aria-label="Log out" className={`w-full ${footerBtn}`}>
          <LogOut className="w-[18px] h-[18px] flex-shrink-0" />
          <span className={label}>Log out</span>
        </button>
        <button
          onClick={onToggle}
          title={expanded ? 'Collapse menu' : 'Expand menu'}
          aria-label={expanded ? 'Collapse menu' : 'Expand menu'}
          aria-expanded={expanded}
          className={`hidden md:flex w-full ${footerBtn}`}
        >
          {expanded ? <PanelLeftClose className="w-[18px] h-[18px] flex-shrink-0" /> : <PanelLeftOpen className="w-[18px] h-[18px] flex-shrink-0" />}
          <span className={label}>Collapse</span>
        </button>
      </div>
    </aside>
  )
}
