import { User2, Zap, MapPin, FileText } from 'lucide-react'

// Customer form fields, shared by the customer form (CustomerModal) and the
// Missing Required Fields popup, so a field looks and saves the same in both.
//
// Field `kind`s and how the form value is sent to the API:
//   (none)  text, sent as typed ('' clears it)
//   money   whole rupees            → integer
//   kw      kilowatts               → number
//   count   whole number            → integer
//   date    <input type="date">     → "YYYY-MM-DD"
//   check   tick box                → true / false
// Option lists come from the catalog (`catalog: <list type>`):
//   type 'select'  equipment — pick only; admins add options from the
//                  Customers page ("Dropdown Lists")
//   type 'combo'   open lists (dealer, district, city, bank) — pick or type;
//                  a new value joins the list when the customer is saved
// `derived` fields are calculated by the server on save; the form only shows a
// preview and never sends them.
export const SECTIONS = [
  {
    title: 'Consumer Information',
    icon: User2,
    color: 'text-blue-600',
    bg: 'bg-blue-50',
    // Two per row, in this order.
    fields: [
      { key: 'CONSUMER_NAME',    label: 'Consumer Name',    required: true },
      { key: 'CONSUMER_NO',      label: 'Consumer No',      required: true },
      { key: 'CONSUMER_ADDRESS', label: 'Address',          required: true, span: 2 },
      {
        key: 'PIN_CODE', label: 'Pin Code', required: true, hint: '6 digits',
        input: { inputMode: 'numeric', maxLength: 6, pattern: '[1-9][0-9]{5}', title: 'A 6-digit pin code' },
      },
      { key: 'SANCTIONED_CAPACITY', label: 'Sanctioned Capacity (kW)', kind: 'kw' },
      { key: 'CONSUMER_PHONE',   label: 'Phone',            required: true, type: 'tel', hint: '10-digit mobile number' },
      { key: 'CONSUMER_AADHAR',  label: 'Aadhaar Number',   required: true, hint: '12 digits' },
      { key: 'CONSUMER_EMAIL',   label: 'Email',            type: 'email' },
      { key: 'DEALER_NAME',      label: 'Dealer Name',      required: true, type: 'combo', catalog: 'dealer' },
      { key: 'CONSUMER_APP_NO',     label: 'Application No' },
      { key: 'CONSUMER_APP_DATE',   label: 'Application Date', kind: 'date' },
      { key: 'SUBSIDY_APP_NO',      label: 'Subsidy Portal Application No' },
      { key: 'SUBSIDY_APP_DATE',    label: 'Subsidy Portal Application Date', kind: 'date' },
      {
        key: 'BANK_LOAN', label: 'Bank Loan', type: 'combo', catalog: 'bank', emptyLabel: 'None',
        hint: 'Leave as None if there’s no bank loan',
      },
      { key: 'NAME_CHANGE', label: 'Name Change', kind: 'check', hint: 'Tick if the consumer’s name has changed' },
    ],
  },
  {
    title: 'Solar System',
    icon: Zap,
    color: 'text-amber-600',
    bg: 'bg-amber-50',
    // Two per row, in this order.
    fields: [
      { key: 'INVERTER_MAKE', label: 'Inverter Make', type: 'select', required: true, catalog: 'inverter_make' },
      {
        key: 'INVERTER_CAPACITY', label: 'Inverter Capacity', type: 'select', kind: 'kw', required: true,
        catalog: 'inverter_capacity',
      },
      { key: 'PANEL_COMPANY', label: 'Panel Company', type: 'select', required: true, catalog: 'panel_company' },
      {
        key: 'PANEL_WATT', label: 'Panel Watt', type: 'select', kind: 'count', required: true,
        catalog: 'panel_watt', unit: ' W',
      },
      { key: 'NO_OF_PANEL',          label: 'No of Panels', kind: 'count', required: true },
      { key: 'TOTAL_PANEL_CAPACITY', label: 'Total Panel Capacity (W)', derived: true },
      { key: 'INVERTER_GUARANTEE',   label: 'Inverter Guarantee', derived: true },
      { key: 'PANEL_GUARANTEE',      label: 'Panel Guarantee', derived: true },
      { key: 'SOLAR_CAPACITY', label: 'Solar Capacity (kW)', kind: 'kw', required: true },
      { key: 'INVERTER_SR_NO', label: 'Inverter Serial No', hint: 'Optional · comma-separated if more than one' },
    ],
  },
  {
    title: 'Installation',
    icon: MapPin,
    color: 'text-emerald-600',
    bg: 'bg-emerald-50',
    fields: [
      { key: 'INSTALLATION_DISTRICT',    label: 'District', type: 'combo', catalog: 'district' },
      // Offers the chosen district's cities (all cities when no district).
      { key: 'INSTALLATION_CITY',        label: 'City', type: 'combo', catalog: 'city' },
      { key: 'DISCOM_REGISTERED_OFFICE', label: 'DISCOM Registered Office', span: 2 },
      { key: 'SYSTEM_COST',              label: 'System Cost (₹)', kind: 'money', required: true },
    ],
  },
  {
    // Document users only (the backend also hides and ignores these fields for
    // other roles). Shown on edit, not create — the agreement cost is normally
    // asked for in the Missing Required Fields popup when generating documents.
    title: 'Documents',
    icon: FileText,
    color: 'text-sky-600',
    bg: 'bg-sky-50',
    documentsOnly: true,
    fields: [
      {
        key: 'AGREEMENT_SYSTEM_COST',
        label: 'Agreement System Cost (₹)',
        kind: 'money',
        hint: 'Printed on the Net-Metering Agreement',
      },
    ],
  },
]

export const ALL_FIELDS = SECTIONS.flatMap((s) => s.fields.map((f) => ({ ...f, documentsOnly: s.documentsOnly })))
export const EMPTY = ALL_FIELDS.reduce((acc, f) => ({ ...acc, [f.key]: f.kind === 'check' ? false : '' }), {})
export const NUMERIC = { money: true, kw: true, count: true }

// A saved customer → form values (strings, or booleans for tick boxes).
export function toForm(customer) {
  const form = { ...EMPTY }
  for (const f of ALL_FIELDS) {
    const v = customer?.[f.key]
    form[f.key] = f.kind === 'check' ? v === true : v == null ? '' : String(v)
  }
  return form
}

// <input type="number"> attributes per kind.
export const NUMBER_INPUT = {
  money: { min: 0, step: 1, inputMode: 'numeric' },
  kw:    { min: 0, step: 'any', inputMode: 'decimal' },
  count: { min: 1, step: 1, inputMode: 'numeric' },
}

// Form strings → the typed values the API stores. Derived fields are left out.
export function toPayload(form, includeDocuments) {
  const payload = {}
  for (const f of ALL_FIELDS) {
    if (f.derived || (f.documentsOnly && !includeDocuments)) continue
    if (f.kind === 'check') { payload[f.key] = form[f.key] === true; continue }
    const v = String(form[f.key] ?? '').trim()
    payload[f.key] = NUMERIC[f.kind] ? (v === '' ? null : Number(v)) : v
  }
  return payload
}


// Dropdown options from the catalog. Capacity / watt items are text
// ("3.3 kW", "540") but the customer stores the number, so the option value
// is the number and the label the catalog text. Hidden items aren't offered,
// but the customer's current value always is.
export function selectOptions(field, current, catalogValues) {
  if (!NUMERIC[field.kind]) {
    return catalogValues(field.catalog, { keep: current }).map(v => ({ value: v, label: v }))
  }
  const opts = catalogValues(field.catalog).map(v => ({
    value: String(parseFloat(v)),
    label: `${v}${field.unit || ''}`,
  }))
  if (current !== '' && current != null && !opts.some(o => o.value === String(parseFloat(current)))) {
    opts.push({ value: current, label: `${current}${field.kind === 'kw' ? ' kW' : field.unit || ''}` })
  }
  return opts
}

const same = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase()

// Options for an open-list (combo) field. Cities are narrowed to the chosen
// district's; the value the customer already has is always included.
export function comboOptions(field, form, items) {
  let list = (items[field.catalog] || []).filter((i) => i.active)
  if (field.catalog === 'city' && String(form.INSTALLATION_DISTRICT ?? '').trim()) {
    list = list.filter((i) => same(i.parent, form.INSTALLATION_DISTRICT))
  }
  const values = list.map((i) => i.value)
  const current = String(form[field.key] ?? '').trim()
  if (current && !values.some((v) => same(v, current))) {
    const saved = (items[field.catalog] || []).find((i) => same(i.value, current))
    if (saved) values.push(saved.value) // a hidden option this customer has
  }
  return values
}

// The district a city is listed under (null when unknown).
export function cityDistrict(city, items) {
  return (items.city || []).find((i) => same(i.value, city))?.parent || null
}

// Is this open-list value missing from its list (so saving will add it)?
export function isNewListValue(field, value, items) {
  const v = String(value ?? '').trim()
  return Boolean(v) && !(items[field.catalog] || []).some((i) => same(i.value, v))
}

export const FIELDS_BY_KEY = Object.fromEntries(ALL_FIELDS.map(f => [f.key, f]))
