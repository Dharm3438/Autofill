import { useState, useEffect, useRef } from 'react'
import {
  Link2, X, Check, Loader2, Calendar, User, Save, Hash, CalendarCheck, Phone, MapPin, Zap, Store, ListChecks, IndianRupee,
} from 'lucide-react'
import {
  getInstallation, updateInstallationStep, updateInstallationGroup, updateInstallationSerials,
} from '../api/installations'
import toast from 'react-hot-toast'
import { useAuth } from '../context/AuthContext'
import { PERM } from '../utils/access'

import { fmtDate } from '../utils/format'
import HoldSection from './HoldSection'
import SiteLinkModal from './site/SiteLinkModal'
import PaymentCard from './PaymentCard'
import { useConfirm } from '../utils/useConfirm'
import { EARLIEST_WORK_DAY, localToday, workDayProblem } from '../utils/workDay'

// The checklist step that carries the inverter serial number box.
const INVERTER_STEP = 'inverter'

// The user's local calendar day (not toISOString(), which is UTC).
const today = localToday

// Shorter chip labels inside a group ("ACDB Installation" → "ACDB").
const chipLabel = (label) => label.replace(/ Installation$/, '')

// Steps → render items: ungrouped steps stay single, consecutive steps sharing
// a `group` become one group item (they share a date and "done by").
function toItems(steps) {
  const items = []
  steps.forEach((step) => {
    if (!step.group) {
      items.push({ type: 'step', key: step.key, step })
      return
    }
    const last = items[items.length - 1]
    if (last?.type === 'group' && last.key === step.group) last.steps.push(step)
    else items.push({ type: 'group', key: step.group, label: step.group_label || step.group, steps: [step] })
  })
  return items
}

// A group's shared date / person, read from its first done member.
function groupShared(members) {
  const d = members.find((m) => m.status === 'done')
  return { completed_date: d?.completed_date || '', performed_by: d?.performed_by || '' }
}

// The checklist's stages, by step key (a group goes by its own key). A step
// not listed here (a future addition) lands under "Other" so nothing is lost.
const STAGES = [
  { key: 'site', label: 'Site work', keys: ['structure', 'painting', 'cement_grouting', 'wiring', 'inverter', 'panels'] },
  { key: 'office', label: 'Office', keys: ['document_upload', 'dcr_ready', 'rts_upload'] },
  { key: 'final', label: 'Net meter & subsidy', keys: ['net_meter', 'subsidy_received'] },
]

// Render items split into stages, in checklist order within each stage.
function toStages(items) {
  const out = STAGES.map((st) => ({ ...st, items: [] }))
  const other = { key: 'other', label: 'Other', items: [] }
  items.forEach((item) => {
    const stage = out.find((st) => st.keys.includes(item.key)) || other
    stage.items.push(item)
  })
  return [...out, other].filter((st) => st.items.length)
}

// Small inputs for a done step's date and "Done by". `workers` = the names
// offered for this task (from the server, sorted A–Z, from Dropdown Lists →
// Workers: site workers for site work and the net meter, the workers set to do
// an office task for it); null = the task has no "Done by" (subsidy, or an
// office task nobody is set to do), so only the date shows. A name saved
// before the lists stays selectable so editing the date doesn't lose it.
const smallField = 'h-8 flex items-center gap-1.5 px-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] focus-within:ring-2 focus-within:ring-[#1a3a2a]/20 dark:focus-within:ring-emerald-500/30'

function DoneDetails({ date, person, workers, onDate, onPerson }) {
  return (
    <>
      <label className={`${smallField} w-[8.75rem]`} title="Date done">
        <Calendar className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
        <input
          type="date"
          min={EARLIEST_WORK_DAY}
          max={localToday()}
          value={date || ''}
          onChange={(ev) => onDate(ev.target.value)}
          aria-label="Date done"
          className="w-full min-w-0 bg-transparent text-[12.5px] text-gray-700 dark:text-gray-200 focus:outline-none"
        />
      </label>
      {workers && (
        <label className={`${smallField} w-[9.5rem]`} title="Done by">
          <User className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
          <select
            value={person || ''}
            onChange={(ev) => onPerson(ev.target.value)}
            aria-label="Done by"
            className={`w-full min-w-0 bg-transparent text-[12.5px] focus:outline-none cursor-pointer ${person ? 'text-gray-700 dark:text-gray-200' : 'text-gray-400'}`}
          >
            <option value="">Done by…</option>
            {workers.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
            {person && !workers.includes(person) && <option value={person}>{person}</option>}
          </select>
        </label>
      )}
    </>
  )
}

function SaveButton({ onClick, saving }) {
  return (
    <button
      onClick={onClick}
      disabled={saving}
      className="inline-flex items-center gap-1.5 h-8 px-3 text-[12.5px] font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 transition-colors shadow-sm"
    >
      {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
      Save
    </button>
  )
}

// A ring showing how many steps are done.
function ProgressRing({ done, total }) {
  const pct = total ? done / total : 0
  const r = 20
  const len = 2 * Math.PI * r
  return (
    <div className="relative w-14 h-14 flex-shrink-0" title={`${done} of ${total} steps done`}>
      <svg viewBox="0 0 48 48" className="w-14 h-14 -rotate-90">
        <circle cx="24" cy="24" r={r} fill="none" strokeWidth="4" className="stroke-gray-100 dark:stroke-white/10" />
        <circle
          cx="24" cy="24" r={r} fill="none" strokeWidth="4" strokeLinecap="round"
          strokeDasharray={len} strokeDashoffset={len * (1 - pct)}
          className={pct === 1 ? 'stroke-emerald-500' : 'stroke-[#1a3a2a] dark:stroke-emerald-400'}
        />
      </svg>
      <span className="absolute inset-0 flex items-center justify-center text-[12px] font-bold tabular-nums text-gray-800 dark:text-gray-100">
        {done}/{total}
      </span>
    </div>
  )
}

// Equipment as one line: "Growatt 5 kW · Waaree 10 × 540 W".
function equipmentLine(c) {
  const inverter = [c.INVERTER_MAKE, c.INVERTER_CAPACITY != null && c.INVERTER_CAPACITY !== '' ? `${Number(c.INVERTER_CAPACITY)} kW` : '']
    .filter(Boolean).join(' ')
  const watt = c.PANEL_WATT ? (/^\d+(\.\d+)?$/.test(String(c.PANEL_WATT).trim()) ? `${String(c.PANEL_WATT).trim()} W` : c.PANEL_WATT) : ''
  const panels = [c.PANEL_COMPANY, c.NO_OF_PANEL && watt ? `${c.NO_OF_PANEL} × ${watt}` : watt].filter(Boolean).join(' ')
  return [inverter, panels].filter(Boolean).join(' · ')
}

export default function InstallationModal({ customer, canPayments = false, canHold = false, onClose, onChanged }) {
  const [steps, setSteps] = useState([])      // server truth (with labels)
  const [edits, setEdits] = useState({})      // step key -> { status, completed_date, performed_by }
  const [groupEdits, setGroupEdits] = useState({})  // group key -> { completed_date, performed_by } (shared)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState({})    // key -> bool
  const [serials, setSerials] = useState({ INVERTER_SR_NO: '' })  // editable
  const [installationDate, setInstallationDate] = useState('')  // server-derived, read-only
  const [serialMissing, setSerialMissing] = useState(false)  // tried to save the inverter step without a serial
  const [hold, setHold] = useState({ on_hold: false, hold: null })  // admin-only section
  const [payData, setPayData] = useState(null)  // the Payment card's starting data (payments:record)
  const [payDirty, setPayDirty] = useState(false)  // the Payment card has unsaved edits
  const [pane, setPane] = useState('checklist')  // phones: which half shows (checklist / payment + hold)
  const [confirm, confirmDialog] = useConfirm()
  const { can } = useAuth()
  const [siteLinkOpen, setSiteLinkOpen] = useState(false)
  // Admins may save the Inverter step without its serial number (added later).
  const serialRequired = !can(PERM.INVERTER_NO_SERIAL)
  const changedRef = useRef(false)
  const backdropDownRef = useRef(false)        // the mouse went down on the backdrop
  const savedSerialsRef = useRef('')           // JSON snapshot of last-saved serials

  async function load() {
    setLoading(true)
    try {
      const res = await getInstallation(customer.id)
      const data = res.data.data
      const s = data.steps
      syncSteps(s)
      setPayData(data)
      const sr = {
        INVERTER_SR_NO: data.INVERTER_SR_NO || '',
      }
      setSerials(sr)
      savedSerialsRef.current = JSON.stringify(sr)
      setInstallationDate(data.INSTALLATION_DATE || '')
      setHold({ on_hold: !!data.on_hold, hold: data.hold || null })
    } catch {
      toast.error('Failed to load installation steps')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    load()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [customer.id])

  // What still has unsaved edits: the Payment card, and each step / group
  // whose Save button is showing.
  function unsavedParts() {
    const parts = []
    if (payDirty) parts.push('Payment')
    toItems(steps).forEach((item) => {
      if (item.type === 'group' ? groupDirty(item) : stepDirty(item.step)) {
        parts.push(item.type === 'group' ? item.label : item.step.label)
      }
    })
    return parts
  }

  // Closing (X, Done, clicking outside) asks first when something isn't saved.
  async function handleClose() {
    const parts = unsavedParts()
    if (parts.length) {
      const ok = await confirm({
        title: 'Discard unsaved changes?',
        tone: 'danger',
        confirmLabel: 'Discard changes',
        cancelLabel: 'Keep editing',
        body: (
          <div>
            <p>These changes for <b>{customer.CONSUMER_NAME}</b> are not saved yet:</p>
            <ul className="mt-2 list-disc pl-5 space-y-0.5">
              {parts.map((p) => <li key={p} className="font-medium text-gray-900 dark:text-gray-100">{p}</li>)}
            </ul>
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">Choose Keep editing and press Save on each to keep them.</p>
          </div>
        ),
      })
      if (!ok) return
    }
    if (changedRef.current) onChanged?.()
    onClose()
  }

  // Reset all checklist edit state from server steps.
  function syncSteps(s) {
    setSteps(s)
    const e = {}
    s.forEach((step) => {
      e[step.key] = {
        status: step.status,
        completed_date: step.completed_date || '',
        performed_by: step.performed_by || '',
      }
    })
    setEdits(e)
    const g = {}
    toItems(s).forEach((it) => {
      if (it.type === 'group') g[it.key] = groupShared(it.steps)
    })
    setGroupEdits(g)
  }

  // The step as this window showed it: sent as `base`, so the server refuses
  // a save over a change someone else made meanwhile (services/work_steps.py).
  const seen = (st) => ({
    status: st?.status || 'pending',
    completed_date: st?.completed_date || null,
    performed_by: st?.performed_by || null,
    tick_id: st?.tick_id || null,
  })

  // 409 {conflict: "steps", steps}: someone else changed these steps. Show
  // them as they are now (other unsaved edits stay) and say so.
  function showLatest(err, keys) {
    const fresh = err?.response?.data?.steps
    if (err?.response?.status !== 409 || !Array.isArray(fresh)) return false
    const byKey = Object.fromEntries(fresh.map((st) => [st.key, st]))
    const merged = steps.map((st) => (byKey[st.key] ? { ...st, ...byKey[st.key] } : st))
    setSteps(merged)
    setEdits((prev) => {
      const next = { ...prev }
      keys.forEach((k) => {
        const st = byKey[k]
        if (st) next[k] = { status: st.status, completed_date: st.completed_date || '', performed_by: st.performed_by || '' }
      })
      return next
    })
    toItems(merged).forEach((it) => {
      if (it.type === 'group' && it.steps.some((m) => keys.includes(m.key))) {
        setGroupEdits((prev) => ({ ...prev, [it.key]: groupShared(it.steps) }))
      }
    })
    changedRef.current = true
    toast.error(err.response.data.detail, { duration: 7000 })
    return true
  }

  function patchGroup(gkey, field, value) {
    setGroupEdits((prev) => ({ ...prev, [gkey]: { ...prev[gkey], [field]: value } }))
  }

  function toggleGroupMember(gkey, key) {
    const markingDone = edits[key]?.status !== 'done'
    setEdits((prev) => ({
      ...prev,
      [key]: { ...prev[key], status: markingDone ? 'done' : 'pending' },
    }))
    // Prefill today's date when the first member is ticked.
    if (markingDone && !groupEdits[gkey]?.completed_date) patchGroup(gkey, 'completed_date', today())
  }

  async function saveGroup(item) {
    const g = groupEdits[item.key] || {}
    const anyDone = item.steps.some((m) => edits[m.key]?.status === 'done')
    const dateProblem = anyDone ? workDayProblem(g.completed_date, groupShared(item.steps).completed_date) : ''
    if (dateProblem) {
      toast.error(`${item.label}: ${dateProblem}`)
      return
    }
    setSaving((prev) => ({ ...prev, [item.key]: true }))
    try {
      const res = await updateInstallationGroup(customer.id, item.key, {
        done_keys: item.steps.filter((m) => edits[m.key]?.status === 'done').map((m) => m.key),
        completed_date: g.completed_date || null,
        performed_by: g.performed_by || null,
        base: Object.fromEntries(item.steps.map((m) => [m.key, seen(m)])),
      })
      changedRef.current = true
      setInstallationDate(res.data.data.INSTALLATION_DATE || '')
      // Other cards may hold unsaved edits; keep them, refresh only this group.
      const fresh = res.data.data.steps
      setSteps(fresh)
      const members = fresh.filter((st) => st.group === item.key)
      setEdits((prev) => {
        const next = { ...prev }
        members.forEach((m) => {
          next[m.key] = { status: m.status, completed_date: m.completed_date || '', performed_by: m.performed_by || '' }
        })
        return next
      })
      setGroupEdits((prev) => ({ ...prev, [item.key]: groupShared(members) }))
      toast.success(`${item.label} updated`)
    } catch (err) {
      if (showLatest(err, item.steps.map((m) => m.key))) return
      toast.error(err.response?.data?.detail || 'Failed to update steps')
    } finally {
      setSaving((prev) => ({ ...prev, [item.key]: false }))
    }
  }

  function patch(key, field, value) {
    setEdits((prev) => ({ ...prev, [key]: { ...prev[key], [field]: value } }))
  }

  function toggleDone(key) {
    setEdits((prev) => {
      const cur = prev[key]
      const nextStatus = cur.status === 'done' ? 'pending' : 'done'
      return {
        ...prev,
        [key]: {
          ...cur,
          status: nextStatus,
          // Prefill today's date when marking done with no date yet.
          completed_date:
            nextStatus === 'done' && !cur.completed_date ? today() : cur.completed_date,
        },
      }
    })
  }

  async function save(key) {
    const e = edits[key]
    const step = steps.find((st) => st.key === key)
    const stepDirty =
      e.status !== step?.status ||
      (e.completed_date || '') !== (step?.completed_date || '') ||
      (e.performed_by || '') !== (step?.performed_by || '')
    const dateProblem = e.status === 'done' ? workDayProblem(e.completed_date, step?.completed_date || '') : ''
    if (dateProblem) {
      toast.error(`${step?.label}: ${dateProblem}`)
      return
    }
    // A ticked Inverter step can't be saved without its serial number.
    if (serialRequired && key === INVERTER_STEP && e.status === 'done' && !serials.INVERTER_SR_NO.trim()) {
      setSerialMissing(true)
      toast.error('Enter the inverter serial number')
      return
    }
    setSaving((prev) => ({ ...prev, [key]: true }))
    try {
      // The Inverter step also carries the inverter serial number.
      if (key === INVERTER_STEP && e.status === 'done' && serialsDirty) {
        const ok = await saveSerials()
        if (!ok) return
        if (!stepDirty) {
          toast.success('Inverter serial number saved')
          return
        }
      }
      const res = await updateInstallationStep(customer.id, key, {
        status: e.status,
        completed_date: e.completed_date || null,
        // A task without "Done by" sends none, so the server keeps what it has.
        ...(step?.workers ? { performed_by: e.performed_by || null } : {}),
        base: seen(step),
      })
      changedRef.current = true
      const fresh = res.data.data.steps
      setSteps(fresh)
      // Marking the Inverter / Solar Panel Installation steps done (or clearing
      // their dates) re-derives the installation date server-side.
      setInstallationDate(res.data.data.INSTALLATION_DATE || '')
      // Re-sync this row from server (e.g. cleared fields when set back to pending).
      const updated = fresh.find((s) => s.key === key)
      if (updated) {
        setEdits((prev) => ({
          ...prev,
          [key]: {
            status: updated.status,
            completed_date: updated.completed_date || '',
            performed_by: updated.performed_by || '',
          },
        }))
      }
      toast.success('Step updated')
    } catch (err) {
      if (showLatest(err, [key])) return
      toast.error(err.response?.data?.detail || 'Failed to update step')
    } finally {
      setSaving((prev) => ({ ...prev, [key]: false }))
    }
  }

  // The inverter serial is entered under the Inverter Installation step and
  // saved with it (its own endpoint). Returns false if the save failed.
  async function saveSerials() {
    try {
      const res = await updateInstallationSerials(customer.id, {
        INVERTER_SR_NO: serials.INVERTER_SR_NO.trim(),
      })
      changedRef.current = true
      const sr = { INVERTER_SR_NO: res.data.data.INVERTER_SR_NO || '' }
      setSerials(sr)
      savedSerialsRef.current = JSON.stringify(sr)
      return true
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Failed to save the inverter serial number')
      return false
    }
  }

  const doneCount = steps.filter((s) => s.status === 'done').length
  const serialsDirty = JSON.stringify(serials) !== savedSerialsRef.current

  function stepDirty(step) {
    const e = edits[step.key] || {}
    return (
      e.status !== step.status ||
      (e.completed_date || '') !== (step.completed_date || '') ||
      (e.performed_by || '') !== (step.performed_by || '') ||
      (step.key === INVERTER_STEP && e.status === 'done' && serialsDirty)
    )
  }

  function groupDirty(item) {
    const g = groupEdits[item.key] || {}
    const anyDone = item.steps.some((m) => edits[m.key]?.status === 'done')
    const saved = groupShared(item.steps)
    return (
      item.steps.some((m) => (edits[m.key]?.status || m.status) !== m.status) ||
      (anyDone &&
        ((g.completed_date || '') !== saved.completed_date ||
          (g.performed_by || '') !== saved.performed_by))
    )
  }

  function renderStep(step) {
    const e = edits[step.key] || {}
    const done = e.status === 'done'
    const isInverter = step.key === INVERTER_STEP
    const dirty = stepDirty(step)
    const serialBad = serialMissing && !serials.INVERTER_SR_NO.trim()
    return (
      <div
        key={step.key}
        className={`flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 rounded-xl border transition-colors ${dirty
          ? 'border-amber-300 bg-amber-50/50 dark:border-amber-400/40 dark:bg-amber-500/5'
          : done
            ? 'border-emerald-200/80 bg-emerald-50/40 dark:border-emerald-500/20 dark:bg-emerald-500/[0.07]'
            : 'border-gray-200 bg-white dark:border-white/10 dark:bg-white/[0.02]'}`}
      >
        <button
          onClick={() => toggleDone(step.key)}
          title={done ? 'Mark as pending' : 'Mark as done'}
          aria-pressed={done}
          className={`w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 transition-colors ${done
            ? 'bg-emerald-500 text-white hover:bg-emerald-600'
            : 'border-2 border-gray-300 text-transparent hover:border-emerald-400 hover:text-emerald-400 dark:border-white/20'}`}
        >
          <Check className="w-4 h-4" strokeWidth={3} />
        </button>

        <div className="min-w-[8rem] flex-1">
          <p className={`text-[13.5px] font-semibold ${done ? 'text-gray-900 dark:text-gray-100' : 'text-gray-700 dark:text-gray-200'}`}>{step.label}</p>
          {!done && <p className="text-[11.5px] text-gray-400 dark:text-gray-500">Pending</p>}
        </div>

        {done && (
          <div className="flex flex-wrap items-center gap-2">
            <DoneDetails
              date={e.completed_date}
              person={e.performed_by}
              workers={step.workers}
              onDate={(v) => patch(step.key, 'completed_date', v)}
              onPerson={(v) => patch(step.key, 'performed_by', v)}
            />
          </div>
        )}

        {dirty && <SaveButton onClick={() => save(step.key)} saving={!!saving[step.key]} />}

        {isInverter && done && (
          <div className="basis-full pl-10">
            <label className={`${smallField} w-full ${serialBad ? '!border-red-400 dark:!border-red-500/60' : ''}`}>
              <Hash className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
              <input
                type="text"
                required={serialRequired}
                value={serials.INVERTER_SR_NO}
                onChange={(ev) => setSerials({ INVERTER_SR_NO: ev.target.value })}
                placeholder={serialRequired
                  ? 'Inverter serial number * (comma-separated if more than one)'
                  : 'Inverter serial number (optional for admin; comma-separated if more than one)'}
                className="w-full bg-transparent text-[12.5px] text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none"
              />
            </label>
            {serialBad && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400">Required to save the Inverter Installation step.</p>
            )}
          </div>
        )}
      </div>
    )
  }

  function renderGroup(item) {
    const g = groupEdits[item.key] || {}
    const doneMembers = item.steps.filter((m) => edits[m.key]?.status === 'done')
    const allDone = doneMembers.length === item.steps.length
    const anyDone = doneMembers.length > 0
    const dirty = groupDirty(item)
    return (
      <div
        key={`group-${item.key}`}
        className={`px-3 py-2.5 rounded-xl border transition-colors ${dirty
          ? 'border-amber-300 bg-amber-50/50 dark:border-amber-400/40 dark:bg-amber-500/5'
          : allDone
            ? 'border-emerald-200/80 bg-emerald-50/40 dark:border-emerald-500/20 dark:bg-emerald-500/[0.07]'
            : 'border-gray-200 bg-white dark:border-white/10 dark:bg-white/[0.02]'}`}
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span
            className={`w-7 h-7 rounded-lg flex items-center justify-center flex-shrink-0 text-[11px] font-bold tabular-nums ${allDone
              ? 'bg-emerald-500 text-white'
              : anyDone
                ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300'
                : 'border-2 border-gray-300 text-gray-400 dark:border-white/20'}`}
            title={`${doneMembers.length} of ${item.steps.length} done`}
          >
            {allDone ? <Check className="w-4 h-4" strokeWidth={3} /> : `${doneMembers.length}/${item.steps.length}`}
          </span>
          <div className="min-w-[8rem] flex-1">
            <p className="text-[13.5px] font-semibold text-gray-900 dark:text-gray-100">{item.label}</p>
            <p className="text-[11.5px] text-gray-400 dark:text-gray-500">
              {allDone ? 'All done' : `${doneMembers.length} of ${item.steps.length} done · tick each part below`}
            </p>
          </div>
          {anyDone && (
            <div className="flex flex-wrap items-center gap-2">
              <DoneDetails
                date={g.completed_date}
                person={g.performed_by}
                workers={item.steps[0]?.workers}
                onDate={(v) => patchGroup(item.key, 'completed_date', v)}
                onPerson={(v) => patchGroup(item.key, 'performed_by', v)}
              />
            </div>
          )}
          {dirty && <SaveButton onClick={() => saveGroup(item)} saving={!!saving[item.key]} />}
        </div>

        {/* One tick per part */}
        <div className="mt-2 pl-10 flex flex-wrap gap-1.5">
          {item.steps.map((m) => {
            const done = edits[m.key]?.status === 'done'
            return (
              <button
                key={m.key}
                onClick={() => toggleGroupMember(item.key, m.key)}
                title={done ? 'Mark as pending' : 'Mark as done'}
                aria-pressed={done}
                className={`inline-flex items-center gap-1.5 h-7 pl-1.5 pr-2.5 rounded-lg border text-[12px] font-medium transition-colors ${done
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-200'
                  : 'border-gray-200 bg-white text-gray-600 hover:border-emerald-300 dark:border-white/10 dark:bg-[#16201b] dark:text-gray-300'}`}
              >
                <span className={`w-4 h-4 rounded flex items-center justify-center flex-shrink-0 ${done ? 'bg-emerald-500 text-white' : 'border border-gray-300 dark:border-white/20'}`}>
                  {done && <Check className="w-3 h-3" strokeWidth={3} />}
                </span>
                {chipLabel(m.label)}
              </button>
            )
          })}
        </div>
      </div>
    )
  }

  // The header's facts about the customer: from the row that opened the
  // window (Installations has them all; other pages may pass only the name),
  // else from this window's own answer.
  const info = { ...(payData?.receipt_customer || {}), ...customer }
  const dealer = customer.DEALER_NAME ?? payData?.DEALER_NAME
  const phone = info.CONSUMER_PHONE
  const facts = [
    phone && { Icon: Phone, text: phone, href: `tel:${phone}`, title: 'Call' },
    info.CONSUMER_NO && { Icon: Hash, text: info.CONSUMER_NO, title: 'Consumer no' },
    info.INSTALLATION_CITY && { Icon: MapPin, text: info.INSTALLATION_CITY, title: 'City' },
    dealer && { Icon: Store, text: dealer, title: 'Dealer' },
    equipmentLine(info) && { Icon: Zap, text: equipmentLine(info), title: 'Inverter · panels' },
  ].filter(Boolean)

  const items = toItems(steps)
  const stages = toStages(items)
  const doneOf = (stage) => {
    const keys = stage.items.flatMap((it) => (it.type === 'group' ? it.steps.map((m) => m.key) : [it.key]))
    return [steps.filter((st) => keys.includes(st.key) && st.status === 'done').length, keys.length]
  }
  const hasSide = canPayments || canHold
  const unsaved = loading ? [] : unsavedParts()

  return (
    <>
    {/* Closes only on a click that starts AND ends on the backdrop: dragging to
        select text in a field and letting go outside the window doesn't close it. */}
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-0 sm:p-4"
      onMouseDown={(e) => { backdropDownRef.current = e.target === e.currentTarget }}
      onClick={(e) => {
        const fromBackdrop = backdropDownRef.current && e.target === e.currentTarget
        backdropDownRef.current = false
        if (fromBackdrop) handleClose()
      }}
    >
      <div
        className={`bg-gray-50 dark:bg-[#121a16] sm:rounded-2xl shadow-2xl w-full ${hasSide ? 'max-w-6xl' : 'max-w-3xl'} h-full sm:h-[min(92vh,880px)] flex flex-col overflow-hidden`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label={`Manage ${customer.CONSUMER_NAME || 'customer'}`}
      >
        {/* Header: who, the facts staff need, progress */}
        <div className="flex items-start gap-4 px-4 sm:px-6 py-4 bg-white dark:bg-[#16201b] border-b border-gray-200 dark:border-white/10">
          {!loading && steps.length > 0 && <ProgressRing done={doneCount} total={steps.length} />}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-bold tracking-tight text-gray-900 dark:text-gray-100 truncate">{customer.CONSUMER_NAME || 'Customer'}</h2>
              {hold.on_hold && (
                <span className="text-[11px] font-semibold px-1.5 py-px rounded border bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-500/10 dark:text-sky-300 dark:border-sky-500/20">On hold</span>
              )}
            </div>
            {facts.length > 0 && (
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px] text-gray-600 dark:text-gray-300">
                {facts.map((fact) => {
                  const { Icon, text, href, title } = fact
                  const body = (<><Icon className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />{text}</>)
                  return href ? (
                    <a key={title} href={href} title={title} className="inline-flex items-center gap-1.5 hover:text-[#1a3a2a] dark:hover:text-emerald-300 tabular-nums">{body}</a>
                  ) : (
                    <span key={title} title={title} className="inline-flex items-center gap-1.5 min-w-0 tabular-nums">{body}</span>
                  )
                })}
              </div>
            )}
            {!loading && (
              <p className="mt-1.5 inline-flex items-center gap-1.5 text-[12px]">
                <CalendarCheck className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                {installationDate ? (
                  <span className="text-gray-600 dark:text-gray-300">
                    Installed on <span className="font-semibold text-emerald-700 dark:text-emerald-300">{fmtDate(installationDate)}</span>
                  </span>
                ) : (
                  <span className="text-amber-700 dark:text-amber-400">
                    Installation date not set — mark the Inverter or Solar Panel step done
                  </span>
                )}
              </p>
            )}
          </div>
          {can(PERM.SITE_REVIEW) && (
            <button
              type="button"
              onClick={() => setSiteLinkOpen(true)}
              title="Send workers the site link (scan serials, add photos)"
              className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-gray-200 dark:border-white/10 text-[12.5px] text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/5"
            >
              <Link2 className="w-3.5 h-3.5" /> Site link
            </button>
          )}
          <button
            onClick={handleClose}
            aria-label="Close"
            className="p-1.5 -mr-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Phones / tablets: one pane at a time */}
        {hasSide && (
          <div role="tablist" className="lg:hidden flex px-4 bg-white dark:bg-[#16201b] border-b border-gray-200 dark:border-white/10">
            {[
              { key: 'checklist', label: 'Checklist', Icon: ListChecks },
              { key: 'side', label: canPayments ? (canHold ? 'Payment & hold' : 'Payment') : 'On hold', Icon: IndianRupee },
            ].map((tab) => {
              const { key, label, Icon } = tab
              return (
              <button
                key={key}
                role="tab"
                aria-selected={pane === key}
                onClick={() => setPane(key)}
                className={`flex items-center gap-1.5 h-10 px-3 border-b-2 text-[13px] font-semibold ${pane === key
                  ? 'border-[#1a3a2a] text-[#1a3a2a] dark:border-emerald-400 dark:text-emerald-300'
                  : 'border-transparent text-gray-500 dark:text-gray-400'}`}
              >
                <Icon className="w-4 h-4" />
                {label}
              </button>
              )
            })}
          </div>
        )}

        {/* Body: checklist | payment + hold — each scrolls on its own */}
        <div className="flex-1 min-h-0 flex">
          <div className={`flex-1 min-w-0 overflow-y-auto ${hasSide && pane !== 'checklist' ? 'hidden lg:block' : ''}`}>
            {loading ? (
              <div className="flex items-center justify-center py-16 text-gray-400">
                <Loader2 className="w-6 h-6 animate-spin" />
              </div>
            ) : (
              <div className="px-4 sm:px-6 py-4 space-y-5">
                {stages.map((stage) => {
                  const [d, t] = doneOf(stage)
                  return (
                    <section key={stage.key}>
                      <div className="flex items-center gap-2 mb-2">
                        <h3 className="text-[11.5px] font-bold uppercase tracking-wider text-gray-500 dark:text-gray-400">{stage.label}</h3>
                        <span className={`text-[11px] font-semibold px-1.5 py-px rounded-full tabular-nums ${d === t
                          ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                          : 'bg-gray-200/70 text-gray-600 dark:bg-white/10 dark:text-gray-300'}`}
                        >
                          {d}/{t}
                        </span>
                        <div className="flex-1 h-px bg-gray-200 dark:bg-white/10" />
                      </div>
                      <div className="space-y-1.5">
                        {stage.items.map((item) => (item.type === 'group' ? renderGroup(item) : renderStep(item.step)))}
                      </div>
                    </section>
                  )
                })}
              </div>
            )}
          </div>

          {hasSide && (
            <aside className={`w-full lg:w-[400px] xl:w-[430px] flex-shrink-0 overflow-y-auto lg:border-l border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b] ${pane !== 'side' ? 'hidden lg:block' : ''}`}>
              {!loading && (
                <div className="p-4 sm:p-5 space-y-4">
                  {/* Payment — admin + installation staff (payments:record; only admins remove saved payments) */}
                  {canPayments && payData && (
                    <PaymentCard
                      key={customer.id}
                      customer={customer}
                      initial={payData}
                      onChange={() => { changedRef.current = true }}
                      onDirtyChange={setPayDirty}
                    />
                  )}
                  {/* On hold — admin only, last so it isn't clicked by mistake */}
                  {canHold && (
                    <HoldSection
                      customerId={customer.id}
                      onHold={hold.on_hold}
                      hold={hold.hold}
                      onSaved={(data) => { setHold({ on_hold: !!data.on_hold, hold: data.hold || null }); changedRef.current = true }}
                    />
                  )}
                </div>
              )}
            </aside>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center gap-3 px-4 sm:px-6 py-3 bg-white dark:bg-[#16201b] border-t border-gray-200 dark:border-white/10">
          <p className="flex-1 min-w-0 text-[12px] truncate">
            {unsaved.length ? (
              <span className="text-amber-700 dark:text-amber-400 font-medium">
                Not saved yet: {unsaved.join(', ')}
              </span>
            ) : (
              <span className="text-gray-400 dark:text-gray-500">Tick a step, then press its Save. Each step saves on its own.</span>
            )}
          </p>
          <button
            onClick={handleClose}
            className="h-9 px-4 text-[13px] font-semibold rounded-lg border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-white/10 transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
    {confirmDialog}
    {siteLinkOpen && <SiteLinkModal customerId={customer.id} onClose={() => setSiteLinkOpen(false)} />}
    </>
  )
}
