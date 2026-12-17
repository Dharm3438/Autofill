import { portalDays, portalDaysTone, daysLabel, PORTAL_TARGET_DAYS } from '../utils/portalDays'

const TONE = {
  ok: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/20',
  warn: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/20',
  bad: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-500/10 dark:text-red-300 dark:border-red-500/20',
  none: 'bg-gray-50 text-gray-500 border-gray-200 dark:bg-white/5 dark:text-gray-400 dark:border-white/10',
}

// "32 days" since the portal application date (or "Not on portal").
export default function PortalDays({ date, className = '' }) {
  const n = portalDays(date)
  const tone = portalDaysTone(n)
  return (
    <span
      title={n == null ? 'No subsidy portal application date' : `${daysLabel(n)} since the portal date (target ${PORTAL_TARGET_DAYS} days)`}
      className={`inline-flex items-center whitespace-nowrap text-[11px] font-semibold tabular-nums px-2 py-0.5 rounded-full border flex-shrink-0 ${TONE[tone]} ${className}`}
    >
      {n == null ? 'Not on portal' : daysLabel(n)}
    </span>
  )
}
