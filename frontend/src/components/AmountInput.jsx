import { forwardRef, useLayoutEffect, useRef } from 'react'

// A rupee box that shows Indian commas while you type ("1,50,000"), so the
// amount is easy to read. The value going in and out is the plain digits
// ("150000", or "-5000" with allowNegative), exactly what the box held before,
// so callers keep their state and save code as they were.

// "150000" → "1,50,000"; "-5000" → "-5,000"; "" stays "".
function groupRupees(raw) {
  const text = String(raw ?? '')
  const negative = text.startsWith('-')
  const digits = text.split('.')[0].replace(/\D/g, '').replace(/^0+(?=\d)/, '')
  if (!digits) return negative ? '-' : ''
  const last3 = digits.slice(-3)
  const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',')
  return (negative ? '-' : '') + (rest ? `${rest},${last3}` : last3)
}

// What the user typed → plain digits (keeps a leading "-" when allowed).
function rupeeDigits(text, { allowNegative = false, maxDigits = 9 } = {}) {
  const s = String(text ?? '')
  const negative = allowNegative && s.trimStart().startsWith('-')
  const digits = s.split('.')[0].replace(/\D/g, '').replace(/^0+(?=\d)/, '').slice(0, maxDigits)
  return (negative ? '-' : '') + digits
}

const AmountInput = forwardRef(function AmountInput(
  { value, onChange, allowNegative = false, maxDigits = 9, ...rest },
  outerRef,
) {
  const inner = useRef(null)
  // Digits (and "-") left of the caret after the last edit, to put it back
  // in the same place once the commas move.
  const caret = useRef(null)

  const setRef = (el) => {
    inner.current = el
    if (typeof outerRef === 'function') outerRef(el)
    else if (outerRef) outerRef.current = el
  }

  const shown = groupRupees(value)

  useLayoutEffect(() => {
    const el = inner.current
    if (caret.current == null || !el || document.activeElement !== el) return
    let want = caret.current
    caret.current = null
    let pos = 0
    while (pos < shown.length && want > 0) {
      if (shown[pos] !== ',') want--
      pos++
    }
    el.setSelectionRange(pos, pos)
  }, [shown])

  const handleChange = (e) => {
    const typed = e.target.value
    const before = typed.slice(0, e.target.selectionStart ?? typed.length)
    caret.current = before.replace(allowNegative ? /[^\d-]/g : /\D/g, '').length
    onChange(rupeeDigits(typed, { allowNegative, maxDigits }))
  }

  return (
    <input
      ref={setRef}
      type="text"
      inputMode="numeric"
      autoComplete="off"
      {...rest}
      value={shown}
      onChange={handleChange}
    />
  )
})

export default AmountInput
