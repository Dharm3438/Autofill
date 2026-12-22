import { useCatalog } from '../context/CatalogContext'
import ComboBox from './ComboBox'
import AmountInput from './AmountInput'
import { NUMERIC, NUMBER_INPUT, selectOptions, comboOptions, cleanInput } from '../utils/customerFields'

const BASE =
  'w-full px-3 py-2 rounded-lg border bg-white dark:bg-white/5 text-sm text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/25 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50'

// One customer-form field (utils/customerFields.js) as an input, for windows
// that ask only for what is missing. `values` = the other fields typed so far.
export default function CustomerFieldInput({ field, id, value, onChange, values = {}, error, autoFocus, placeholder }) {
  const { values: catalogValues, items: catalogItems } = useCatalog()
  const cls = `${BASE} ${error ? 'border-red-400 dark:border-red-500' : 'border-gray-200 dark:border-white/10'}`
  if (field.type === 'combo') {
    return (
      <ComboBox
        id={id} autoFocus={autoFocus} value={value} onChange={onChange}
        options={comboOptions(field, values, catalogItems)} emptyLabel={field.emptyLabel} className={cls}
      />
    )
  }
  if (field.type === 'select') {
    return (
      <select id={id} autoFocus={autoFocus} value={value} onChange={(e) => onChange(e.target.value)}
        className={`${cls} appearance-none cursor-pointer`}>
        <option value="">Select…</option>
        {selectOptions(field, value, catalogValues).map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    )
  }
  if (field.kind === 'money') {
    return <AmountInput id={id} autoFocus={autoFocus} value={value} onChange={onChange} placeholder={placeholder} className={cls} />
  }
  return (
    <input
      id={id} autoFocus={autoFocus}
      type={field.kind === 'date' ? 'date' : NUMERIC[field.kind] ? 'number' : field.type || 'text'}
      {...(NUMBER_INPUT[field.kind] || {})}
      value={value} placeholder={placeholder}
      onChange={(e) => onChange(cleanInput(field.key, e.target.value))}
      className={cls}
    />
  )
}

// What was typed → the values to save, and an error per bad box. Blank boxes
// are left out (`required` says which of them are errors).
export function readFields(fields, values, required = () => true) {
  const data = {}
  const errors = {}
  for (const field of fields) {
    const v = String(values[field.key] ?? '').trim()
    if (!v) {
      if (required(field.key)) errors[field.key] = 'Required.'
    } else if (NUMERIC[field.kind]) {
      const n = Number(v)
      if (!Number.isFinite(n) || n <= 0) errors[field.key] = 'Enter a valid number.'
      else data[field.key] = n
    } else {
      data[field.key] = v
    }
  }
  return { data, errors }
}
