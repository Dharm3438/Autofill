// "Similar spelling": the row was found by a search only through a similar
// spelling of a typed word (the server marks it `similar`; exact matches are
// listed first). See backend/app/services/fuzzy_search.py.

const SHAPE = {
  pill: 'text-[11px] font-medium px-2 py-0.5 rounded-full', // Customers page
  tag: 'text-[10.5px] font-semibold px-1.5 py-px rounded', // Installations rows
}

// `similar` (when given) wins over `customer.similar`: pages that search in the
// browser work it out themselves (utils/search.js onlySimilar).
export default function SimilarBadge({ customer: c, similar, shape = 'pill' }) {
  if (!(similar ?? c?.similar)) return null
  return (
    <span
      title="Found by a similar spelling of your search, not the exact text"
      className={`inline-flex items-center flex-shrink-0 border whitespace-nowrap bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-500/10 dark:text-sky-300 dark:border-sky-500/30 ${SHAPE[shape]}`}
    >
      Similar spelling
    </span>
  )
}
