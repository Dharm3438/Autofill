import { OWNER_LABEL, OWNER_STYLE, stageOf } from '../utils/portalStage'

// Where the application stands on the portal (utils/portalStage.js). Colour by
// whose move it is: amber ours, blue DISCOM, violet portal, green done.
// `hideNotOnPortal`: leave it out where the "Portal missing" badge already says so.
export default function PortalStageBadge({ customer, hideNotOnPortal = false, className = '' }) {
  const s = stageOf(customer)
  if (hideNotOnPortal && s.key === 'not_on_portal') return null
  const who = OWNER_LABEL[s.owner]
  return (
    <span
      title={`Portal: ${s.hint}${who ? ` (${who})` : ''}`}
      className={`inline-flex items-center flex-shrink-0 whitespace-nowrap border text-[10.5px] font-semibold px-1.5 py-px rounded ${OWNER_STYLE[s.owner]} ${className}`}
    >
      {s.label}
    </span>
  )
}
