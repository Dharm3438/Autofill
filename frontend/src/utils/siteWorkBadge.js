import { useEffect, useState } from 'react'
import { siteWorkSummary } from '../api/site'

// "Needs a look" count for the side menu's Site work link. Asked for at most
// once every 2 minutes (the menu is drawn on every page), shared by every
// copy of the menu, and refreshed for free whenever the Site work page loads
// its list (setSiteWorkLook with the counts it got).
const FRESH_MS = 2 * 60 * 1000
let state = { at: 0, look: null }
let pending = null
const listeners = new Set()

export function setSiteWorkLook(look) {
  state = { at: Date.now(), look }
  listeners.forEach((fn) => fn(look))
}

export function useSiteWorkLook(enabled) {
  const [look, setLook] = useState(state.look)
  useEffect(() => {
    if (!enabled) return undefined
    listeners.add(setLook)
    if (Date.now() - state.at > FRESH_MS && !pending) {
      pending = siteWorkSummary()
        .then(({ data }) => setSiteWorkLook(data.data.look))
        .catch(() => { /* the badge is a nicety: no toast */ })
        .finally(() => { pending = null })
    }
    return () => { listeners.delete(setLook) }
  }, [enabled])
  return enabled ? look : null
}
