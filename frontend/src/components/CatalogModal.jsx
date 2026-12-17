import { useState } from 'react'
import { X, ListPlus, Plus, Eye, EyeOff, RefreshCw, Pencil, Trash2, Check, Search } from 'lucide-react'
import SimilarBadge from './SimilarBadge'
import toast from 'react-hot-toast'
import { addCatalogItem, updateCatalogItem, getCatalogUsage, deleteCatalogItem } from '../api/catalog'
import { useCatalog } from '../context/CatalogContext'
import { filterBySearch, onlySimilar } from '../utils/search'
import { useConfirm } from '../utils/useConfirm'
import { Change } from './ConfirmDialog'

// Admin screen for the customer-form option lists. Items can be added,
// renamed, deleted, hidden, and have their warranty (makes), district
// (cities) or mobile (dealers, workers) changed — every change after a
// confirmation popup that says what it touches.
//
// Customers store an option's text, so (server: services/catalog_usage.py):
//   • Rename also renames it on every customer using it (text lists only:
//     capacities, watts and workers can't be renamed).
//   • Delete works only while nothing uses the option; otherwise Hide.
//   • A make's new warranty is copied onto its customers' guarantee.

const PLACEHOLDERS = {
  dealer: 'Dealer name',
  district: 'District, e.g. Pune',
  city: 'City / taluka, e.g. Faizpur',
  bank: 'Bank name',
  inverter_make: 'Inverter make, e.g. Luminous',
  inverter_capacity: 'Capacity, e.g. 7 or 3.3',
  panel_company: 'Panel company, e.g. Vikram',
  panel_watt: 'Watt, e.g. 550',
  worker: 'Worker name',
}

// What a list's mobile number is for.
const PHONE_USE = {
  dealer: 'to WhatsApp the dealer from Request payments',
  worker: 'to WhatsApp the worker their customers from the Today page',
}

// One option of each list, for popups ("Rename dealer?").
const SINGULAR = {
  dealer: 'dealer', district: 'district', city: 'city', bank: 'bank',
  inverter_make: 'inverter make', inverter_capacity: 'inverter capacity',
  panel_company: 'panel company', panel_watt: 'panel watt', worker: 'worker',
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

// Workers' "Does" choices from the server's office tasks (type.tasks, catalog
// WORKER_TASKS): Site work (no tasks: every site job and the net meter), each
// office task alone, and all of them together. value = the task keys joined by ",".
function taskChoices(tasks) {
  if (!tasks?.length) return []
  const out = [{ value: '', label: 'Site work' }, ...tasks.map((t) => ({ value: t.key, label: t.label }))]
  if (tasks.length > 1) out.push({ value: tasks.map((t) => t.key).join(','), label: tasks.map((t) => t.label).join(' + ') })
  return out
}
const tasksValue = (keys) => (keys || []).join(',')
const tasksLabel = (choices, keys) => choices.find((c) => c.value === tasksValue(keys))?.label || tasksValue(keys) || 'Site work'

// "Used by 3 customers (Amit, Ravi, Sunita…)" etc., for the popups.
function UsageNote({ usage, docsNote }) {
  if (!usage) return null
  const { customers, with_documents: docs, sample = [] } = usage
  if (!customers) {
    return <p className="mt-3 text-gray-500 dark:text-gray-400">No customer uses it yet.</p>
  }
  const names = sample.join(', ') + (customers > sample.length ? '…' : '')
  return (
    <div className="mt-3 space-y-1.5">
      <p>{docsNote.lead(customers)}{names && <span className="text-gray-500 dark:text-gray-400"> ({names})</span>}</p>
      {docs > 0 && (
        <p className="text-amber-700 dark:text-amber-400">
          {plural(docs, 'customer')} already {docs === 1 ? 'has' : 'have'} documents made — {docsNote.docs}
        </p>
      )}
    </div>
  )
}

// The lists in the left column, grouped. Keys are the catalog types.
const LIST_GROUPS = [
  { label: 'Customer', keys: ['dealer', 'district', 'city', 'bank'] },
  { label: 'Equipment', keys: ['inverter_make', 'inverter_capacity', 'panel_company', 'panel_watt'] },
  { label: 'Team', keys: ['worker'] },
]

const HELP = {
  kw: 'Saved as “7 kW”. ',
  watt: 'Numbers only — shown as “550 W”. ',
}

export default function CatalogModal({ onClose }) {
  const { types, items, loading, upsertItem, removeItem, refresh } = useCatalog()
  const [confirm, confirmDialog] = useConfirm()
  const [editing, setEditing] = useState(null)  // { id, value } while renaming a row
  const [tab, setTab] = useState('dealer')
  const [value, setValue] = useState('')
  const [warranty, setWarranty] = useState('')
  const [parent, setParent] = useState('')
  const [phone, setPhone] = useState('')
  const [tasks, setTasks] = useState('')   // new worker's "Does" (task keys joined by ",")
  const [phoneDrafts, setPhoneDrafts] = useState({})
  const [adding, setAdding] = useState(false)
  const [busyId, setBusyId] = useState(null)
  const [warrantyDrafts, setWarrantyDrafts] = useState({})

  const type = types.find((t) => t.key === tab) || { key: tab, label: '', format: 'text', has_warranty: false }
  // What's typed in the add box also filters the list, so existing entries
  // (and near-duplicates) show up before adding.
  // Misspelt text still shows the close entries (utils/search.js).
  const list = filterBySearch(items[tab] || [], value, (i) => [i.value])
  const active = list.filter((i) => i.active)
  const hidden = list.filter((i) => !i.active)
  const unit = type.format === 'watt' ? ' W' : ''
  const choices = taskChoices(type.tasks)
  const parents = type.parent
    ? (items[type.parent] || []).filter((i) => i.active).map((i) => i.value)
    : []

  function switchTab(key) {
    setTab(key)
    setEditing(null)
    setValue('')
    setWarranty('')
    setParent('')
    setPhone('')
    setTasks('')
  }

  async function submit(e) {
    e.preventDefault()
    if (!value.trim()) return
    if (type.has_warranty && !warranty.trim()) {
      toast.error('Enter the warranty in years')
      return
    }
    setAdding(true)
    try {
      const res = await addCatalogItem({
        type: tab,
        value,
        ...(type.has_warranty ? { warranty } : {}),
        ...(type.parent ? { parent } : {}),
        ...(type.has_phone && phone.trim() ? { phone } : {}),
        ...(choices.length && tasks ? { tasks: tasks.split(',') } : {}),
      })
      upsertItem(res.data.data)
      toast.success(`Added ${res.data.data.value}${unit}`)
      setValue('')
      setWarranty('')
      setPhone('')
      setTasks('')
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Could not add')
    } finally {
      setAdding(false)
    }
  }

  async function update(item, body, okMsg) {
    setBusyId(item.id)
    try {
      const res = await updateCatalogItem(item.id, body)
      upsertItem(res.data.data)
      const msg = res.data.message || okMsg
      if (msg) toast.success(msg)
      return res.data.data
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Could not save')
      return false
    } finally {
      setBusyId(null)
    }
  }

  // What depends on an option (customers, documents, cities). null = couldn't ask.
  async function loadUsage(item) {
    setBusyId(item.id)
    try {
      return (await getCatalogUsage(item.id)).data.data
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Could not check where it is used')
      return null
    } finally {
      setBusyId(null)
    }
  }

  const name = (item) => `${item.value}${unit}`
  const what = SINGULAR[type.key] || 'option'

  async function saveRename(item) {
    const draft = (editing?.value || '').replace(/\s+/g, ' ').trim()
    if (!draft || draft === item.value) { setEditing(null); return }
    const usage = await loadUsage(item)
    if (!usage) return
    const ok = await confirm({
      title: `Rename ${what}?`,
      confirmLabel: 'Rename',
      body: (
        <>
          <Change label="Name" from={item.value} to={draft} />
          <UsageNote
            usage={usage}
            docsNote={{
              lead: (n) => `It changes on ${plural(n, 'customer')} too.`,
              docs: 'they show the old name until they are made again.',
            }}
          />
          {usage.cities > 0 && <p className="mt-1.5">Its {plural(usage.cities, 'city')} move with it.</p>}
        </>
      ),
    })
    if (!ok) return
    const saved = await update(item, { value: draft }, `Renamed to ${draft}`)
    if (saved) {
      setEditing(null)
      if (item.type === 'district') refresh()  // its cities' district changed too
    }
  }

  async function removeOption(item) {
    const usage = await loadUsage(item)
    if (!usage) return
    if (!usage.can_delete) {
      const hide = await confirm({
        title: `Can’t delete ${name(item)}`,
        confirmLabel: item.active ? 'Hide instead' : 'OK',
        cancelLabel: item.active ? 'Cancel' : 'Close',
        body: (
          <>
            <p>{usage.delete_reason}.</p>
            <p className="mt-2 text-gray-500 dark:text-gray-400">
              {item.active
                ? 'Hiding stops offering it for new customers; the ones that have it keep it.'
                : 'It is already hidden, so it isn’t offered for new customers.'}
            </p>
          </>
        ),
      })
      if (hide && item.active) await update(item, { active: false }, `${name(item)} hidden from new customers`)
      return
    }
    const ok = await confirm({
      title: `Delete ${name(item)}?`,
      tone: 'danger',
      confirmLabel: 'Delete',
      body: (
        <>
          <p>No customer uses this {what}. It is removed from the list for good.</p>
          <p className="mt-2 text-gray-500 dark:text-gray-400">This can’t be undone — you would have to add it again.</p>
        </>
      ),
    })
    if (!ok) return
    setBusyId(item.id)
    try {
      const res = await deleteCatalogItem(item.id)
      removeItem(item)
      toast.success(res.data.message || `Deleted ${name(item)}`)
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Could not delete')
    } finally {
      setBusyId(null)
    }
  }

  async function toggleActive(item) {
    if (item.active) {
      const usage = await loadUsage(item)
      if (!usage) return
      const ok = await confirm({
        title: `Hide ${name(item)}?`,
        confirmLabel: 'Hide',
        body: (
          <>
            <p>It won’t be offered for new customers. You can show it again any time.</p>
            {usage.customers > 0 && (
              <p className="mt-2 text-gray-500 dark:text-gray-400">
                The {plural(usage.customers, 'customer')} that {usage.customers === 1 ? 'has' : 'have'} it keep it.
              </p>
            )}
          </>
        ),
      })
      if (ok) await update(item, { active: false }, `${name(item)} hidden from new customers`)
      return
    }
    const ok = await confirm({
      title: `Show ${name(item)} again?`,
      confirmLabel: 'Show',
      body: <p>It will be offered for new customers again.</p>,
    })
    if (ok) await update(item, { active: true }, `${name(item)} is back in the list`)
  }

  async function changeParent(item, next) {
    if ((item.parent || '') === next) return
    const ok = await confirm({
      title: `Move ${item.value}?`,
      confirmLabel: 'Save',
      body: (
        <>
          <Change label="District" from={item.parent || 'No district'} to={next || 'No district'} />
          <p className="mt-3 text-gray-500 dark:text-gray-400">Only the list changes: customers keep the district they have.</p>
        </>
      ),
    })
    if (ok) await update(item, { parent: next }, `${item.value} moved to ${next || 'no district'}`)
  }

  const clearDraft = (setter, id) => setter((d) => {
    const next = { ...d }
    delete next[id]
    return next
  })

  async function saveWarranty(item) {
    const draft = warrantyDrafts[item.id]
    if (draft === undefined) return
    const clear = () => clearDraft(setWarrantyDrafts, item.id)
    if (draft.trim() === '' || draft.trim() === item.warranty) { clear(); return }
    const shown = /^\d+$/.test(draft.trim()) ? `${Number(draft.trim())} YEAR` : draft.trim()
    const usage = await loadUsage(item)
    if (!usage) return
    const ok = await confirm({
      title: `Change ${item.value} warranty?`,
      confirmLabel: 'Save',
      body: (
        <>
          <Change label="Warranty" from={item.warranty} to={shown} />
          <UsageNote
            usage={usage}
            docsNote={{
              lead: (n) => `The guarantee changes on ${plural(n, 'customer')} with this make.`,
              docs: 'they print the old guarantee until they are made again.',
            }}
          />
        </>
      ),
    })
    if (!ok) { clear(); return }
    if (await update(item, { warranty: draft }, `${item.value} warranty updated`)) clear()
  }

  async function savePhone(item) {
    const draft = phoneDrafts[item.id]
    if (draft === undefined) return
    const clear = () => clearDraft(setPhoneDrafts, item.id)
    if (draft.trim() === (item.phone || '')) { clear(); return }
    const ok = await confirm({
      title: `${draft.trim() ? 'Change' : 'Remove'} ${item.value}’s mobile?`,
      tone: draft.trim() ? 'default' : 'danger',
      confirmLabel: draft.trim() ? 'Save' : 'Remove',
      body: (
        <>
          <Change label="Mobile" from={item.phone} to={draft.trim()} />
          <p className="mt-3 text-gray-500 dark:text-gray-400">Used {PHONE_USE[type.key] || 'for WhatsApp'}.</p>
        </>
      ),
    })
    if (!ok) { clear(); return }
    const msg = draft.trim() ? `${item.value} phone saved` : `${item.value} phone removed`
    if (await update(item, { phone: draft.trim() }, msg)) clear()
  }

  // A worker's "Does": site work, or the office tasks they do (offered only for those).
  async function changeTasks(item, next) {
    if (tasksValue(item.tasks) === next) return
    const ok = await confirm({
      title: `Change what ${item.value} does?`,
      confirmLabel: 'Save',
      body: (
        <>
          <Change label="Does" from={tasksLabel(choices, item.tasks)} to={tasksLabel(choices, next ? next.split(',') : [])} />
          <p className="mt-3 text-gray-500 dark:text-gray-400">
            {next
              ? `${item.value} will be offered only for ${tasksLabel(choices, next.split(','))} (Today's Assign and "Done by"), not for site work.`
              : `${item.value} will be offered for every site job and the net meter.`}
          </p>
        </>
      ),
    })
    if (ok) await update(item, { tasks: next ? next.split(',') : [] }, `${item.value} now does ${tasksLabel(choices, next ? next.split(',') : [])}`)
  }

  const inputCls = 'h-9 w-full px-3 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-white/5 text-[13px] text-gray-900 dark:text-gray-100 placeholder-gray-400 dark:placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20 dark:focus:ring-emerald-500/30 focus:border-[#1a3a2a] dark:focus:border-emerald-500/50 transition-colors'
  const cellInput = 'h-8 px-2 text-xs rounded-md border border-transparent hover:border-gray-200 dark:hover:border-white/10 bg-transparent text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:border-[#1a3a2a]/40 focus:bg-white dark:focus:bg-white/5 focus:ring-2 focus:ring-[#1a3a2a]/15 transition-colors'

  // Extra columns this list has (district, mobile, warranty), for the header.
  const columns = [
    type.parent && { key: 'parent', label: 'District', width: 'w-52' },
    type.has_phone && { key: 'phone', label: 'Mobile', width: 'w-28 sm:w-32' },
    choices.length > 0 && { key: 'tasks', label: 'Does', width: 'w-36 sm:w-44' },
    type.has_warranty && { key: 'warranty', label: 'Warranty', width: 'w-24' },
  ].filter(Boolean)

  function renderRow(item) {
    const busy = busyId === item.id
    return (
      <li key={item.id} className="group flex items-center gap-2 px-4 sm:px-5 min-h-11 py-1 hover:bg-gray-50 dark:hover:bg-white/[0.03]">
        {editing?.id === item.id ? (
          <span className="flex-1 min-w-0 flex items-center gap-1">
            <input
              value={editing.value}
              onChange={(e) => setEditing({ id: item.id, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); saveRename(item) }
                if (e.key === 'Escape') { e.stopPropagation(); setEditing(null) }
              }}
              disabled={busy}
              autoFocus
              aria-label={`New name for ${item.value}`}
              className="flex-1 min-w-0 h-8 px-2 text-[13px] rounded-md border border-[#1a3a2a]/40 dark:border-emerald-500/40 bg-white dark:bg-white/5 text-gray-900 dark:text-gray-100 focus:outline-none focus:ring-2 focus:ring-[#1a3a2a]/20"
            />
            <button type="button" onClick={() => saveRename(item)} disabled={busy}
              className="p-1.5 rounded-md text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10 disabled:opacity-50"
              aria-label="Save new name" title="Save">
              <Check className="w-4 h-4" />
            </button>
            <button type="button" onClick={() => setEditing(null)} disabled={busy}
              className="p-1.5 rounded-md text-gray-500 hover:bg-gray-100 dark:hover:bg-white/5"
              aria-label="Cancel rename" title="Cancel">
              <X className="w-4 h-4" />
            </button>
          </span>
        ) : (
          <span className={`flex-1 min-w-0 truncate text-[13px] ${item.active ? 'text-gray-900 dark:text-gray-100 font-medium' : 'text-gray-400 dark:text-gray-500 line-through'}`} title={`${item.value}${unit}`}>
            {item.value}{unit}
          </span>
        )}
        {editing?.id !== item.id && onlySimilar(value, [item.value]) && <SimilarBadge similar shape="tag" />}
        {type.parent && (
          <select
            value={item.parent || ''}
            onChange={(e) => changeParent(item, e.target.value)}
            disabled={busy}
            aria-label={`District for ${item.value}`}
            className={`${cellInput} w-52 hidden sm:block cursor-pointer`}
          >
            <option value="">No district</option>
            {[...new Set([...parents, ...(item.parent ? [item.parent] : [])])].map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
        )}
        {type.has_phone && (
          <input
            value={phoneDrafts[item.id] ?? (item.phone || '')}
            onChange={(e) => setPhoneDrafts((d) => ({ ...d, [item.id]: e.target.value }))}
            onBlur={() => savePhone(item)}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            disabled={busy}
            inputMode="numeric"
            placeholder="Add mobile"
            aria-label={`Mobile number for ${item.value}`}
            title={`Mobile — used ${PHONE_USE[type.key] || 'for WhatsApp'}`}
            className={`${cellInput} w-28 sm:w-32 tabular-nums`}
          />
        )}
        {choices.length > 0 && (
          <select
            value={tasksValue(item.tasks)}
            onChange={(e) => changeTasks(item, e.target.value)}
            disabled={busy}
            aria-label={`What ${item.value} does`}
            title="Site work = every site job and the net meter; an office task = only that task"
            className={`${cellInput} w-36 sm:w-44 cursor-pointer`}
          >
            {[...choices, ...(choices.some((c) => c.value === tasksValue(item.tasks)) ? [] : [{ value: tasksValue(item.tasks), label: tasksValue(item.tasks) }])]
              .map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
          </select>
        )}
        {type.has_warranty && (
          <input
            value={warrantyDrafts[item.id] ?? item.warranty}
            onChange={(e) => setWarrantyDrafts((d) => ({ ...d, [item.id]: e.target.value }))}
            onBlur={() => saveWarranty(item)}
            onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
            disabled={busy}
            aria-label={`Warranty for ${item.value}`}
            title="Warranty — the guarantee of every customer with this make"
            className={`${cellInput} w-24`}
          />
        )}
        <span className="flex items-center gap-0.5 flex-shrink-0 w-[104px] justify-end">
          {type.renamable && editing?.id !== item.id && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setEditing({ id: item.id, value: item.value })}
              className="p-1.5 rounded-md text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 hover:bg-gray-100 dark:hover:bg-white/10 disabled:opacity-50"
              aria-label={`Rename ${item.value}`}
              title="Rename — changes it on every customer too"
            >
              <Pencil className="w-4 h-4" />
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={() => toggleActive(item)}
            className={`p-1.5 rounded-md disabled:opacity-50 ${item.active
              ? 'text-gray-500 dark:text-gray-400 hover:text-gray-900 dark:hover:text-gray-100 hover:bg-gray-100 dark:hover:bg-white/10'
              : 'text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-500/10'}`}
            aria-label={item.active ? `Hide ${item.value}` : `Show ${item.value}`}
            title={item.active ? 'Hide — stop offering it for new customers' : 'Show — offer it again'}
          >
            {busy
              ? <RefreshCw className="w-4 h-4 animate-spin" />
              : item.active ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => removeOption(item)}
            className="p-1.5 rounded-md text-gray-400 dark:text-gray-500 hover:text-red-600 hover:bg-red-50 dark:hover:text-red-400 dark:hover:bg-red-500/10 disabled:opacity-50"
            aria-label={`Delete ${item.value}`}
            title="Delete — only when no customer uses it"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </span>
      </li>
    )
  }

  // The lists, grouped for the left column; a list the server adds later
  // lands under Other.
  const grouped = LIST_GROUPS
    .map((g) => ({ ...g, types: types.filter((t) => g.keys.includes(t.key)) }))
    .concat([{ label: 'Other', types: types.filter((t) => !LIST_GROUPS.some((g) => g.keys.includes(t.key))) }])
    .filter((g) => g.types.length > 0)
  const activeCount = (key) => (items[key] || []).filter((i) => i.active).length

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm p-0 sm:p-4">
      <div className="bg-white dark:bg-[#16201b] sm:rounded-2xl shadow-2xl w-full max-w-5xl h-full sm:h-[min(88vh,780px)] ring-1 ring-black/10 dark:ring-white/10 flex flex-col overflow-hidden">
        {/* Header */}
        <div className="flex items-center gap-3 px-4 sm:px-5 h-16 flex-shrink-0 border-b border-gray-200 dark:border-white/10">
          <div className="w-9 h-9 rounded-xl bg-[#1a3a2a]/10 dark:bg-emerald-500/15 flex items-center justify-center flex-shrink-0">
            <ListPlus className="w-[18px] h-[18px] text-[#1a3a2a] dark:text-emerald-400" />
          </div>
          <div className="flex-1 min-w-0">
            <h2 className="font-semibold text-gray-900 dark:text-gray-100 text-base leading-tight">Dropdown lists</h2>
            <p className="text-xs text-gray-500 dark:text-gray-400 truncate">Options offered in the customer form, Installations and Today</p>
          </div>
          <button onClick={onClose} className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-white/10 transition-colors" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>
        {confirmDialog}

        <div className="flex-1 min-h-0 flex">
          {/* Which list (computers / tablets) */}
          <nav aria-label="Lists" className="hidden sm:flex flex-col w-56 flex-shrink-0 border-r border-gray-200 dark:border-white/10 bg-gray-50/70 dark:bg-white/[0.02] p-3 overflow-y-auto">
            {grouped.map((g) => (
              <div key={g.label} className="mb-3">
                <p className="px-2.5 mb-1 text-[11px] font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500">{g.label}</p>
                {g.types.map((t) => (
                  <button
                    key={t.key}
                    onClick={() => switchTab(t.key)}
                    aria-current={tab === t.key ? 'true' : undefined}
                    className={`w-full flex items-center gap-2 h-9 px-2.5 rounded-lg text-[13px] font-medium transition-colors ${tab === t.key
                      ? 'bg-white dark:bg-white/10 text-[#1a3a2a] dark:text-emerald-300 shadow-sm ring-1 ring-gray-200 dark:ring-white/10'
                      : 'text-gray-600 dark:text-gray-300 hover:bg-white/70 dark:hover:bg-white/5'}`}
                  >
                    <span className="flex-1 text-left truncate">{t.label}</span>
                    <span className="text-xs tabular-nums text-gray-400 dark:text-gray-500">{activeCount(t.key)}</span>
                  </button>
                ))}
              </div>
            ))}
          </nav>

          {/* The chosen list */}
          <div className="flex-1 min-w-0 flex flex-col">
            <div className="px-4 sm:px-5 pt-4 pb-3 space-y-3 flex-shrink-0 border-b border-gray-200 dark:border-white/10">
              {/* Phones: pick the list here */}
              <select
                value={tab}
                onChange={(e) => switchTab(e.target.value)}
                aria-label="Which list"
                className={`${inputCls} sm:hidden font-semibold`}
              >
                {types.map((t) => <option key={t.key} value={t.key}>{t.label} ({activeCount(t.key)})</option>)}
              </select>
              <div className="hidden sm:flex items-baseline gap-2">
                <h3 className="text-[15px] font-semibold text-gray-900 dark:text-gray-100">{type.label}</h3>
                <span className="text-xs text-gray-500 dark:text-gray-400 tabular-nums">
                  {activeCount(tab)} offered{(items[tab] || []).length > activeCount(tab) ? ` · ${(items[tab] || []).length - activeCount(tab)} hidden` : ''}
                </span>
              </div>

              {/* Add (what's typed also searches the list) */}
              <form onSubmit={submit} className="flex flex-wrap gap-2">
                <label className="relative flex-1 min-w-[200px]">
                  <span className="sr-only">Search or add</span>
                  <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
                  <input
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                    placeholder={`Search or add — ${PLACEHOLDERS[tab] || 'new option'}`}
                    className={`${inputCls} pl-9`}
                    autoFocus
                  />
                </label>
                {type.parent && (
                  <select
                    value={parent}
                    onChange={(e) => setParent(e.target.value)}
                    aria-label="District"
                    className={`${inputCls} !w-44 cursor-pointer`}
                  >
                    <option value="">District…</option>
                    {parents.map((d) => <option key={d} value={d}>{d}</option>)}
                  </select>
                )}
                {type.has_phone && (
                  <input
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    inputMode="numeric"
                    placeholder="Mobile (optional)"
                    aria-label="Mobile (optional)"
                    className={`${inputCls} !w-40`}
                  />
                )}
                {choices.length > 0 && (
                  <select
                    value={tasks}
                    onChange={(e) => setTasks(e.target.value)}
                    aria-label="What the new worker does"
                    className={`${inputCls} !w-44 cursor-pointer`}
                  >
                    {choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
                  </select>
                )}
                {type.has_warranty && (
                  <input
                    value={warranty}
                    onChange={(e) => setWarranty(e.target.value)}
                    placeholder="Warranty (years)"
                    aria-label="Warranty in years"
                    className={`${inputCls} !w-36`}
                  />
                )}
                <button
                  type="submit"
                  disabled={adding || !value.trim()}
                  className="inline-flex items-center justify-center gap-1.5 h-9 px-4 bg-[#1a3a2a] text-white text-[13px] font-semibold rounded-lg hover:bg-[#2d5a3d] disabled:opacity-40 transition-colors flex-shrink-0"
                >
                  {adding ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />} Add
                </button>
              </form>
              <p className="text-xs text-gray-500 dark:text-gray-400 leading-relaxed">
                {HELP[type.format] || ''}
                {type.has_warranty && 'The warranty is the guarantee of every customer with this make. '}
                {type.has_phone && `The mobile number is used ${PHONE_USE[type.key] || 'for WhatsApp'}. `}
                {choices.length > 0 && 'Does: Site work = offered for every site job and the net meter; an office task = offered only for that task. '}
                {type.renamable
                  ? 'Renaming an option renames it on every customer too. '
                  : 'These can’t be renamed: add the right one and hide this one. '}
                Delete works only while no customer uses an option; Hide stops offering it.
              </p>
            </div>

            {/* Column titles */}
            <div className="flex items-center gap-2 px-4 sm:px-5 h-8 flex-shrink-0 bg-gray-50/80 dark:bg-white/[0.03] border-b border-gray-200 dark:border-white/10 text-[11px] font-semibold uppercase tracking-wider text-gray-500 dark:text-gray-400">
              <span className="flex-1">Name</span>
              {columns.map((c) => (
                <span key={c.key} className={`${c.width} flex-shrink-0 px-2 ${c.key === 'parent' ? 'hidden sm:block' : ''}`}>{c.label}</span>
              ))}
              <span className="w-[104px] text-right">Actions</span>
            </div>

            {/* The only part that scrolls */}
            <div className="flex-1 min-h-0 overflow-y-auto">
              {loading && list.length === 0 ? (
                <div className="flex justify-center py-12">
                  <RefreshCw className="w-5 h-5 text-[#1a3a2a] dark:text-emerald-400 animate-spin" />
                </div>
              ) : (
                <>
                  {active.length === 0 ? (
                    <p className="text-sm text-gray-500 dark:text-gray-400 py-10 text-center px-4">
                      {value.trim() ? `Nothing matches “${value.trim()}” — Add puts it in the list` : 'Nothing in this list yet'}
                    </p>
                  ) : (
                    <ul className="divide-y divide-gray-100 dark:divide-white/[0.06]">
                      {active.map(renderRow)}
                    </ul>
                  )}
                  {hidden.length > 0 && (
                    <div className="border-t border-gray-200 dark:border-white/10">
                      <p className="px-4 sm:px-5 pt-3 pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-gray-400 dark:text-gray-500">
                        Hidden ({hidden.length}) — not offered for new customers
                      </p>
                      <ul className="divide-y divide-gray-100 dark:divide-white/[0.06]">
                        {hidden.map(renderRow)}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
