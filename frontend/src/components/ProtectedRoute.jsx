import { Navigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'
import { homePath } from '../utils/access'
import { ChooseUsername } from './AccountNotices'
import { ServerUnreachable } from './ServerStatus'
import PageLoading from './PageLoading'

// `perm` (string or any-of array) is optional: without it the route only needs
// a logged-in user. Users lacking the permission are sent to their own landing
// page. This is purely navigation — the API enforces access independently.
export default function ProtectedRoute({ perm, children }) {
  const { user, loading, unreachable, retry, retryQuietly, can } = useAuth()

  // While the server wakes up, /auth/me waits (with the "Connecting…" banner)
  // and this spinner stays; it never counts as "signed out".
  if (loading) return <PageLoading full />

  if (!user && unreachable) return <ServerUnreachable onRetry={retry} onAutoRetry={retryQuietly} />
  if (!user) return <Navigate to="/login" replace />
  // Older accounts pick a username once before anything else.
  if (!user.username) return <ChooseUsername />
  if (perm && !can(perm)) return <Navigate to={homePath(user)} replace />
  return children
}

export function HomeRedirect() {
  const { user, loading, unreachable, retry, retryQuietly } = useAuth()
  if (loading) return <PageLoading full />
  if (!user && unreachable) return <ServerUnreachable onRetry={retry} onAutoRetry={retryQuietly} />
  return <Navigate to={user ? homePath(user) : '/login'} replace />
}
