import { fmtINR } from '../../utils/format'
import { due, good, muted, strong } from './shared'

// "₹7,500" to give, or "Advance ₹900" when more was given than earned.
export function Balance({ value }) {
  if (value > 0) return <span className={`font-semibold ${due}`}>{fmtINR(value)}</span>
  return <span className={`font-semibold ${good}`}>{value < 0 ? `Advance ${fmtINR(-value)}` : 'Settled'}</span>
}

// Earned / Given / To give across the top of a list or an account.
export function Totals({ data }) {
  const cells = [
    ['Earned', fmtINR(data.earned), strong],
    ['Given', fmtINR(data.given), strong],
    [data.balance < 0 ? 'Advance' : 'To give', fmtINR(Math.abs(data.balance)), data.balance > 0 ? due : good],
  ]
  return (
    <div className="grid grid-cols-3 divide-x divide-gray-200 dark:divide-white/10 border-b border-gray-200 dark:border-white/10">
      {cells.map(([name, value, cls]) => (
        <div key={name} className="px-4 sm:px-5 py-3 min-w-0">
          <p className={muted}>{name}</p>
          <p className={`text-lg sm:text-2xl font-bold tabular-nums ${cls}`}>{value}</p>
        </div>
      ))}
    </div>
  )
}
