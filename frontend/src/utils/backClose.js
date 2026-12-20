import { useEffect, useRef } from 'react'

// The phone's Back button closes what is open on top (a camera, a scanner, a
// photo viewer, a part of the site link) instead of leaving the page — a
// worker who opened the link from WhatsApp went straight back to WhatsApp.
//
// Each open layer adds one history entry (same URL, the router's state kept,
// so React Router sees no navigation). Back pops it and closes the top layer.
// A layer closed on screen (Close, Use photo, a scan done) takes its own
// entry back out with history.back(); that popstate is skipped, not treated
// as a Back press.

const layers = []      // open layers, oldest first
let skip = 0           // popstates caused by our own history.back()
let listening = false

function onPop() {
  if (skip > 0) { skip -= 1; return }
  const top = layers.pop()
  if (top) top.close()
}

function listen() {
  if (listening || typeof window === 'undefined') return
  window.addEventListener('popstate', onPop)
  listening = true
}

/** While `open`, the phone's Back button calls `onClose` instead of leaving the page. */
export function useBackClose(open, onClose) {
  const closeRef = useRef(onClose)
  useEffect(() => { closeRef.current = onClose }, [onClose])

  useEffect(() => {
    if (!open) return undefined
    listen()
    const layer = { gone: false, close: () => { layer.gone = true; closeRef.current?.() } }
    layers.push(layer)
    window.history.pushState({ ...(window.history.state || {}), backLayer: layers.length }, '')
    return () => {
      if (layer.gone) return            // closed by Back: its entry is already gone
      layer.gone = true
      const i = layers.indexOf(layer)
      if (i === -1) return
      const wasTop = i === layers.length - 1
      layers.splice(i, 1)
      // Only the top entry can be taken out; a layer under another one (rare)
      // leaves its entry behind, which a later Back skips over harmlessly.
      if (wasTop && window.history.state?.backLayer) { skip += 1; window.history.back() }
    }
  }, [open])
}
