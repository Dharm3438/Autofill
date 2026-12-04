// Stops numbers from changing by accident, on every page, modal and form.
//
// A browser changes an <input type="number"> when the cursor is in it and the
// mouse wheel turns over it, or when ↑/↓ is pressed. A scroll meant for the page
// could turn a System Cost of 1,50,000 into 1,49,998. These listeners sit on the
// whole document (capture phase), so they cover every number box the app ever
// renders — portals and modals included — with no per-field code.
//
// - Mouse wheel / trackpad scroll over a focused number box: the box loses focus
//   before the browser acts, so the value stays and the page scrolls as usual.
// - ↑ / ↓ in a number box: ignored (typed digits are untouched).

function numberInput(el) {
  return el instanceof HTMLInputElement && el.type === 'number' ? el : null
}

function onWheel(e) {
  const input = numberInput(e.target)
  if (input && document.activeElement === input) input.blur()
}

function onKeyDown(e) {
  if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && numberInput(e.target)) e.preventDefault()
}

let installed = false

export function installNumberInputGuard(doc = document) {
  if (installed) return
  installed = true
  // passive: the wheel listener never blocks scrolling.
  doc.addEventListener('wheel', onWheel, { capture: true, passive: true })
  doc.addEventListener('keydown', onKeyDown, { capture: true })
}
