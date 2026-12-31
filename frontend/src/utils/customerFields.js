import { User2, Zap, MapPin, FileText, StickyNote } from 'lucide-react'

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
//   type 'select' + `options` — a fixed list (no catalog), e.g. Residential / Commercial
//   type 'combo'   long lists (dealer, district, city, bank) — search and pick;
//                  only an admin adds options (Dropdown Lists)
//   type 'suggest' free text with suggestions (Zone: the zones already in use,
//                  from /customers/zones); a new value is offered from then on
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
      { key: 'CONSUMER_NAME',    label: 'Consumer Name',    required: true, span: 2 },
      { key: 'CONSUMER_NO',      label: 'Consumer No',      required: true, hint: '12 digits' },
      // The consumer no's DISCOM zone, printed beside it on the Customer Details sheet.
      { key: 'ZONE', label: 'Zone', type: 'suggest', hint: 'U, R1, R2… (optional)', input: { maxLength: 20 } },
      { key: 'CONSUMER_ADDRESS', label: 'Address',          required: true, span: 2 },
      { key: 'PIN_CODE', label: 'Pin Code', required: true, hint: '6 digits' },
      { key: 'SANCTIONED_CAPACITY', label: 'Sanctioned Capacity (kW)', kind: 'kw' },
      { key: 'CONSUMER_PHONE',   label: 'Phone',            required: true, type: 'tel', hint: '10-digit mobile number' },
      { key: 'CONSUMER_AADHAR',  label: 'Aadhaar Number',   required: true, hint: 'xxxx  xxxx  xxxx' },
      { key: 'CONSUMER_EMAIL',   label: 'Email',            type: 'email', hint: 'name@example.com' },
      { key: 'DEALER_NAME',      label: 'Dealer Name',      required: true, type: 'combo', catalog: 'dealer' },
      { key: 'CONSUMER_APP_NO',     label: 'Application No', hint: '8 digits' },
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
      // Fixed lists (the server accepts only these). New customers start on the first one.
      { key: 'INSTALLATION_TYPE', label: 'Residential / Commercial', type: 'select', required: true, options: ['Residential', 'Commercial'] },
      { key: 'PHASE', label: 'Phase', type: 'select', required: true, options: ['Single Phase', 'Three Phase'] },
    ],
  },
  {
    title: 'Installation',
    icon: MapPin,
    color: 'text-emerald-600',
    bg: 'bg-emerald-50',
    fields: [
      { key: 'INSTALLATION_DISTRICT',    label: 'District', type: 'combo', required: true, catalog: 'district' },
      // Offers the chosen district's cities (all cities when no district).
      { key: 'INSTALLATION_CITY',        label: 'City', type: 'combo', required: true, catalog: 'city' },
      { key: 'DISCOM_REGISTERED_OFFICE', label: 'DISCOM Registered Office', required: true, span: 2 },
      { key: 'SYSTEM_COST',              label: 'System Cost (₹)', kind: 'money', required: true },
      // No Inspection tick box: the portal stage comes from the Portal page's MIS upload.
    ],
  },
  {
    title: 'Notes',
    icon: StickyNote,
    color: 'text-violet-600',
    bg: 'bg-violet-50',
    fields: [
      {
        key: 'NOTES', label: 'Notes', type: 'textarea', span: 2,
        hint: 'Anything else worth noting about this customer (optional)',
      },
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
// A new customer's form starts with these filled in (most sites are home, single phase).
export const NEW_DEFAULTS = { ...EMPTY, INSTALLATION_TYPE: 'Residential', PHASE: 'Single Phase' }
export const NUMERIC = { money: true, kw: true, count: true }

// Format rules for the id fields. The server enforces the same ones
// (backend/app/models/customer.py) plus uniqueness (customers router).
//   digits — exactly this many digits, nothing else (typing anything else is ignored)
//   groups — shown as "xxxx  xxxx  xxxx" (two spaces) while typing (Aadhaar); saved without spaces
//   upper  — saved in capitals
//   unique — the /customers/check-unique field name: no two customers may share it
//   perType — ... within a type: the same person may be a customer once as
//             Residential and once as Commercial (blank = Residential)
export const FIELD_RULES = {
  CONSUMER_NO:     { digits: 12, unique: 'consumer_no', perType: true, name: 'consumer number' },
  PIN_CODE:        { digits: 6, first: /^[1-9]/, name: 'pin code' },
  CONSUMER_PHONE:  { digits: 10, unique: 'phone', perType: true, name: 'phone number' },
  CONSUMER_AADHAR: { digits: 12, groups: true, unique: 'aadhaar', perType: true, name: 'Aadhaar number' },
  CONSUMER_APP_NO: { digits: 8, unique: 'app_no', name: 'application number' },
  SUBSIDY_APP_NO:  { upper: true, unique: 'subsidy_app_no', name: 'subsidy portal application number' },
  ZONE:            { upper: true },
  CONSUMER_EMAIL:  { email: true },
}

// The type a customer counts as when checking those: blank = Residential.
export const customerType = (v) => (v === 'Commercial' ? 'Commercial' : 'Residential')

const EMAIL_RE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/

// Aadhaar in groups of 4 with two spaces between them ("1234  5678  9012"),
// as the Customer Details sheet prints it (backend/app/services/customer_sheet.py).
export const AADHAAR_GAP = '  '
const groupAadhaar = (digits) => digits.replace(/(\d{4})(?=\d)/g, `$1${AADHAAR_GAP}`)

// A saved Aadhaar ("123456789012") for display: "1234  5678  9012".
export const formatAadhaar = (value) => (value ? groupAadhaar(String(value).replace(/\s+/g, '')) : value)

// What the box shows after a keystroke or paste: digits only (capped),
// Aadhaar grouped, capitals where needed. Other fields are untouched.
export function cleanInput(key, raw) {
  const rule = FIELD_RULES[key]
  const text = String(raw ?? '')
  if (!rule) return text
  if (rule.digits) {
    let digits = text.replace(/\D/g, '')
    // A pasted "+91 98765 43210" or "098765 43210" is the 10-digit number, not its first 10 digits.
    if (key === 'CONSUMER_PHONE') {
      if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2)
      else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1)
    }
    digits = digits.slice(0, rule.digits)
    return rule.groups ? groupAadhaar(digits) : digits
  }
  return rule.upper ? text.toUpperCase() : text
}

// The value as the server stores it (no spaces in digit fields, capitals).
export function storedValue(key, value) {
  const rule = FIELD_RULES[key]
  const v = String(value ?? '').trim()
  if (!rule) return v
  if (rule.digits) return v.replace(/\s+/g, '')
  return rule.upper ? v.toUpperCase() : v
}

// The format problem with a field's value, or '' (blank is fine here —
// required fields are checked by the browser).
export function fieldError(key, value) {
  const rule = FIELD_RULES[key]
  const v = storedValue(key, value)
  if (!rule || !v) return ''
  if (rule.digits) {
    if (!/^\d+$/.test(v) || v.length !== rule.digits) return `Must be exactly ${rule.digits} digits (numbers only)`
    if (rule.first && !rule.first.test(v)) return 'Enter a valid pin code'
  }
  if (rule.email && !EMAIL_RE.test(v)) return 'Enter a valid email address'
  return ''
}

// <input> attributes for the id fields (numeric keyboard on phones, max length).
export function inputAttrs(key) {
  const rule = FIELD_RULES[key]
  if (!rule?.digits) return {}
  return { inputMode: 'numeric', autoComplete: 'off', maxLength: rule.groups ? rule.digits + AADHAAR_GAP.length * Math.floor((rule.digits - 1) / 4) : rule.digits }
}

// A saved customer → form values (strings, or booleans for tick boxes).
export function toForm(customer) {
  const form = { ...EMPTY }
  for (const f of ALL_FIELDS) {
    const v = customer?.[f.key]
    form[f.key] = f.kind === 'check' ? v === true : v == null ? '' : String(v)
    if (FIELD_RULES[f.key]?.groups && form[f.key]) form[f.key] = groupAadhaar(form[f.key].replace(/\s+/g, ''))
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
    const v = storedValue(f.key, form[f.key])
    payload[f.key] = NUMERIC[f.kind] ? (v === '' ? null : Number(v)) : v
  }
  return payload
}


// Dropdown options from the catalog. Capacity / watt items are text
// ("3.3 kW", "540") but the customer stores the number, so the option value
// is the number and the label the catalog text. Hidden items aren't offered,
// but the customer's current value always is.
export function selectOptions(field, current, catalogValues) {
  if (field.options) {
    const opts = field.options.map(v => ({ value: v, label: v }))
    if (current && !field.options.includes(current)) opts.push({ value: current, label: current })
    return opts
  }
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


export const FIELDS_BY_KEY = Object.fromEntries(ALL_FIELDS.map(f => [f.key, f]))

// A Commercial customer doesn't have to have the NP Agreement, so nothing waits
// for its stamped page 1 (server: agreement_optional in doc_generation.py).
export const agreementOptional = (c) => c?.INSTALLATION_TYPE === 'Commercial'
