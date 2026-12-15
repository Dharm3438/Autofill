import { Fragment, useEffect, useId, useMemo, useRef, useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import { fuzzyMatches, searchWords } from '../utils/search'

// A searchable pick-list for long option lists (dealer, district, city, bank).
// Typing only filters the list: the value must be one of the options. Only an
// admin adds options (Dropdown Lists screen), and the server refuses anything
// else. Text that matches an option apart from capitals / spaces snaps to the
// option's spelling when the box loses focus ("jalgaon" → "Jalgaon"); any other
// text goes back to the last chosen value (or the value the customer already
// had, which old data may hold even if it isn't an option).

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
  const words = searchWords(query)
  return options
    .map((o) => {
      const v = norm(o)
      // Compare with the whole option and with its start (typing "Bhusaval" ≈ "Bhusawal").
      const d = Math.min(distance(q, v), distance(q, v.slice(0, q.length)))
      // The app-wide fuzzy rule too (utils/search.js): "Sambhajinagr", "Paatil".
      const fuzzy = words.length > 0 && words.every((w) => fuzzyMatches(w, o))
      return { o, d: d <= limit ? d : fuzzy ? limit + 1 : Infinity }
    })
    .filter((x) => x.d !== Infinity)
    .sort((a, b) => a.d - b.d)
    .slice(0, 5)
    .map((x) => x.o)
}

export default function ComboBox({
  id,
  value,
  onChange,
  onPick,             // called with the option text when one is chosen from the list
  options,            // option texts (already filtered to what should be offered)
  required = false,
  placeholder = 'Search or pick…',
  emptyLabel,         // shown when blank, e.g. "None" for Bank Loan
  autoFocus = false,
  className = '',
}) {
  const listId = useId()
  const inputRef = useRef(null)
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)
  const [dropUp, setDropUp] = useState(false)

  const text = value ?? ''
  // The last accepted value: what the box goes back to when the typed text
  // isn't an option. Starts as the value it was opened with.
  const committedRef = useRef(text)
  // A value set from outside while the box isn't being typed in (e.g. picking
  // a city fills the district) is accepted as-is.
  useEffect(() => {
    if (inputRef.current !== document.activeElement) committedRef.current = text
  }, [text])
  const q = norm(text)
  const exact = options.find((o) => norm(o) === q)

  // Options containing the text first, then similar spellings (the same rule
  // as every search box: a similar spelling shows even when something matches
  // exactly). `similarFrom` = where the similar ones start.
  const { rows, similarFrom } = useMemo(() => {
    if (!q) return { rows: options, similarFrom: -1 }
    const hits = options.filter((o) => norm(o).includes(q))
    hits.sort((a, b) => Number(!norm(a).startsWith(q)) - Number(!norm(b).startsWith(q)))
    const similar = closeMatches(text, options.filter((o) => !hits.includes(o)))
    return { rows: hits.concat(similar), similarFrom: similar.length ? hits.length : -1 }
  }, [q, text, options])
  const exactHits = similarFrom === -1 ? rows.length : similarFrom

  // Typed text that isn't an option (and isn't the value the box started with).
  const unknown = Boolean(q) && !exact && norm(committedRef.current) !== q
  const count = rows.length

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
    committedRef.current = option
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
    } else if (e.key === 'Enter') {
      // Never submit the form from here: Enter picks the highlighted option
      // (or the only / exact match) and otherwise does nothing.
      e.preventDefault()
      if (open && active >= 0 && active < rows.length) choose(rows[active])
      else if (exact) choose(exact)
      else if (open && q && exactHits === 1) choose(rows[0])
    } else if (e.key === 'Escape' && open) {
      e.stopPropagation()
      setOpen(false)
    }
  }

  function onBlur() {
    setOpen(false)
    setActive(-1)
    if (!q) {
      committedRef.current = ''
      if (text !== '') onChange('')
    } else if (exact) {
      committedRef.current = exact
      if (exact !== text) onChange(exact)
    } else if (text !== committedRef.current) {
      onChange(committedRef.current) // not an option: back to the last accepted value
    }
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
            onClick={() => { committedRef.current = ''; onChange(''); inputRef.current?.focus() }}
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
          {rows.map((o, i) => (
            <Fragment key={o}>
            {i === similarFrom && (
              <li className={`px-3 pt-1 pb-0.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400 dark:text-gray-500 ${i > 0 ? 'mt-1 border-t border-gray-100 dark:border-white/10' : ''}`}>
                {i === 0 ? 'Did you mean' : 'Similar spelling'}
              </li>
            )}
            <li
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
            </Fragment>
          ))}
        </ul>
      )}

      {unknown && open && (
        <p className={`absolute z-20 left-0 right-0 px-3 py-2 rounded-lg border border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-[#2a2416] text-[11px] text-amber-700 dark:text-amber-300 shadow ${
          dropUp ? 'bottom-full mb-1' : 'top-full mt-1'
        } ${count > 0 ? 'hidden' : ''}`}>
          Not in the list. Pick an option — an admin can add a missing one.
        </p>
      )}
    </div>
  )
}
