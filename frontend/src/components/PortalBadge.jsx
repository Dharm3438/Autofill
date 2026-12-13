import { CheckCircle2, AlertCircle } from 'lucide-react'
import { PORTAL_FILTER_LABEL } from '../utils/portal'

// The "In portal" / "Portal missing" badge (see utils/portal.js).

const STYLE = {
  found: 'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-500/10 dark:text-teal-300 dark:border-teal-500/30',
  missing: 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/30',
}
const SHAPE = {
  pill: 'text-[11px] font-medium px-2 py-0.5 rounded-full', // Customers page, next to On hold
  tag: 'text-[10.5px] font-semibold px-1.5 py-px rounded', // Installations rows, next to New / Old
}

export default function PortalBadge({ customer: c, shape = 'pill' }) {
  const found = Boolean(c.portal_found)
  const key = found ? 'found' : 'missing'
  const Icon = found ? CheckCircle2 : AlertCircle
  return (
    <span
      title={found
        ? 'Consumer number is on the portal application list'
        : 'Consumer number is not on the portal application list'}
      className={`inline-flex items-center gap-1 flex-shrink-0 border whitespace-nowrap ${SHAPE[shape]} ${STYLE[key]}`}
    >
      <Icon className="w-3 h-3" />
      {PORTAL_FILTER_LABEL[key]}
    </span>
  )
}
