import { NavLink, useNavigate } from 'react-router-dom'
import {
  LayoutDashboard, ListChecks, Users, Wrench, FileText, HandCoins, TrendingUp, History, ShieldCheck,
  Sun, Moon, LogOut, PanelLeftClose, PanelLeftOpen, X,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { useAuth } from '../context/AuthContext'
import { useTheme } from '../context/ThemeContext'
import { logout } from '../api/auth'
import { PERM, CUSTOMERS_VIEW } from '../utils/access'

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
    { path: '/quotations', Icon: FileText, label: 'Quotations', perm: PERM.QUOTATIONS_MANAGE },
  ] },
  { label: 'Money', links: [
    { path: '/payments', Icon: HandCoins, label: 'Request payments', perm: PERM.PAYMENTS_MANAGE },
    { path: '/sales', Icon: TrendingUp, label: 'Sales', perm: PERM.SALES_VIEW },
  ] },
  { label: 'Admin', links: [
    { path: '/activity', Icon: History, label: 'Activity', perm: PERM.ACTIVITY_VIEW },
    { path: '/users', Icon: ShieldCheck, label: 'Users', perm: PERM.USERS_MANAGE },
  ] },
]

const ROLE_NAMES = {
  admin: 'Admin', data_entry: 'Data entry', installation: 'Installation',
  documents: 'Documents', dealer: 'Dealer',
}

// The app's side menu. On a computer it is always there: icons only
// (`expanded` false, the default) or icons with names. On a phone it slides in
// over the page (`mobileOpen`) and always shows the names.
// `md:` classes are the computer layout; without them, the phone drawer.
export default function Sidebar({ expanded, onToggle, mobileOpen, onMobileClose }) {
  const { user, setUser, can } = useAuth()
  const { isDark, toggleTheme } = useTheme()
  const navigate = useNavigate()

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
              {g.links.map((link) => (
                <NavLink
                  key={link.path}
                  to={link.path}
                  onClick={onMobileClose}
                  title={expanded ? undefined : link.label}
                  aria-label={link.label}
                  className={({ isActive }) => `flex items-center gap-3 h-10 px-3 rounded-lg text-sm font-medium transition-colors ${iconOnly} ${
                    isActive ? 'bg-white/12 text-white' : 'text-white/70 hover:bg-white/[.06] hover:text-white'
                  }`}
                >
                  {({ isActive }) => (
                    <>
                      <link.Icon className={`w-[18px] h-[18px] flex-shrink-0 ${isActive ? 'text-emerald-300' : ''}`} />
                      <span className={`truncate ${label}`}>{link.label}</span>
                    </>
                  )}
                </NavLink>
              ))}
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
