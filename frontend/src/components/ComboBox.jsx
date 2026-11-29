import { useId, useMemo, useRef, useState } from 'react'
import { ChevronDown, Plus, X } from 'lucide-react'

// A text box with a searchable list under it, for the "open" option lists
// (dealer, district, city, bank). The typed text is the value: pick an option,
// or type something new — it's added to the list for everyone when the
// customer is saved (the server does that). Text that matches an option apart
// from capitals / spaces snaps to the option's spelling when the box loses
// focus, so "jalgaon" is saved as "Jalgaon".

const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ').toLowerCase()

// Edit distance, for "Did you mean …?" on near-miss typing ("Jalgoan").
function distance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = up
    }
  }
  return prev[b.length]
}

function closeMatches(query, options) {
  const q = norm(query)
  const limit = Math.max(1, Math.floor(q.length / 4))
  return options
    .map((o) => {
      const v = norm(o)
      // Compare with the whole option and with its start (typing "Bhusaval" ≈ "Bhusawal").
      return { o, d: Math.min(distance(q, v), distance(q, v.slice(0, q.length))) }
    })
    .filter((x) => x.d <= limit)
    .sort((a, b) => a.d - b.d)
    .slice(0, 3)
    .map((x) => x.o)
}

export default function ComboBox({
  id,
  value,
  onChange,
  onPick,             // called with the option text when one is chosen from the list
  options,            // option texts (already filtered to what should be offered)
  required = false,
  placeholder = 'Type or pick…',
  emptyLabel,         // shown when blank, e.g. "None" for Bank Loan
  newHint = 'New — added to the list when you save',
  autoFocus = false,
  className = '',
}) {
  const listId = useId()
  const inputRef = useRef(null)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [dropUp, setDropUp] = useState(false)

  const text = value ?? ''
  const q = norm(text)
  const exact = options.find((o) => norm(o) === q)

  const { rows, suggestions } = useMemo(() => {
    if (!q) return { rows: options, suggestions: false }
    const hits = options.filter((o) => norm(o).includes(q))
    hits.sort((a, b) => Number(!norm(a).startsWith(q)) - Number(!norm(b).startsWith(q)))
    if (hits.length) return { rows: hits, suggestions: false }
    return { rows: closeMatches(text, options), suggestions: true }
  }, [q, text, options])

  // The "Add …" row comes last when the text isn't an option yet.
  const showAdd = Boolean(q) && !exact
  const count = rows.length + (showAdd ? 1 : 0)

  function openList() {
    // Open upwards when the box sits near the bottom of the scrolling form.
    const el = inputRef.current
    if (el) {
      const r = el.getBoundingClientRect()
      const box = el.closest('[data-scroll-container]')?.getBoundingClientRect()
      const bottom = box ? box.bottom : window.innerHeight
      const top = box ? box.top : 0
      setDropUp(bottom - r.bottom < 220 && r.top - top > bottom - r.bottom)
    }
    setOpen(true)
  }

  function choose(option) {
    onChange(option)
    onPick?.(option)
    setOpen(false)
    setActive(-1)
  }

  function onKeyDown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      if (!open) { openList(); return }
      if (!count) return
      const step = e.key === 'ArrowDown' ? 1 : -1
      setActive((i) => (i + step + count) % count)
    } else if (e.key === 'Enter' && open && active >= 0) {
      e.preventDefault() // don't submit the form
      if (active < rows.length) choose(rows[active])
      else setOpen(false) // "Add …": keep the typed text
    } else if (e.key === 'Escape' && open) {
      e.stopPropagation()
      setOpen(false)
    }
  }

  function onBlur() {
    setOpen(false)
    setActive(-1)
    if (exact && exact !== text) onChange(exact)
    else if (text !== text.trim().replace(/\s+/g, ' ')) onChange(text.trim().replace(/\s+/g, ' '))
  }

  return (
    <div className="relative">
      <input
        ref={inputRef}
        id={id}
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        autoFocus={autoFocus}
        required={required}
        value={text}
        placeholder={emptyLabel || placeholder}
        onChange={(e) => { onChange(e.target.value); setActive(-1); if (!open) openList() }}
        onFocus={openList}
        onClick={() => { if (!open) openList() }}
        onBlur={onBlur}
        onKeyDown={onKeyDown}
        className={`${className} pr-14`}
      />
      <div className="absolute inset-y-0 right-2 flex items-center gap-0.5">
        {text && !required && (
          <button
            type="button"
            tabIndex={-1}
            aria-label="Clear"
            title={emptyLabel ? `Clear (${emptyLabel})` : 'Clear'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => { onChange(''); inputRef.current?.focus() }}
            className="p-1 rounded text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        )}
        <button
          type="button"
          tabIndex={-1}
          aria-label="Show options"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => { if (open) setOpen(false); else { inputRef.current?.focus(); openList() } }}
          className="p-1 rounded text-gray-400 hover:text-gray-600 dark:text-gray-500 dark:hover:text-gray-300"
        >
          <ChevronDown className={`w-4 h-4 transition-transform ${open ? 'rotate-180' : ''}`} />
        </button>
      </div>

      {open && count > 0 && (
        <ul
          id={listId}
          role="listbox"
          // Keep focus in the input while clicking the list.
          onMouseDown={(e) => e.preventDefault()}
          className={`absolute z-20 left-0 right-0 max-h-56 overflow-y-auto rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#1c2822] shadow-lg py-1 text-sm ${
            dropUp ? 'bottom-full mb-1' : 'top-full mt-1'
          }`}
        >
          {suggestions && rows.length > 0 && (
            <li className="px-3 pt-1 pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500">
              Did you mean
            </li>
          )}
          {rows.map((o, i) => (
            <li
              key={o}
              role="option"
              aria-selected={i === active}
              onClick={() => choose(o)}
              onMouseEnter={() => setActive(i)}
              className={`px-3 py-2 cursor-pointer ${
                i === active ? 'bg-[#1a3a2a]/10 dark:bg-emerald-500/15' : ''
              } ${o === exact ? 'font-semibold text-[#1a3a2a] dark:text-emerald-400' : 'text-gray-800 dark:text-gray-100'}`}
            >
              {o}
            </li>
          ))}
          {showAdd && (
            <li
              role="option"
              aria-selected={active === rows.length}
              onClick={() => setOpen(false)}
              onMouseEnter={() => setActive(rows.length)}
              className={`flex items-center gap-1.5 px-3 py-2 cursor-pointer border-t border-gray-100 dark:border-white/10 text-[#1a3a2a] dark:text-emerald-400 ${
                active === rows.length ? 'bg-[#1a3a2a]/10 dark:bg-emerald-500/15' : ''
              }`}
            >
              <Plus className="w-3.5 h-3.5 flex-shrink-0" />
              <span className="truncate">Add “{text.trim()}”</span>
            </li>
          )}
        </ul>
      )}

      {showAdd && !open && (
        <p className="mt-1 text-[11px] text-emerald-700 dark:text-emerald-400">{newHint}</p>
      )}
    </div>
  )
}
