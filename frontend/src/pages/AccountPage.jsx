import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { ArrowLeft, BadgeCheck, KeyRound, LogOut, Mail, TriangleAlert, UserRound } from 'lucide-react'
import toast from 'react-hot-toast'
import { useAuth } from '../context/AuthContext'
import { changePassword, confirmEmailChange, logoutAll, setName, setUsername, startEmailChange } from '../api/auth'
import { homePath, ROLE_NAMES } from '../utils/access'
import { apiError, passwordProblem, suggestEmail, usernameProblem } from '../utils/authForm'
import { CodeInput, PasswordInput, TextButton } from '../components/AuthUI'
import { useCooldown } from '../utils/useCooldown'
import { useConfirm } from '../utils/useConfirm'
import Layout from '../components/Layout'

// The signed-in person's own account: name, username, email, password, and
// signing out everywhere. Inside the app's menu for anyone with a role; on its
// own (with a Back link) for a new account still waiting for access.

const muted = 'text-gray-500 dark:text-gray-400'
const field = 'w-full h-10 px-3 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#0e1512] text-[14px] text-gray-800 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50 disabled:opacity-60'
const primary = 'inline-flex items-center justify-center h-9 px-4 rounded-lg text-[13px] font-semibold text-white bg-[#1a3a2a] hover:bg-[#2d5a3d] dark:bg-emerald-600 dark:hover:bg-emerald-500 transition-colors disabled:opacity-50 disabled:cursor-not-allowed'
const secondary = 'inline-flex items-center justify-center h-9 px-3.5 rounded-lg text-[13px] font-semibold border border-gray-200 dark:border-white/10 text-gray-800 dark:text-gray-100 hover:bg-gray-50 dark:hover:bg-white/5 transition-colors disabled:opacity-50'

// A settings row: what it is on the left, the form on the right (stacked on phones).
function Section({ icon, title, description, children, tone }) {
  const Icon = icon
  return (
    <section className={`bg-white dark:bg-[#16201b] rounded-xl border ${tone === 'danger'
      ? 'border-red-200 dark:border-red-400/25' : 'border-gray-200 dark:border-white/10'}`}>
      <div className="grid md:grid-cols-[15rem_minmax(0,1fr)] gap-x-8 gap-y-4 p-5">
        <div>
          <h2 className="flex items-center gap-2 text-[14px] font-semibold text-gray-900 dark:text-gray-100">
            <Icon className={`w-4 h-4 ${tone === 'danger' ? 'text-red-600 dark:text-red-400' : 'text-[#1a3a2a] dark:text-emerald-400'}`} />
            {title}
          </h2>
          {description && <p className={`mt-1 text-[12.5px] leading-relaxed ${muted}`}>{description}</p>}
        </div>
        <div className="min-w-0 md:max-w-md">{children}</div>
      </div>
    </section>
  )
}

function Label({ children, hint, htmlFor }) {
  return (
    <div className="mb-1">
      <label htmlFor={htmlFor} className="block text-[12.5px] font-medium text-gray-700 dark:text-gray-300">{children}</label>
      {hint && <p className={`text-[12px] ${muted}`}>{hint}</p>}
    </div>
  )
}

function Password({ id, value, onChange, autoComplete }) {
  return (
    <div className="relative">
      <PasswordInput id={id} value={value} onChange={onChange} autoComplete={autoComplete} className={`${field} pr-11`} />
    </div>
  )
}

function ProfileSection() {
  const { user, setUser } = useAuth()
  const [name, setNameValue] = useState(user?.name || '')
  const [username, setUsernameValue] = useState(user?.username || '')
  const [loading, setLoading] = useState(false)
  const cleanName = name.trim().replace(/\s+/g, ' ')
  const nameChanged = cleanName !== (user?.name || '')
  const usernameChanged = username.trim() !== (user?.username || '')

  async function save(e) {
    e.preventDefault()
    if (nameChanged && cleanName.length < 2) return toast.error('Name must be at least 2 characters')
    if (usernameChanged) {
      const problem = usernameProblem(username)
      if (problem) return toast.error(problem)
    }
    setLoading(true)
    try {
      let latest = null
      if (nameChanged) latest = (await setName(cleanName)).data.data
      if (usernameChanged) latest = (await setUsername(username.trim())).data.data
      if (latest) {
        setUser(latest)
        setNameValue(latest.name || '')
        setUsernameValue(latest.username || '')
      }
      toast.success(nameChanged && usernameChanged ? 'Name and username saved' : nameChanged ? 'Name saved' : 'Username saved')
    } catch (err) {
      toast.error(apiError(err, "Couldn't save your profile"))
    } finally {
      setLoading(false)
    }
  }

  return (
    <Section icon={UserRound} title="Profile" description="How you appear to your team and how you sign in.">
      <form onSubmit={save} className="space-y-4">
        <div>
          <Label htmlFor="acc-name" hint="Shown on the Activity page and on everything you added. Changing it updates all of it.">Name</Label>
          <input id="acc-name" type="text" value={name} onChange={(e) => setNameValue(e.target.value)}
            autoComplete="name" maxLength={100} className={field} />
        </div>
        <div>
          <Label htmlFor="acc-username" hint="You can sign in with this or your email.">Username</Label>
          <div className="relative">
            <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[14px] text-gray-400 pointer-events-none">@</span>
            <input id="acc-username" type="text" value={username}
              onChange={(e) => setUsernameValue(e.target.value.toLowerCase().replace(/\s/g, ''))}
              autoComplete="username" autoCapitalize="none" spellCheck={false} className={`${field} pl-7`} />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button type="submit" disabled={loading || !(nameChanged || usernameChanged)} className={primary}>
            {loading ? 'Saving…' : 'Save changes'}
          </button>
          {(nameChanged || usernameChanged) && !loading && (
            <button type="button" onClick={() => { setNameValue(user?.name || ''); setUsernameValue(user?.username || '') }}
              className={`h-9 px-3 text-[13px] font-medium ${muted} hover:text-gray-900 dark:hover:text-gray-100`}>
              Undo
            </button>
          )}
        </div>
      </form>
    </Section>
  )
}

function EmailSection() {
  const { user, setUser } = useAuth()
  const [step, setStep] = useState('idle') // idle | form | code
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [loading, setLoading] = useState(false)
  const [cooldown, startCooldown] = useCooldown()
  const suggestion = step === 'form' ? suggestEmail(email) : null

  function open(prefill) {
    setEmail(prefill)
    setPassword('')
    setCode('')
    setStep('form')
  }

  async function send(e) {
    e?.preventDefault()
    setLoading(true)
    try {
      const res = await startEmailChange(email.trim(), password)
      toast.success(res.data.message)
      startCooldown()
      setCode('')
      setStep('code')
    } catch (err) {
      toast.error(apiError(err, "Couldn't send the code"))
    } finally {
      setLoading(false)
    }
  }

  async function confirm(e) {
    e.preventDefault()
    setLoading(true)
    try {
      const res = await confirmEmailChange(code)
      setUser(res.data.data)
      toast.success('Email verified')
      setStep('idle')
    } catch (err) {
      toast.error(apiError(err, 'That code is incorrect'))
      setCode('')
    } finally {
      setLoading(false)
    }
  }

  return (
    <Section icon={Mail} title="Email"
      description="Sign-in codes and password resets are sent here. A new address counts only after you enter the code we email to it.">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-gray-200 dark:border-white/10 px-3 py-2.5">
        <span className="flex-1 min-w-[10rem] text-[14px] font-medium text-gray-900 dark:text-gray-100 break-all">{user?.email}</span>
        {user?.email_verified ? (
          <span className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[12px] font-semibold ring-1 ring-inset text-emerald-800 bg-emerald-50 ring-emerald-200 dark:text-emerald-200 dark:bg-emerald-500/10 dark:ring-emerald-400/25">
            <BadgeCheck className="w-3.5 h-3.5" /> Verified
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 h-6 px-2 rounded-md text-[12px] font-semibold ring-1 ring-inset text-amber-800 bg-amber-50 ring-amber-200 dark:text-amber-200 dark:bg-amber-500/10 dark:ring-amber-400/25">
            <TriangleAlert className="w-3.5 h-3.5" /> Not verified
          </span>
        )}
      </div>

      {step === 'idle' && (
        <div className="flex flex-wrap gap-2 mt-3">
          {!user?.email_verified && (
            <button type="button" onClick={() => open(user.email)} className={primary}>Verify this email</button>
          )}
          <button type="button" onClick={() => open('')} className={secondary}>Change email</button>
        </div>
      )}

      {step === 'form' && (
        <form onSubmit={send} className="space-y-4 mt-4">
          <div>
            <Label htmlFor="acc-email">{email === user?.email ? 'Email to verify' : 'New email address'}</Label>
            <input id="acc-email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)}
              autoFocus autoComplete="email" autoCapitalize="none" spellCheck={false} className={field} />
            {suggestion && (
              <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-300">
                Did you mean <TextButton onClick={() => setEmail(suggestion)}>{suggestion}</TextButton>?
              </p>
            )}
          </div>
          <div>
            <Label htmlFor="acc-email-pw" hint="So nobody else can change it on an unlocked device.">Your password</Label>
            <Password id="acc-email-pw" value={password} onChange={setPassword} />
          </div>
          <div className="flex items-center gap-2">
            <button type="submit" disabled={loading} className={primary}>{loading ? 'Sending…' : 'Send code'}</button>
            <button type="button" onClick={() => setStep('idle')} className={`h-9 px-3 text-[13px] font-medium ${muted} hover:text-gray-900 dark:hover:text-gray-100`}>Cancel</button>
          </div>
        </form>
      )}

      {step === 'code' && (
        <form onSubmit={confirm} className="space-y-3 mt-4">
          <p className="text-[13px] text-gray-600 dark:text-gray-300">
            Enter the 6-digit code sent to <strong className="break-all text-gray-900 dark:text-gray-100">{email.trim().toLowerCase()}</strong>.
            Your email changes only after this step.
          </p>
          <CodeInput value={code} onChange={setCode} />
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" disabled={loading || code.length !== 6} className={primary}>{loading ? 'Checking…' : 'Confirm'}</button>
            <button type="button" onClick={() => send()} disabled={loading || cooldown > 0} className={secondary}>
              {cooldown > 0 ? `Resend in ${cooldown}s` : 'Resend code'}
            </button>
            <button type="button" onClick={() => setStep('idle')} className={`h-9 px-3 text-[13px] font-medium ${muted} hover:text-gray-900 dark:hover:text-gray-100`}>Cancel</button>
          </div>
        </form>
      )}
    </Section>
  )
}

function PasswordSection() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [loading, setLoading] = useState(false)
  const tooShort = next && passwordProblem(next)
  const mismatch = again && next !== again

  async function save(e) {
    e.preventDefault()
    const problem = passwordProblem(next) || (next !== again ? "The new passwords don't match" : null)
    if (problem) return toast.error(problem)
    setLoading(true)
    try {
      const res = await changePassword(current, next)
      toast.success(res.data.message)
      setCurrent('')
      setNext('')
      setAgain('')
    } catch (err) {
      toast.error(apiError(err, "Couldn't change the password"))
    } finally {
      setLoading(false)
    }
  }

  return (
    <Section icon={KeyRound} title="Password" description="At least 8 characters. Changing it signs you out on your other devices.">
      <form onSubmit={save} className="space-y-4">
        <div>
          <Label htmlFor="acc-pw-current">Current password</Label>
          <Password id="acc-pw-current" value={current} onChange={setCurrent} autoComplete="current-password" />
        </div>
        <div>
          <Label htmlFor="acc-pw-new">New password</Label>
          <Password id="acc-pw-new" value={next} onChange={setNext} autoComplete="new-password" />
          {tooShort && <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-300">{tooShort}</p>}
        </div>
        <div>
          <Label htmlFor="acc-pw-again">Confirm new password</Label>
          <Password id="acc-pw-again" value={again} onChange={setAgain} autoComplete="new-password" />
          {mismatch && <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-300">The new passwords don&apos;t match yet</p>}
        </div>
        <button type="submit" disabled={loading || !current || !next || !again} className={primary}>
          {loading ? 'Please wait…' : 'Change password'}
        </button>
      </form>
    </Section>
  )
}

function AccountContent({ standalone }) {
  const { user, setUser } = useAuth()
  const navigate = useNavigate()
  const [confirm, dialog] = useConfirm()
  const roles = (user?.roles || []).map((r) => ROLE_NAMES[r] || r)

  async function signOutEverywhere() {
    const ok = await confirm({
      title: 'Sign out on every device?', tone: 'danger', confirmLabel: 'Sign out everywhere',
      body: 'Every phone and computer signed in to your account is signed out, including this one. You sign in again with your password.',
    })
    if (!ok) return
    try {
      await logoutAll()
    } catch (err) {
      toast.error(apiError(err, "Couldn't sign out other devices"))
      return
    }
    setUser(null)
    navigate('/login', { replace: true })
    toast.success('Signed out on all devices')
  }

  return (
    <div className="px-4 sm:px-6 lg:px-8 py-4 sm:py-5 max-w-5xl">
      {standalone && (
        <button onClick={() => navigate(homePath(user))}
          className="inline-flex items-center gap-1.5 mb-3 text-[13px] font-semibold text-[#1a3a2a] dark:text-emerald-400 hover:underline">
          <ArrowLeft className="w-4 h-4" /> Back
        </button>
      )}
      <div className="flex items-baseline gap-3 flex-wrap mb-4">
        <h1 className="text-[22px] font-bold tracking-tight text-gray-900 dark:text-gray-100">Account</h1>
        <p className={`text-[13px] ${muted}`}>Your sign-in details</p>
      </div>

      {/* Who is signed in */}
      <div className="flex items-center gap-4 mb-4 px-5 py-4 rounded-xl bg-[#1a3a2a] dark:bg-[#13241b] text-white">
        <span className="w-12 h-12 rounded-full bg-white/15 flex items-center justify-center text-[20px] font-bold flex-shrink-0">
          {(user?.name || '?').slice(0, 1).toUpperCase()}
        </span>
        <div className="flex-1 min-w-0">
          <p className="text-[17px] font-bold truncate">{user?.name}</p>
          <p className="text-[13px] text-white/70 truncate">
            {user?.username ? `@${user.username} · ` : ''}{user?.email}
          </p>
        </div>
        <div className="hidden sm:flex flex-wrap justify-end gap-1.5 max-w-[50%]">
          {roles.length ? roles.map((r) => (
            <span key={r} className="h-6 px-2 inline-flex items-center rounded-md text-[12px] font-semibold bg-white/12 ring-1 ring-inset ring-white/20">{r}</span>
          )) : (
            <span className="h-6 px-2 inline-flex items-center rounded-md text-[12px] font-semibold bg-amber-400/20 text-amber-100 ring-1 ring-inset ring-amber-300/30">Waiting for access</span>
          )}
        </div>
      </div>

      <div className="space-y-4">
        <ProfileSection />
        <EmailSection />
        <PasswordSection />
        <Section icon={LogOut} title="Sign out everywhere" tone="danger"
          description="Lost a phone or signed in on a shared computer? Sign out on every device at once.">
          <button onClick={signOutEverywhere}
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-lg border border-red-200 dark:border-red-400/30 text-[13px] font-semibold text-red-700 dark:text-red-300 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors">
            <LogOut className="w-4 h-4" /> Sign out on all devices
          </button>
        </Section>
      </div>
      {dialog}
    </div>
  )
}

export default function AccountPage() {
  const { user } = useAuth()
  // A new account with no role has no menu to show (see the Welcome page).
  if (!user?.roles?.length) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-[#0e1512]">
        <div className="mx-auto max-w-5xl"><AccountContent standalone /></div>
      </div>
    )
  }
  return <Layout><AccountContent /></Layout>
}
