// "Panel serial: … (from DCR)": the serial number a search found this customer
// by (`serial_matches`, from backend/app/services/serial_search.py).

const SHOWN = 2

export default function SerialMatch({ customer: c }) {
  const hits = c?.serial_matches || []
  if (!hits.length) return null
  const more = hits.length - SHOWN
  return (
    <span className="mt-0.5 flex flex-wrap items-center gap-1 text-[11.5px]">
      {hits.slice(0, SHOWN).map((m) => (
        <span
          key={`${m.kind}:${m.serial}`}
          className="inline-block max-w-full break-all px-1.5 py-px rounded border bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/30"
        >
          {m.kind === 'inverter' ? 'Inverter' : 'Panel'} serial: <span className="inline-block max-w-full font-semibold">{m.serial}</span>
          {m.source && ` (from ${m.source})`}
        </span>
      ))}
      {more > 0 && (
        <span className="text-gray-500 dark:text-gray-400" title={hits.slice(SHOWN).map((m) => m.serial).join(', ')}>+{more} more</span>
      )}
    </span>
  )
}
