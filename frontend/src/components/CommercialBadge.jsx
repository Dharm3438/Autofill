// "Commercial", beside the name: the same person may be a customer twice, once
// Residential and once Commercial, with the same consumer no and mobile.
// Residential (or no type) shows nothing.

const SHAPE = {
  pill: 'text-[11px] font-medium px-2 py-0.5 rounded-full', // Customers page
  tag: 'text-[10.5px] font-semibold px-1.5 py-px rounded', // lists
}

export default function CommercialBadge({ type, shape = 'tag' }) {
  if (type !== 'Commercial') return null
  return (
    <span
      title="Commercial installation"
      className={`inline-flex items-center flex-shrink-0 border whitespace-nowrap bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-500/10 dark:text-violet-300 dark:border-violet-500/30 ${SHAPE[shape]}`}
    >
      Commercial
    </span>
  )
}
