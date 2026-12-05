// Work and payment dates: not in the future, not before EARLIEST_WORK_DAY —
// the same rule as the server (check_work_day in models/installation.py).

export const EARLIEST_WORK_DAY = '2020-01-01'

// The user's local calendar day, "YYYY-MM-DD" (toISOString() is UTC: in India
// it gives yesterday between midnight and 05:30).
export function localToday() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Why `value` is refused ('' = fine). A date unchanged from the saved one is
// always fine, so records saved before this rule can still be re-saved.
export function workDayProblem(value, saved = '') {
  if (!value || value === saved) return ''
  if (value > localToday()) return "the date can't be in the future"
  if (value < EARLIEST_WORK_DAY) return "the date can't be before 01-01-2020"
  return ''
}
