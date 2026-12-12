// Installations → Manage: the checklist's edit state (pure, so it can be
// checked without a browser: scripts/check-step-edits.mjs).

// Steps → render items: ungrouped steps stay single, consecutive steps sharing
// a `group` become one group item (they share a date and "done by").
export function toItems(steps) {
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
export function groupShared(members) {
  const d = members.find((m) => m.status === 'done')
  return { completed_date: d?.completed_date || '', performed_by: d?.performed_by || '' }
}

const row = (st) => ({ status: st.status, completed_date: st.completed_date || '', performed_by: st.performed_by || '' })
const same = (a, b) => (a.status || 'pending') === (b.status || 'pending') &&
  (a.completed_date || '') === (b.completed_date || '') &&
  (a.performed_by || '') === (b.performed_by || '')

// The server's checklist after a save or a 409, without losing anyone's work.
// `state` = {steps (as the window showed them), edits, groupEdits}; `fresh` =
// the server's steps; `taken` = the rows just saved / refused, always shown as
// the server has them. Every other row:
//   • no unsaved edits → shows the server's step;
//   • unsaved edits, step unchanged elsewhere → keeps them;
//   • unsaved edits, someone else changed the step → shows their change and
//     its edits are dropped (listed in `dropped`). Keeping them would make
//     its Save send the fresh step as `base` and quietly undo theirs.
// Returns {edits, groupEdits, dropped}.
export function adoptSteps(state, fresh, taken = []) {
  const { steps, edits, groupEdits } = state
  const oldBy = Object.fromEntries(steps.map((st) => [st.key, st]))
  const changedElsewhere = (st) => {
    const o = oldBy[st.key]
    return !!o && (!same(o, st) || (o.tick_id || null) !== (st.tick_id || null))
  }
  const nextEdits = { ...edits }
  const dropped = []
  fresh.forEach((st) => {
    const o = oldBy[st.key]
    const e = edits[st.key]
    const mine = !!(o && e && !same(e, o))
    if (taken.includes(st.key) || !mine) {
      nextEdits[st.key] = row(st)
    } else if (changedElsewhere(st)) {
      nextEdits[st.key] = row(st)
      if (!st.group) dropped.push(st.label || st.key)
    }
  })
  const nextGroups = { ...groupEdits }
  toItems(fresh).forEach((it) => {
    if (it.type !== 'group') return
    const old = it.steps.map((m) => oldBy[m.key]).filter(Boolean)
    const g = groupEdits[it.key] || {}
    const saved = groupShared(old)
    const mine = old.some((o) => (edits[o.key]?.status || o.status) !== o.status) ||
      (g.completed_date || '') !== saved.completed_date || (g.performed_by || '') !== saved.performed_by
    const touched = it.steps.some((m) => taken.includes(m.key))
    const theirs = it.steps.some(changedElsewhere)
    if (touched || !mine || theirs) {
      nextGroups[it.key] = groupShared(it.steps)
      it.steps.forEach((m) => { nextEdits[m.key] = row(m) })
      if (mine && theirs && !touched) dropped.push(it.label)
    }
  })
  return { edits: nextEdits, groupEdits: nextGroups, dropped }
}
