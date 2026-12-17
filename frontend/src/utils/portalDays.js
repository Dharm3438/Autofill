// Days since the subsidy portal application date (SUBSIDY_APP_DATE), counted
// to today's local (India) date. The target is to finish within 45 days of it.
// Shown on Customers, Installations and Today; the counter never stops for now.

export const PORTAL_TARGET_DAYS = 45
export const PORTAL_WARN_DAYS = 30

export function portalDays(iso) {
  if (!iso) return null
  const [y, m, d] = String(iso).slice(0, 10).split('-').map(Number)
  if (!y || !m || !d) return null
  const now = new Date()
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  return Math.round((today - Date.UTC(y, m - 1, d)) / 86400000)
}

// green up to 30 days, amber 31–45, red over 45, grey without a portal date
export function portalDaysTone(n) {
  if (n == null) return 'none'
  if (n > PORTAL_TARGET_DAYS) return 'bad'
  if (n > PORTAL_WARN_DAYS) return 'warn'
  return 'ok'
}

export const daysLabel = (n) => `${n} ${n === 1 ? 'day' : 'days'}`
