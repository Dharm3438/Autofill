import { useState, useEffect, useRef } from 'react'
import {
  X, Check, Link2, Loader2, Calendar, User, Save, Hash, CalendarCheck, Phone, MapPin, Zap, Store, ListChecks, IndianRupee,
} from 'lucide-react'
import {
  getInstallation, updateInstallationChecklist, updateInstallationSerials,
} from '../api/installations'
import toast from 'react-hot-toast'

import { fmtDate } from '../utils/format'
import HoldSection from './HoldSection'
import PaymentCard from './PaymentCard'
import { useConfirm } from '../utils/useConfirm'
import { EARLIEST_WORK_DAY, localToday, workDayProblem } from '../utils/workDay'
import { adoptSteps as adoptStepsPlan, groupShared, toItems } from '../utils/stepEdits'

// The checklist step that carries the inverter serial number box.
const INVERTER_STEP = 'inverter'

// The user's local calendar day (not toISOString(), which is UTC).
const today = localToday

// Shorter chip labels inside a group ("ACDB Installation" → "ACDB").
const chipLabel = (label) => label.replace(/ Installation$/, '')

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

// Steps the app ticked by itself carry a badge (like "From Tally" on
// payments), so nobody unticks them by mistake; unticking asks first.
const AUTO_SOURCES = {
  site: { label: 'From site link', why: 'photos sent from the worker\'s site link' },
  signing: { label: 'From signing', why: 'the customer signing the documents' },
  dcr: { label: 'From DCR upload', why: 'the DCR being uploaded' },
}
const autoSource = (st) => (st?.status === 'done' ? AUTO_SOURCES[st.source] : null)

function SourceBadge({ step }) {
  const src = autoSource(step)
  if (!src) return null
  // ticked_at is UTC: show the local (India) day.
  const when = step.ticked_at ? new Date(step.ticked_at).toLocaleDateString('en-GB').replaceAll('/', '-') : ''
  return (
    <span title={`Ticked by the app${when ? ` on ${when}` : ''}: ${src.why}`}
      className="inline-flex items-center gap-1 rounded-full bg-sky-50 text-sky-700 ring-1 ring-sky-200 px-2 py-0.5 text-[10.5px] font-semibold dark:bg-sky-500/10 dark:text-sky-300 dark:ring-sky-500/30">
      <Link2 className="w-3 h-3" /> {src.label}
    </span>
  )
}

export default function InstallationModal({ customer, canPayments = false, canHold = false, onClose, onChanged }) {
  const [steps, setSteps] = useState([])      // server truth (with labels)
  const [edits, setEdits] = useState({})      // step key -> { status, completed_date, performed_by }
  const [groupEdits, setGroupEdits] = useState({})  // group key -> { completed_date, performed_by } (shared)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)  // the one checklist Save is running
  const [serials, setSerials] = useState({ INVERTER_SR_NO: '' })  // editable
  const [installationDate, setInstallationDate] = useState('')  // server-derived, read-only
  const [hold, setHold] = useState({ on_hold: false, hold: null })  // admin-only section
  const [payData, setPayData] = useState(null)  // the Payment card's starting data (payments:record)
  const [payDirty, setPayDirty] = useState(false)  // the Payment card has unsaved edits
  const [pane, setPane] = useState('checklist')  // phones: which half shows (checklist / payment + hold)
  const [confirm, confirmDialog] = useConfirm()
  const changedRef = useRef(false)
  const backdropDownRef = useRef(false)        // the mouse went down on the backdrop
  const savedSerialsRef = useRef('')           // JSON snapshot of last-saved serials
  const latestRef = useRef({ steps: [], edits: {}, groupEdits: {} })
  latestRef.current = { steps, edits, groupEdits }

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
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">Choose Keep editing and press Save to keep them.</p>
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

  // Take the server's checklist after a save or a 409 without losing anyone's
  // work (utils/stepEdits.js). Read now, after the server answered, not when
  // Save was pressed: other rows may have been edited meanwhile.
  function adoptSteps(fresh, taken = []) {
    const out = adoptStepsPlan(latestRef.current, fresh, taken)
    setSteps(fresh)
    setEdits(out.edits)
    setGroupEdits(out.groupEdits)
    return out.dropped
  }

  function sayDropped(dropped) {
    if (dropped.length) {
      toast.error(`Changed by someone else while you had it open, shown as it is now: ${dropped.join(', ')}. Check and save again.`,
        { duration: 8000 })
    }
  }

  // 409 {conflict: "steps", steps}: someone else changed these steps. Show
  // them as they are now (other unsaved edits stay) and say so.
  function showLatest(err, keys) {
    const fresh = err?.response?.data?.steps
    if (err?.response?.status !== 409 || !Array.isArray(fresh)) return false
    // Only the refused rows are shown as they are now; the other edits stay
    // (nothing was saved), ready for the next Save.
    if (err.response.data.keys?.length) keys = err.response.data.keys
    const byKey = Object.fromEntries(fresh.map((st) => [st.key, st]))
    const merged = latestRef.current.steps.map((st) => (byKey[st.key] ? { ...st, ...byKey[st.key] } : st))
    const dropped = adoptSteps(merged, keys)
    changedRef.current = true
    toast.error(err.response.data.detail, { duration: 7000 })
    sayDropped(dropped)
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

  // Unticking a step the app ticked (site link, signing, DCR) asks first.
  async function okToUntick(stepsGoing) {
    const auto = stepsGoing.filter(autoSource)
    if (!auto.length) return true
    return confirm({
      title: 'Untick a step the app ticked?',
      tone: 'danger',
      confirmLabel: 'Untick',
      body: (
        <div>
          <ul className="list-disc pl-5 space-y-0.5">
            {auto.map((st) => (
              <li key={st.key}><b>{st.label}</b>: {autoSource(st).label.toLowerCase()}{st.performed_by ? ` (${st.performed_by})` : ''}</li>
            ))}
          </ul>
          <p className="mt-2">It was ticked because of {autoSource(auto[0]).why}. Untick only if that work is really not done.</p>
        </div>
      ),
    })
  }

  // The one Save: every edited step and group goes in one request, all or
  // nothing (PUT /installations/{id}/steps). The inverter serial, when
  // changed, is saved first (its own endpoint).
  async function saveAll() {
    const items = toItems(steps)
    const dirtySteps = items.filter((it) => it.type === 'step' && stepDirty(it.step)).map((it) => it.step)
    const dirtyGroups = items.filter((it) => it.type === 'group' && groupDirty(it))
    if (!dirtySteps.length && !dirtyGroups.length) return

    for (const st of dirtySteps) {
      const e = edits[st.key]
      const problem = e.status === 'done' ? workDayProblem(e.completed_date, st.completed_date || '') : ''
      if (problem) { toast.error(`${st.label}: ${problem}`); return }
    }
    for (const it of dirtyGroups) {
      const g = groupEdits[it.key] || {}
      const anyDone = it.steps.some((m) => edits[m.key]?.status === 'done')
      const problem = anyDone ? workDayProblem(g.completed_date, groupShared(it.steps).completed_date) : ''
      if (problem) { toast.error(`${it.label}: ${problem}`); return }
    }
    const going = [
      ...dirtySteps.filter((st) => st.status === 'done' && edits[st.key]?.status !== 'done'),
      ...dirtyGroups.flatMap((it) => it.steps.filter((m) => m.status === 'done' && edits[m.key]?.status !== 'done')),
    ]
    if (!(await okToUntick(going))) return

    // A row whose only change is the inverter serial isn't a step change.
    const changed = (st) => {
      const e = edits[st.key] || {}
      return e.status !== st.status ||
        (e.completed_date || '') !== (st.completed_date || '') ||
        (e.performed_by || '') !== (st.performed_by || '')
    }
    const stepRows = dirtySteps.filter(changed)
    const keys = [...stepRows.map((st) => st.key), ...dirtyGroups.flatMap((it) => it.steps.map((m) => m.key))]
    setSaving(true)
    try {
      if (serialsDirty && edits[INVERTER_STEP]?.status === 'done') {
        if (!(await saveSerials())) return
        if (!keys.length) { toast.success('Inverter serial number saved'); return }
      }
      const res = await updateInstallationChecklist(customer.id, {
        steps: stepRows.map((st) => {
          const e = edits[st.key]
          return {
            key: st.key,
            status: e.status,
            completed_date: e.completed_date || null,
            // A task without "Done by" sends none, so the server keeps what it has.
            ...(st.workers ? { performed_by: e.performed_by || null } : {}),
            base: seen(st),
          }
        }),
        groups: dirtyGroups.map((it) => {
          const g = groupEdits[it.key] || {}
          return {
            key: it.key,
            done_keys: it.steps.filter((m) => edits[m.key]?.status === 'done').map((m) => m.key),
            completed_date: g.completed_date || null,
            performed_by: g.performed_by || null,
            base: Object.fromEntries(it.steps.map((m) => [m.key, seen(m)])),
          }
        }),
      })
      changedRef.current = true
      // Marking the Inverter / Solar Panel steps done (or clearing their
      // dates) re-derives the installation date server-side.
      setInstallationDate(res.data.data.INSTALLATION_DATE || '')
      // Rows edited while it saved keep their edits unless changed elsewhere.
      sayDropped(adoptSteps(res.data.data.steps, keys))
      const n = stepRows.length + dirtyGroups.length
      toast.success(n === 1 ? `${stepRows[0]?.label || dirtyGroups[0].label} saved` : `${n} steps saved`)
    } catch (err) {
      if (showLatest(err, keys)) return
      toast.error(err.response?.data?.detail || 'Failed to save the steps')
    } finally {
      setSaving(false)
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
          {done && autoSource(step) && <div className="mt-0.5"><SourceBadge step={step} /></div>}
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

        {isInverter && done && (
          <div className="basis-full pl-10">
            <label className={`${smallField} w-full`}>
              <Hash className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
              <input
                type="text"
                value={serials.INVERTER_SR_NO}
                onChange={(ev) => setSerials({ INVERTER_SR_NO: ev.target.value })}
                placeholder="Inverter serial number (optional, can be added later; comma-separated if more than one)"
                className="w-full bg-transparent text-[12.5px] text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none"
              />
            </label>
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
            {item.steps.some(autoSource) && <div className="mt-0.5"><SourceBadge step={item.steps.find(autoSource)} /></div>}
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
  const unsavedSteps = unsaved.filter((p) => p !== 'Payment')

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
              <span className="text-gray-400 dark:text-gray-500">Tick the steps, then press Save once for all of them.</span>
            )}
          </p>
          {unsavedSteps.length > 0 && (
            <button
              onClick={saveAll}
              disabled={saving}
              className="inline-flex items-center gap-1.5 h-9 px-4 text-[13px] font-semibold rounded-lg bg-[#1a3a2a] text-white hover:bg-[#2d5a3d] disabled:opacity-50 transition-colors shadow-sm"
            >
              {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
              {unsavedSteps.length === 1 ? 'Save step' : `Save ${unsavedSteps.length} steps`}
            </button>
          )}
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
    </>
  )
}
