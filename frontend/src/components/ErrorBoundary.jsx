import { Component } from 'react'
import { AlertTriangle, RefreshCw } from 'lucide-react'
import { isChunkError, reloadOnce } from '../utils/chunkReload'

// Catches a page that crashed while drawing, so the app shows a message with
// Reload instead of a blank (black in night mode) screen. A missing code file
// after a deploy reloads once by itself. `resetKey` (the path) clears the
// error when the user goes to another page.
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null, key: props.resetKey }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  static getDerivedStateFromProps(props, state) {
    if (props.resetKey !== state.key) return { error: null, key: props.resetKey }
    return null
  }

  componentDidCatch(error) {
    if (isChunkError(error)) reloadOnce()
    console.error('Page crashed:', error)
  }

  render() {
    if (!this.state.error) return this.props.children
    return (
      <div className="min-h-[60vh] flex items-center justify-center p-6">
        <div className="max-w-sm w-full text-center bg-white dark:bg-[#16201b] border border-gray-200 dark:border-white/10 rounded-xl p-6">
          <AlertTriangle className="w-8 h-8 mx-auto text-amber-500" />
          <h1 className="mt-3 text-lg font-bold text-gray-900 dark:text-gray-100">Something went wrong</h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            This page didn&apos;t load properly. Reloading usually fixes it — nothing you saved is lost.
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-4 inline-flex items-center gap-2 h-10 px-4 rounded-lg bg-[#1a3a2a] text-white text-sm font-semibold hover:bg-[#0f2419]"
          >
            <RefreshCw className="w-4 h-4" /> Reload
          </button>
        </div>
      </div>
    )
  }
}
