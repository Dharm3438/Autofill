// The spinner shown while a page (or the sign-in check) loads. Visible in
// both day and night mode — a dark spinner on the night background looked
// like a black screen.
export default function PageLoading({ full = false }) {
  return (
    <div className={`${full ? 'min-h-screen' : 'min-h-[50vh]'} flex items-center justify-center`} role="status" aria-label="Loading">
      <div className="w-8 h-8 border-4 border-[#1a3a2a] dark:border-emerald-400 border-t-transparent dark:border-t-transparent rounded-full animate-spin" />
    </div>
  )
}
