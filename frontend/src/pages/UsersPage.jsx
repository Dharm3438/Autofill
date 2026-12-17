import { useState, useEffect, useCallback, useMemo } from 'react'
import { Link } from 'react-router-dom'
import SimilarBadge from '../components/SimilarBadge'
import {
  RefreshCw, Search, Check, BadgeCheck, X, ChevronRight, UserPlus, TriangleAlert, History, Power, ShieldCheck,
} from 'lucide-react'
import toast from 'react-hot-toast'
import { getUsers, updateUserAccess } from '../api/users'
import { useAuth } from '../context/AuthContext'
import { useCatalog } from '../context/CatalogContext'
import { apiError, usernameProblem } from '../utils/authForm'
import { filterBySearch, onlySimilar } from '../utils/search'
import { Change } from '../components/ConfirmDialog'
import { useConfirm } from '../utils/useConfirm'

// Admin Users page: every account, its roles and status. Clicking a user opens
// their details on the right: roles (saved on each tap), name / email /
// username, enable / disable, and a link to their activity.

const card = 'bg-white dark:bg-[#16201b] rounded-xl border border-gray-200 dark:border-white/10'
const muted = 'text-gray-500 dark:text-gray-400'
const control = 'h-9 bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-lg text-[13px] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'
const activeTint = '!border-amber-400 bg-amber-50/60 dark:!border-amber-400/60 dark:bg-amber-500/10'
const field = 'w-full h-10 px-3 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#0e1512] text-[14px] text-gray-800 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'

const ROLE_HINTS = {
  admin: "Everything, including user management; sees everyone's quotations",
  data_entry: 'Add customers and edit only their own; own quotations',
  installation: 'Installation steps for all customers, add / edit payments in Manage (removing is admin-only); own quotations',
  documents: 'Generate, upload, print and send documents; edit customers; own quotations',
  dealer: "Their own customers only (pick the dealer below): Customers, Installations progress and payments, view only; can add new customers but not edit them; own quotations",
}

const STATUSES = [
  { key: 'all', label: 'All' },
  { key: 'waiting', label: 'Waiting' },
  { key: 'active', label: 'Active' },
  { key: 'disabled', label: 'Disabled' },
]
const isWaiting = (u) => u.is_active && u.roles.length === 0
const statusOf = (u) => (!u.is_active ? 'disabled' : u.roles.length ? 'active' : 'waiting')

function formatDate(iso) {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' })
}
function ago(iso) {
  if (!iso) return ''
  // Calendar days on this device, not 24-hour stretches (joined last evening = yesterday).
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  const now = new Date()
  const days = Math.max(0, Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate())
    - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000))
  if (days === 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 31) return `${days} days ago`
  const months = Math.floor(days / 30.4)
  if (months < 12) return `${months} ${months === 1 ? 'month' : 'months'} ago`
  const years = Math.floor(days / 365)
  return `${years} ${years === 1 ? 'year' : 'years'} ago`
}

function Avatar({ u, size = 'w-9 h-9 text-[14px]' }) {
  return (
    <span className={`${size} rounded-full flex items-center justify-center font-bold shrink-0 ${!u.is_active
      ? 'bg-gray-100 text-gray-400 dark:bg-white/5 dark:text-gray-500'
      : u.roles.length ? 'bg-[#1a3a2a] text-white dark:bg-emerald-600' : 'bg-amber-100 text-amber-800 dark:bg-amber-500/20 dark:text-amber-200'}`}>
      {(u.name || '?').slice(0, 1).toUpperCase()}
    </span>
  )
}

function StatusPill({ u }) {
  const s = statusOf(u)
  const style = {
    active: 'text-emerald-800 bg-emerald-50 ring-emerald-200 dark:text-emerald-200 dark:bg-emerald-500/10 dark:ring-emerald-400/25',
    waiting: 'text-amber-800 bg-amber-50 ring-amber-200 dark:text-amber-200 dark:bg-amber-500/10 dark:ring-amber-400/25',
    disabled: 'text-gray-600 bg-gray-100 ring-gray-200 dark:text-gray-300 dark:bg-white/5 dark:ring-white/15',
  }[s]
  const dot = { active: 'bg-emerald-500', waiting: 'bg-amber-500', disabled: 'bg-gray-400' }[s]
  return (
    <span className={`inline-flex items-center gap-1.5 h-6 px-2 rounded-md text-[12px] font-semibold ring-1 ring-inset whitespace-nowrap ${style}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${dot}`} />
      {s === 'active' ? 'Active' : s === 'waiting' ? 'Waiting for access' : 'Disabled'}
    </span>
  )
}

function RoleChips({ u, labels }) {
  if (!u.roles.length) return <span className={`text-[12.5px] ${muted}`}>No role yet</span>
  return (
    <span className="flex flex-wrap gap-1">
      {u.roles.map((r) => (
        <span key={r} className="inline-flex items-center h-6 px-2 rounded-md text-[12px] font-medium bg-gray-100 text-gray-700 dark:bg-white/10 dark:text-gray-200">
          {labels[r] || r}
        </span>
      ))}
    </span>
  )
}

function Section({ title, note, children }) {
  return (
    <section className="px-5 py-4">
      <div className="flex items-baseline justify-between gap-3 mb-3">
        <h3 className="text-[13px] font-semibold text-gray-900 dark:text-gray-100">{title}</h3>
        {note && <span className={`text-[12px] ${muted}`}>{note}</span>}
      </div>
      {children}
    </section>
  )
}

// The details panel for one user (right side; full screen on phones).
function UserPanel({ user, roles, me, saving, onRoles, onActive, onSaved, onClose }) {
  const [name, setName] = useState(user.name || '')
  const [email, setEmail] = useState(user.email)
  const [username, setUsername] = useState(user.username || '')
  const [busy, setBusy] = useState(false)
  const [confirm, dialog] = useConfirm()
  const { items: catalogItems } = useCatalog()
  const dealers = (catalogItems.dealer || []).filter((d) => d.active !== false || d.id === user.dealer_id)
  const isMe = user.id === me?.id

  // A dealer account sees the customers of the dealer picked here.
  async function saveDealer(dealerId) {
    const picked = dealers.find((d) => d.id === dealerId)
    const ok = await confirm({
      title: picked ? `Show ${user.name} the customers of ${picked.value}?` : `Unlink ${user.name}'s dealer?`,
      confirmLabel: picked ? 'Link dealer' : 'Unlink',
      body: (
        <>
          <Change label="Dealer" from={user.dealer_name || 'None'} to={picked?.value || 'None'} />
          <p className="mt-2 text-gray-500 dark:text-gray-400">
            {picked
              ? `They will see every customer whose dealer is ${picked.value} (view only), and new customers they add are filed under it.`
              : 'They will see only the customers they added themselves.'}
          </p>
        </>
      ),
    })
    if (!ok) return
    setBusy(true)
    try {
      const res = await updateUserAccess(user.id, { dealer_id: dealerId || '' })
      onSaved(res.data.data)
      toast.success(picked ? `${user.name} now sees ${picked.value}'s customers` : 'Dealer unlinked')
    } catch (err) {
      toast.error(apiError(err, 'Failed to link the dealer'))
    } finally {
      setBusy(false)
    }
  }
  const cleanName = name.trim().replace(/\s+/g, ' ')
  const dirty = cleanName !== (user.name || '') || email.trim().toLowerCase() !== user.email
    || username.trim().toLowerCase() !== (user.username || '')

  const close = useCallback(async () => {
    if (dirty && !(await confirm({
      title: 'Discard your changes?', tone: 'danger', confirmLabel: 'Discard',
      body: `The name / email / username edits for ${user.name} are not saved.`,
    }))) return
    onClose()
  }, [dirty, confirm, onClose, user.name])

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') close() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close])

  async function saveProfile(e) {
    e.preventDefault()
    const body = {}
    if (cleanName !== (user.name || '')) {
      if (cleanName.length < 2) return toast.error('Name must be at least 2 characters')
      const ok = await confirm({
        title: `Rename ${user.name}?`,
        confirmLabel: 'Rename everywhere',
        body: (
          <>
            <Change label="Name" from={user.name} to={cleanName} />
            <p className="mt-2 text-gray-500 dark:text-gray-400">
              Also changed on everything it appears on: the Activity page, customers they added or saved, quotations and invoices.
            </p>
          </>
        ),
      })
      if (!ok) return
      body.name = cleanName
    }
    if (email.trim().toLowerCase() !== user.email) {
      const ok = await confirm({
        title: `Change ${user.name}'s email?`,
        confirmLabel: 'Change email',
        body: (
          <>
            <Change label="Email" from={user.email} to={email.trim().toLowerCase()} />
            <p className="mt-2 text-gray-500 dark:text-gray-400">
              It stays unverified until they confirm it from their Account page. Password reset codes go to the new address.
            </p>
          </>
        ),
      })
      if (!ok) return
      body.email = email.trim()
    }
    if (username.trim().toLowerCase() !== (user.username || '')) {
      const problem = usernameProblem(username)
      if (problem) return toast.error(problem)
      body.username = username.trim()
    }
    if (!Object.keys(body).length) return
    setBusy(true)
    try {
      const res = await updateUserAccess(user.id, body)
      const saved = res.data.data
      onSaved(saved)
      setName(saved.name || ''); setEmail(saved.email); setUsername(saved.username || '')
      toast.success(`Saved ${saved.name}`)
    } catch (err) {
      toast.error(apiError(err, 'Failed to update user'))
    } finally {
      setBusy(false)
    }
  }

  async function toggleActive() {
    if (user.is_active) {
      const ok = await confirm({
        title: `Disable ${user.name}?`, tone: 'danger', confirmLabel: 'Disable account',
        body: 'They are signed out and can no longer sign in. Their roles and everything they made stay; you can enable the account again at any time.',
      })
      if (!ok) return
    }
    onActive(user)
  }

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/40" onClick={close}>
      <aside role="dialog" aria-modal="true" aria-label={`${user.name} — details`}
        onClick={(e) => e.stopPropagation()}
        className="w-full sm:max-w-[30rem] h-full bg-gray-50 dark:bg-[#121a16] shadow-2xl flex flex-col">
        {/* Header */}
        <div className="flex items-start gap-3 px-5 py-4 bg-white dark:bg-[#16201b] border-b border-gray-200 dark:border-white/10">
          <Avatar u={user} size="w-11 h-11 text-[17px]" />
          <div className="flex-1 min-w-0">
            <p className="text-[16px] font-bold text-gray-900 dark:text-gray-100 truncate">
              {user.name}{isMe && <span className={`ml-1.5 text-[12px] font-normal ${muted}`}>(you)</span>}
            </p>
            <p className={`text-[12.5px] ${muted} truncate`}>
              {user.username ? `@${user.username} · ` : ''}joined {formatDate(user.created_at)}
            </p>
            <div className="mt-1.5"><StatusPill u={user} /></div>
          </div>
          <button onClick={close} aria-label="Close" className="p-1.5 -mr-1.5 rounded-lg text-gray-400 hover:text-gray-700 hover:bg-gray-100 dark:hover:bg-white/10 dark:hover:text-gray-200">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto">
          <div className="m-4 rounded-xl bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 divide-y divide-gray-100 dark:divide-white/5">
            <Section title="Access" note="Saved on each tap">
              {isWaiting(user) && (
                <p className="flex gap-2 mb-3 text-[12.5px] text-amber-800 dark:text-amber-200 bg-amber-50 dark:bg-amber-500/10 border border-amber-200 dark:border-amber-400/20 rounded-lg px-3 py-2">
                  <TriangleAlert className="w-4 h-4 flex-shrink-0 mt-px" />
                  No role yet: they see only a welcome page. Pick what they should do.
                </p>
              )}
              <div className="space-y-1.5">
                {roles.map((r) => {
                  const on = user.roles.includes(r.key)
                  return (
                    <button key={r.key} disabled={saving} onClick={() => onRoles(user, r.key)} aria-pressed={on}
                      className={`w-full flex items-start gap-3 text-left px-3 py-2.5 rounded-lg border transition-colors disabled:opacity-60 ${on
                        ? 'border-[#1a3a2a]/40 bg-emerald-50/70 dark:border-emerald-400/40 dark:bg-emerald-500/10'
                        : 'border-gray-200 dark:border-white/10 hover:bg-gray-50 dark:hover:bg-white/5'}`}>
                      <span className={`mt-0.5 w-[18px] h-[18px] rounded-[5px] border flex items-center justify-center flex-shrink-0 ${on
                        ? 'bg-[#1a3a2a] border-[#1a3a2a] dark:bg-emerald-600 dark:border-emerald-600'
                        : 'border-gray-300 dark:border-white/20 bg-white dark:bg-transparent'}`}>
                        {on && <Check className="w-3 h-3 text-white" strokeWidth={3} />}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-[13.5px] font-semibold text-gray-900 dark:text-gray-100">{r.label}</span>
                        <span className={`block text-[12px] leading-snug mt-0.5 ${muted}`}>{ROLE_HINTS[r.key]}</span>
                      </span>
                    </button>
                  )
                })}
              </div>
              <p className={`mt-2.5 text-[12px] ${muted}`}>
                Several roles add up. A change works on their next action — no need to sign out.
              </p>
            </Section>

            {user.roles.includes('dealer') && (
              <Section title="Dealer" note="Whose customers they see">
                <select value={user.dealer_id || ''} disabled={busy} onChange={(e) => saveDealer(e.target.value)} className={field}>
                  <option value="">No dealer linked</option>
                  {dealers.map((d) => <option key={d.id} value={d.id}>{d.value}{d.active === false ? ' (hidden)' : ''}</option>)}
                </select>
                {!user.dealer_id && (
                  <p className="flex gap-2 mt-2 text-[12.5px] text-amber-800 dark:text-amber-200">
                    <TriangleAlert className="w-4 h-4 flex-shrink-0 mt-px" />
                    No dealer linked: they see only the customers they added themselves.
                  </p>
                )}
                {['admin', 'data_entry', 'documents', 'installation'].some((r) => user.roles.includes(r)) && (
                  <p className="flex gap-2 mt-2 text-[12.5px] text-amber-800 dark:text-amber-200">
                    <TriangleAlert className="w-4 h-4 flex-shrink-0 mt-px" />
                    They also have a staff role, which lets them edit (and, for Installation / Documents / Admin, see every customer). For a view-only dealer, give only the Dealer role.
                  </p>
                )}
              </Section>
            )}

            <Section title="Profile">
              <form onSubmit={saveProfile} className="space-y-3">
                <label className="block">
                  <span className="block text-[12.5px] font-medium text-gray-700 dark:text-gray-300 mb-1">Name</span>
                  <input type="text" required minLength={2} maxLength={100} value={name}
                    onChange={(e) => setName(e.target.value)} className={field} />
                  <span className={`block text-[12px] mt-1 ${muted}`}>Changing it updates the Activity page and everything they made.</span>
                </label>
                <label className="block">
                  <span className="flex items-center gap-2 text-[12.5px] font-medium text-gray-700 dark:text-gray-300 mb-1">
                    Email
                    {user.email_verified ? (
                      <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold text-emerald-700 dark:text-emerald-300">
                        <BadgeCheck className="w-3.5 h-3.5" /> Verified
                      </span>
                    ) : (
                      <span className="text-[11.5px] font-semibold text-amber-700 dark:text-amber-300">Not verified</span>
                    )}
                  </span>
                  <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)}
                    autoCapitalize="none" spellCheck={false} className={field} />
                  <span className={`block text-[12px] mt-1 ${muted}`}>To fix a typo, so password reset codes reach them.</span>
                </label>
                <label className="block">
                  <span className="block text-[12.5px] font-medium text-gray-700 dark:text-gray-300 mb-1">Username</span>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[14px] text-gray-400">@</span>
                    <input type="text" value={username} autoCapitalize="none" spellCheck={false}
                      onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/\s/g, ''))} className={`${field} pl-7`} />
                  </div>
                </label>
                {dirty && (
                  <div className="flex items-center gap-2 pt-1">
                    <button type="submit" disabled={busy}
                      className="h-9 px-4 rounded-lg text-[13px] font-semibold text-white bg-[#1a3a2a] hover:bg-[#2d5a3d] dark:bg-emerald-600 dark:hover:bg-emerald-500 disabled:opacity-60">
                      {busy ? 'Saving…' : 'Save changes'}
                    </button>
                    <button type="button" onClick={() => { setName(user.name || ''); setEmail(user.email); setUsername(user.username || '') }}
                      className={`h-9 px-3 rounded-lg text-[13px] font-medium ${muted} hover:text-gray-900 dark:hover:text-gray-100`}>
                      Undo
                    </button>
                  </div>
                )}
              </form>
            </Section>

            <Section title="Activity">
              <Link to={`/activity?person=${user.id}`}
                className="flex items-center gap-3 px-3 py-2.5 -mx-1 rounded-lg hover:bg-gray-50 dark:hover:bg-white/5">
                <History className="w-4 h-4 text-gray-400" />
                <span className="flex-1 text-[13.5px] font-medium text-gray-800 dark:text-gray-100">See what they did today</span>
                <ChevronRight className="w-4 h-4 text-gray-400" />
              </Link>
            </Section>

            <Section title="Account status">
              <div className="flex items-center gap-3">
                <p className={`flex-1 text-[12.5px] ${muted}`}>
                  {isMe ? "You can't disable your own account."
                    : user.is_active ? 'Disabling signs them out and blocks sign-in. Nothing they made is removed.'
                      : 'This account cannot sign in. Enable it to let them back in with their old roles.'}
                </p>
                <button onClick={toggleActive} disabled={saving || isMe}
                  className={`inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg border text-[13px] font-semibold whitespace-nowrap disabled:opacity-40 disabled:cursor-not-allowed ${user.is_active
                    ? 'border-red-200 text-red-700 hover:bg-red-50 dark:border-red-400/30 dark:text-red-300 dark:hover:bg-red-500/10'
                    : 'border-[#1a3a2a] bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] dark:bg-emerald-600 dark:border-emerald-600'}`}>
                  <Power className="w-4 h-4" /> {user.is_active ? 'Disable' : 'Enable'}
                </button>
              </div>
            </Section>
          </div>
        </div>
      </aside>
      {dialog}
    </div>
  )
}

export default function UsersPage() {
  const { user: me } = useAuth()
  const [users, setUsers] = useState([])
  const [roles, setRoles] = useState([])
  const [loading, setLoading] = useState(true)
  const [savingId, setSavingId] = useState(null)
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [role, setRole] = useState('')
  const [openId, setOpenId] = useState(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await getUsers()
      setUsers(res.data.data)
      setRoles(res.data.roles)
    } catch {
      toast.error('Failed to load users')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const replace = (saved) => setUsers((list) => list.map((x) => (x.id === saved.id ? saved : x)))

  async function save(u, body, okMsg) {
    setSavingId(u.id)
    try {
      const res = await updateUserAccess(u.id, body)
      replace(res.data.data)
      toast.success(okMsg)
    } catch (err) {
      toast.error(apiError(err, 'Failed to update user'))
    } finally {
      setSavingId(null)
    }
  }

  function toggleRole(u, roleKey) {
    const next = u.roles.includes(roleKey) ? u.roles.filter((r) => r !== roleKey) : [...u.roles, roleKey]
    save(u, { roles: next }, `Updated access for ${u.name}`)
  }

  function toggleActive(u) {
    save(u, { is_active: !u.is_active }, u.is_active ? `${u.name} disabled` : `${u.name} enabled`)
  }

  const labels = useMemo(() => Object.fromEntries(roles.map((r) => [r.key, r.label])), [roles])
  const counts = useMemo(() => {
    const c = { all: users.length, waiting: 0, active: 0, disabled: 0 }
    for (const u of users) c[statusOf(u)] += 1
    return c
  }, [users])
  const waiting = users.filter(isWaiting)

  const filtered = useMemo(() => {
    let list = filterBySearch(users, search, (u) => [u.name, u.email, u.username])
    if (status !== 'all') list = list.filter((u) => statusOf(u) === status)
    if (role) list = list.filter((u) => u.roles.includes(role))
    // A search lists exact matches first (similar spellings tagged); then
    // accounts waiting for access first, then newest first (the server's order).
    const similar = (u) => (onlySimilar(search, [u.name, u.email, u.username]) ? 1 : 0)
    return [...list].sort((a, b) => similar(a) - similar(b) || (isWaiting(a) ? 0 : 1) - (isWaiting(b) ? 0 : 1))
  }, [users, search, status, role])

  const open = users.find((u) => u.id === openId)
  const filtersOn = Boolean(search || status !== 'all' || role)

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-3 mb-4">
        <div className="flex items-baseline gap-3 flex-1 min-w-[200px] flex-wrap">
          <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Users &amp; access</h1>
          <p className={`text-[13px] ${muted}`}>
            {users.length} {users.length === 1 ? 'account' : 'accounts'}
            {waiting.length > 0 && ` · ${waiting.length} waiting for access`}
          </p>
        </div>
        <button onClick={load} title="Fetch the latest accounts"
          className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:border-[#1a3a2a]/40 dark:hover:border-emerald-500/40 transition-colors">
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> Refresh
        </button>
      </div>

      {/* New sign-ups waiting for a role */}
      {waiting.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 mb-4 px-4 py-3 rounded-xl border border-amber-200 dark:border-amber-400/25 bg-amber-50 dark:bg-amber-500/10">
          <UserPlus className="w-4 h-4 text-amber-700 dark:text-amber-300 flex-shrink-0" />
          <p className="text-[13px] text-amber-900 dark:text-amber-100">
            <b>{waiting.length} new {waiting.length === 1 ? 'account is' : 'accounts are'} waiting for access.</b>{' '}
            <span className="text-amber-800/80 dark:text-amber-200/80">They see only a welcome page until you give them a role.</span>
          </p>
          <div className="flex flex-wrap gap-1.5 sm:ml-auto">
            {waiting.slice(0, 4).map((u) => (
              <button key={u.id} onClick={() => setOpenId(u.id)}
                className="inline-flex items-center gap-1 h-8 pl-3 pr-2 rounded-lg text-[13px] font-semibold bg-white dark:bg-[#16201b] border border-amber-300 dark:border-amber-400/30 text-gray-900 dark:text-gray-100 hover:bg-amber-100/60 dark:hover:bg-amber-500/15">
                {u.name} <ChevronRight className="w-4 h-4 text-amber-600 dark:text-amber-300" />
              </button>
            ))}
            {waiting.length > 4 && (
              <button onClick={() => setStatus('waiting')} className="h-8 px-2 text-[13px] font-semibold text-amber-800 dark:text-amber-200 hover:underline">
                +{waiting.length - 4} more
              </button>
            )}
          </div>
        </div>
      )}

      {/* Filters */}
      <div className={`${card} flex flex-wrap items-center gap-2 px-3 py-2.5 mb-4`}>
        <label className={`${control} flex items-center gap-2 px-2.5 flex-1 min-w-[12rem] ${search ? activeTint : ''}`}>
          <Search className="w-4 h-4 text-gray-400 flex-shrink-0" />
          <input type="text" value={search} onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, username or email"
            className="flex-1 min-w-0 bg-transparent outline-none placeholder-gray-400 dark:placeholder-gray-500" />
          {search && (
            <button onClick={() => setSearch('')} aria-label="Clear search" className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">
              <X className="w-4 h-4" />
            </button>
          )}
        </label>
        <div role="tablist" aria-label="Status" className="flex flex-wrap gap-0.5 p-0.5 rounded-lg bg-gray-100 dark:bg-white/5">
          {STATUSES.map((s) => (
            <button key={s.key} role="tab" aria-selected={status === s.key} onClick={() => setStatus(s.key)}
              className={`h-8 px-3 rounded-md text-[13px] font-medium transition-colors ${status === s.key
                ? 'bg-white dark:bg-[#16201b] text-gray-900 dark:text-gray-100 shadow-sm ring-1 ring-gray-200 dark:ring-white/10'
                : 'text-gray-600 dark:text-gray-300 hover:text-gray-900 dark:hover:text-gray-100'}`}>
              {s.label} <span className={`tabular-nums ${s.key === 'waiting' && counts.waiting ? 'text-amber-600 dark:text-amber-300 font-semibold' : muted}`}>{counts[s.key]}</span>
            </button>
          ))}
        </div>
        <select value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role"
          className={`${control} pl-2.5 pr-7 flex-1 min-w-0 sm:flex-none sm:max-w-[12rem] ${role ? activeTint : ''}`}>
          <option value="">All roles</option>
          {roles.map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
        </select>
        {filtersOn && (
          <button onClick={() => { setSearch(''); setStatus('all'); setRole('') }}
            className={`text-[13px] font-semibold ${muted} hover:text-gray-900 dark:hover:text-gray-100 px-1`}>
            Reset
          </button>
        )}
      </div>

      <div className={`${card} overflow-hidden`}>
        {loading && users.length === 0 ? (
          <div className="flex items-center justify-center py-20">
            <RefreshCw className="w-6 h-6 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
          </div>
        ) : filtered.length === 0 ? (
          <div className="py-16 text-center">
            <p className="text-[14px] font-semibold text-gray-800 dark:text-gray-100">No users match</p>
            {filtersOn && (
              <button onClick={() => { setSearch(''); setStatus('all'); setRole('') }}
                className="mt-2 text-[13px] font-semibold text-[#1a3a2a] dark:text-emerald-300 hover:underline">Reset filters</button>
            )}
          </div>
        ) : (
          <>
            {/* Computers: a table; the whole row opens the details */}
            <table className="hidden md:table w-full text-[13px]">
              <thead>
                <tr className="bg-gray-50 dark:bg-white/[0.03] border-b border-gray-200 dark:border-white/10 text-left">
                  <th className={`px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wide ${muted}`}>User</th>
                  <th className={`px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wide ${muted}`}>Roles</th>
                  <th className={`px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wide ${muted}`}>Joined</th>
                  <th className={`px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wide ${muted}`}>Status</th>
                  <th className="w-10" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-white/5">
                {filtered.map((u) => (
                  <tr key={u.id} onClick={() => setOpenId(u.id)} tabIndex={0}
                    onKeyDown={(e) => { if (e.key === 'Enter') setOpenId(u.id) }}
                    className={`cursor-pointer hover:bg-gray-50 dark:hover:bg-white/[0.03] focus:outline-none focus-visible:bg-emerald-50/60 dark:focus-visible:bg-emerald-500/10 ${u.is_active ? '' : 'opacity-60'}`}>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <Avatar u={u} />
                        <div className="min-w-0">
                          <p className="font-semibold text-[13.5px] text-gray-900 dark:text-gray-100 truncate">
                            {u.name}{u.id === me?.id && <span className={`ml-1.5 text-[12px] font-normal ${muted}`}>(you)</span>}
                            {onlySimilar(search, [u.name, u.email, u.username]) && <span className="ml-1.5 align-middle"><SimilarBadge similar shape="tag" /></span>}
                          </p>
                          <p className={`flex items-center gap-1 text-[12px] ${muted} min-w-0`}>
                            {u.username && <span className="font-medium text-gray-600 dark:text-gray-300">@{u.username}</span>}
                            {u.username && <span aria-hidden="true">·</span>}
                            <span className="truncate">{u.email}</span>
                            {u.email_verified
                              ? <BadgeCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 flex-shrink-0" aria-label="Email verified" />
                              : <span className="text-amber-700 dark:text-amber-300 font-medium whitespace-nowrap">· unverified</span>}
                          </p>
                        </div>
                      </div>
                    </td>
                    <td className="px-4 py-3"><RoleChips u={u} labels={labels} /></td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span className="text-gray-800 dark:text-gray-200">{formatDate(u.created_at)}</span>
                      <span className={`block text-[11.5px] ${muted}`}>{ago(u.created_at)}</span>
                    </td>
                    <td className="px-4 py-3"><StatusPill u={u} /></td>
                    <td className="pr-3"><ChevronRight className="w-4 h-4 text-gray-300 dark:text-gray-600" /></td>
                  </tr>
                ))}
              </tbody>
            </table>

            {/* Phones */}
            <div className="md:hidden divide-y divide-gray-100 dark:divide-white/5">
              {filtered.map((u) => (
                <button key={u.id} onClick={() => setOpenId(u.id)}
                  className={`w-full text-left flex items-start gap-3 px-4 py-3 active:bg-gray-50 dark:active:bg-white/5 ${u.is_active ? '' : 'opacity-60'}`}>
                  <Avatar u={u} />
                  <span className="flex-1 min-w-0 space-y-1.5">
                    <span className="block">
                      <span className="block font-semibold text-[14px] text-gray-900 dark:text-gray-100 truncate">
                        {u.name}{u.id === me?.id && <span className={`ml-1.5 text-[12px] font-normal ${muted}`}>(you)</span>}
                      </span>
                      <span className={`block text-[12px] ${muted} truncate`}>{u.username ? `@${u.username} · ` : ''}{u.email}</span>
                    </span>
                    <span className="flex flex-wrap items-center gap-1.5">
                      {isWaiting(u) || !u.is_active ? <StatusPill u={u} /> : <RoleChips u={u} labels={labels} />}
                    </span>
                  </span>
                  <ChevronRight className="w-4 h-4 mt-2.5 text-gray-300 dark:text-gray-600 flex-shrink-0" />
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      <p className={`flex gap-2 text-[12px] ${muted} mt-3 px-1`}>
        <ShieldCheck className="w-4 h-4 flex-shrink-0" />
        Every new account has already confirmed its email with a code. Click a user to change their roles, details or status.
      </p>

      {open && (
        <UserPanel
          key={open.id}
          user={open}
          roles={roles}
          me={me}
          saving={savingId === open.id}
          onRoles={toggleRole}
          onActive={toggleActive}
          onSaved={replace}
          onClose={() => setOpenId(null)}
        />
      )}
    </div>
  )
}
