import { useState, useEffect, useRef } from 'react'
import { X, Check, Loader2, Calendar, User, Save, Hash, CalendarCheck } from 'lucide-react'
import {
  getInstallation, updateInstallationStep, updateInstallationGroup, updateInstallationSerials,
} from '../api/installations'
import toast from 'react-hot-toast'

import { fmtDate } from '../utils/format'
import HoldSection from './HoldSection'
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

// `workers` = the names offered for this task (from the server, sorted A–Z:
// every active worker in the Workers list for site work, Ayush for Documents
// Ready); null = the task has no "Done by" (DCR, RTS, net meter, subsidy), so
// only the date shows. A name saved before the lists stays
// selectable so editing the date doesn't lose it.
function DoneDetails({ date, person, workers, onDate, onPerson }) {
  return (
    <div className={`mt-3 grid grid-cols-1 gap-2 ${workers ? 'sm:grid-cols-2' : ''}`}>
      <label className="flex items-center gap-2 px-2.5 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b]">
        <Calendar className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
        <input
          type="date"
          min={EARLIEST_WORK_DAY}
          max={localToday()}
          value={date || ''}
          onChange={(ev) => onDate(ev.target.value)}
          className="w-full bg-transparent text-sm text-gray-700 dark:text-gray-200 focus:outline-none"
        />
      </label>
      {workers && (
        <div className="flex items-center gap-2 px-2.5 py-2 rounded-lg border border-gray-200 dark:border-white/10 bg-white dark:bg-[#16201b]">
          <User className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
          <select
            value={person || ''}
            onChange={(ev) => onPerson(ev.target.value)}
            className="w-full bg-transparent text-sm text-gray-700 dark:text-gray-200 focus:outline-none cursor-pointer"
          >
            <option value="">Done by (select)</option>
            {workers.map((name) => (
              <option key={name} value={name}>{name}</option>
            ))}
            {person && !workers.includes(person) && <option value={person}>{person}</option>}
          </select>
        </div>
      )}
    </div>
  )
}

function SaveButton({ onClick, saving }) {
  return (
    <div className="mt-3">
      <button
        onClick={onClick}
        disabled={saving}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 transition-colors"
      >
        {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Save className="w-3.5 h-3.5" />}
        Save
      </button>
    </div>
  )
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
  const [confirm, confirmDialog] = useConfirm()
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
    if (key === INVERTER_STEP && e.status === 'done' && !serials.INVERTER_SR_NO.trim()) {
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
    return (
      <div
        key={step.key}
        className={`rounded-xl border p-4 transition-colors ${done ? 'border-emerald-200 bg-emerald-50/40 dark:border-emerald-500/20 dark:bg-emerald-500/10' : 'border-gray-200 bg-gray-50/60 dark:border-white/10 dark:bg-white/5'}`}
      >
        <div className="flex items-start gap-3">
          <button
            onClick={() => toggleDone(step.key)}
            title={done ? 'Mark as pending' : 'Mark as done'}
            className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 transition-colors ${done ? 'bg-emerald-500 text-white' : 'bg-gray-100 text-gray-400 hover:bg-gray-200 dark:bg-white/10 dark:text-gray-400 dark:hover:bg-white/20'}`}
          >
            <Check className="w-5 h-5" />
          </button>

          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <p className="text-sm font-semibold text-gray-800 dark:text-gray-100">{step.label}</p>
              <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${done ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300' : 'bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400'}`}>
                {done ? 'Done' : 'Pending'}
              </span>
            </div>

            {done && (
              <DoneDetails
                date={e.completed_date}
                person={e.performed_by}
                workers={step.workers}
                onDate={(v) => patch(step.key, 'completed_date', v)}
                onPerson={(v) => patch(step.key, 'performed_by', v)}
              />
            )}

            {isInverter && done && (
              <div className="mt-2">
                <label className={`flex items-center gap-2 px-2.5 py-2 rounded-lg border bg-white dark:bg-[#16201b] ${serialMissing && !serials.INVERTER_SR_NO.trim() ? 'border-red-400 dark:border-red-500/60' : 'border-gray-200 dark:border-white/10'}`}>
                  <Hash className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                  <input
                    type="text"
                    required
                    value={serials.INVERTER_SR_NO}
                    onChange={(ev) => setSerials({ INVERTER_SR_NO: ev.target.value })}
                    placeholder="Inverter serial number * (comma-separated if more than one)"
                    className="w-full bg-transparent text-sm text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none"
                  />
                </label>
                {serialMissing && !serials.INVERTER_SR_NO.trim() && (
                  <p className="mt-1 text-xs text-red-600 dark:text-red-400">Required to save the Inverter Installation step.</p>
                )}
              </div>
            )}

            {dirty && <SaveButton onClick={() => save(step.key)} saving={!!saving[step.key]} />}
          </div>
        </div>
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
        className={`rounded-xl border p-4 transition-colors ${allDone ? 'border-emerald-200 bg-emerald-50/40 dark:border-emerald-500/20 dark:bg-emerald-500/10' : 'border-gray-200 bg-gray-50/60 dark:border-white/10 dark:bg-white/5'}`}
      >
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-semibold text-gray-800 dark:text-gray-100">{item.label}</p>
          <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${allDone ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300' : anyDone ? 'bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300' : 'bg-gray-100 text-gray-500 dark:bg-white/10 dark:text-gray-400'}`}>
            {allDone ? 'Done' : `${doneMembers.length}/${item.steps.length} done`}
          </span>
        </div>

        {/* One checkbox per step, laid out horizontally */}
        <div className="mt-3 flex flex-wrap gap-2">
          {item.steps.map((m) => {
            const done = edits[m.key]?.status === 'done'
            return (
              <button
                key={m.key}
                onClick={() => toggleGroupMember(item.key, m.key)}
                title={done ? 'Mark as pending' : 'Mark as done'}
                className={`inline-flex items-center gap-1.5 pl-1.5 pr-2.5 py-1.5 rounded-lg border text-xs font-medium transition-colors ${done ? 'border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-200' : 'border-gray-200 bg-white text-gray-600 hover:bg-gray-100 dark:border-white/10 dark:bg-[#16201b] dark:text-gray-300 dark:hover:bg-white/10'}`}
              >
                <span className={`w-4 h-4 rounded flex items-center justify-center flex-shrink-0 ${done ? 'bg-emerald-500 text-white' : 'border border-gray-300 dark:border-white/20'}`}>
                  {done && <Check className="w-3 h-3" />}
                </span>
                {chipLabel(m.label)}
              </button>
            )
          })}
        </div>

        {anyDone && (
          <DoneDetails
            date={g.completed_date}
            person={g.performed_by}
            workers={item.steps[0]?.workers}
            onDate={(v) => patchGroup(item.key, 'completed_date', v)}
            onPerson={(v) => patchGroup(item.key, 'performed_by', v)}
          />
        )}

        {dirty && <SaveButton onClick={() => saveGroup(item)} saving={!!saving[item.key]} />}
      </div>
    )
  }

  return (
    <>
    {/* Closes only on a click that starts AND ends on the backdrop: dragging to
        select text in a field and letting go outside the window doesn't close it. */}
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onMouseDown={(e) => { backdropDownRef.current = e.target === e.currentTarget }}
      onClick={(e) => {
        const fromBackdrop = backdropDownRef.current && e.target === e.currentTarget
        backdropDownRef.current = false
        if (fromBackdrop) handleClose()
      }}
    >
      <div
        className="bg-white dark:bg-[#16201b] rounded-2xl shadow-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between px-6 py-5 border-b border-gray-100 dark:border-white/10">
          <div>
            <h2 className="text-lg font-bold text-gray-900 dark:text-gray-100">Installation Progress</h2>
            <p className="text-sm text-gray-500 dark:text-gray-400 mt-0.5">
              {customer.CONSUMER_NAME}
              {steps.length > 0 && (
                <span className="ml-2 text-gray-400 dark:text-gray-500">· {doneCount}/{steps.length} done</span>
              )}
            </p>
          </div>
          <button onClick={handleClose} className="p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-white/10 text-gray-400 dark:text-gray-500 hover:text-gray-600 dark:hover:text-gray-300">
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Payment — admin + installation staff (payments:record; only admins remove saved payments) */}
        {!loading && canPayments && payData && (
          <div className="px-6 pt-6">
            <PaymentCard
              key={customer.id}
              customer={customer}
              initial={payData}
              onChange={() => { changedRef.current = true }}
              onDirtyChange={setPayDirty}
            />
          </div>
        )}

        {/* Steps */}
        <div className="p-6 space-y-3">
          {!loading && (
            <div className="flex items-center justify-between gap-2 pb-1">
              <p className="text-sm font-semibold text-gray-800 dark:text-gray-100">Installation Checklist</p>
              <span className="inline-flex items-center gap-1.5 text-xs">
                <CalendarCheck className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
                {installationDate ? (
                  <span className="text-gray-600 dark:text-gray-300">
                    Installation date: <span className="font-semibold text-emerald-700 dark:text-emerald-300">{fmtDate(installationDate)}</span>
                  </span>
                ) : (
                  <span className="text-amber-600 dark:text-amber-400">
                    Not set — mark the Inverter or Solar Panel Installation step done
                  </span>
                )}
              </span>
            </div>
          )}
          {loading ? (
            <div className="flex items-center justify-center py-10 text-gray-400">
              <Loader2 className="w-6 h-6 animate-spin" />
            </div>
          ) : (
            toItems(steps).map((item) =>
              item.type === 'group' ? renderGroup(item) : renderStep(item.step)
            )
          )}
        </div>

        {/* On hold — admin only, last so it isn't clicked by mistake */}
        {!loading && canHold && (
          <HoldSection
            customerId={customer.id}
            onHold={hold.on_hold}
            hold={hold.hold}
            onSaved={(data) => { setHold({ on_hold: !!data.on_hold, hold: data.hold || null }); changedRef.current = true }}
          />
        )}

        {/* Footer */}
        <div className="px-6 py-4 border-t border-gray-100 dark:border-white/10 flex items-center justify-end">
          <button
            onClick={handleClose}
            className="px-4 py-2 text-sm font-medium rounded-xl border border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-white/10 transition-colors"
          >
            Done
          </button>
        </div>
      </div>
    </div>
    {confirmDialog}
    </>
  )
}
