import { lazy } from 'react'

// After a new deploy, a tab opened before it still asks for the old code
// files (their names change with every build), which are gone: the import
// fails and, unhandled, the page went blank (black in night mode). The fix is
// to load the page again once, which fetches the new index.html and files.
// At most one reload per 30 s, so a real outage can't loop.
const KEY = 'chunk-reload-at'

export function reloadOnce() {
  try {
    const last = Number(sessionStorage.getItem(KEY) || 0)
    if (Date.now() - last < 30_000) return false
    sessionStorage.setItem(KEY, String(Date.now()))
  } catch {
    return false   // no storage: can't tell a loop from a first try, so don't reload
  }
  window.location.reload()
  return true
}

// An error from loading a code file rather than from the page itself.
export function isChunkError(err) {
  const text = `${err?.name || ''} ${err?.message || ''}`
  return /dynamically imported module|Importing a module script failed|error loading dynamically|ChunkLoadError|Failed to fetch dynamically|is not a valid JavaScript MIME type/i.test(text)
}

// React.lazy that reloads once when the page's file can't be loaded.
export function lazyPage(load) {
  return lazy(() => load().catch((err) => {
    if (reloadOnce()) return new Promise(() => {})   // the reload takes over
    throw err
  }))
}

// Vite's own event for a failed preload of a page's files (main.jsx).
export function installChunkReload() {
  window.addEventListener('vite:preloadError', (event) => {
    if (reloadOnce()) event.preventDefault()
  })
}
