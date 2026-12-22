// Portal stage: where the customer's application stands on the government
// portal. A copy of backend/app/models/portal_stage.py (keys, labels, whose
// move it is): change both. Set only by the Portal page's upload (application
// list + MIS); it replaced the "Inspection Done" tick box.

export const STAGES = [
  { key: 'agreement', label: 'Upload agreement', owner: 'ours', hint: 'Agreement not uploaded on the portal yet' },
  { key: 'installation', label: 'Submit installation', owner: 'ours', hint: 'Agreement is up; installation details not submitted on the portal' },
  { key: 'inspection', label: 'Inspection pending', owner: 'discom', hint: 'Installation submitted; waiting for the DISCOM inspection' },
  { key: 'subsidy_request', label: 'Request subsidy', owner: 'ours', hint: 'Inspected; the subsidy request is not raised yet' },
  { key: 'subsidy_returned', label: 'Subsidy returned', owner: 'ours', hint: 'The portal sent the subsidy request back; fix it and send it again' },
  { key: 'subsidy_requested', label: 'Subsidy requested', owner: 'portal', hint: 'Subsidy requested; waiting for verification' },
  { key: 'subsidy_verified', label: 'Subsidy verified', owner: 'portal', hint: 'Verified; the money is not sent yet' },
  { key: 'subsidy_received', label: 'Subsidy received', owner: 'done', hint: 'The portal shows the subsidy disbursed' },
  { key: 'other', label: 'Other portal status', owner: 'none', hint: 'A portal status the app does not know yet' },
  { key: 'not_on_portal', label: 'Not on portal', owner: 'none', hint: 'Not in the last file uploaded on the Portal page' },
]
export const STAGE = Object.fromEntries(STAGES.map((s) => [s.key, s]))
export const OWNER_LABEL = { ours: 'Our move', discom: 'DISCOM', portal: 'Portal', done: 'Done', none: '' }

// Badge colours by whose move it is.
export const OWNER_STYLE = {
  ours: 'bg-amber-50 text-amber-800 border-amber-300 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/30',
  discom: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-500/10 dark:text-sky-300 dark:border-sky-500/30',
  portal: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-500/10 dark:text-violet-300 dark:border-violet-500/30',
  done: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/30',
  none: 'bg-gray-100 text-gray-600 border-gray-200 dark:bg-white/10 dark:text-gray-300 dark:border-white/15',
}

export const stageOf = (row) => STAGE[row?.portal_stage] || STAGE.not_on_portal

// The Installations filter (server: portal_stage_filter in routers/installations.py).
// The page starts on the combined choice: both uploads we still owe the portal.
export const DEFAULT_STAGE_FILTER = 'agreement_installation'
export const TO_SUBMIT_STAGES = ['agreement', 'installation'] // the stages it covers (the 45-day plan filters in the browser)
export const STAGE_FILTER_LABEL = {
  ours: 'Our move on the portal (any)',
  agreement_installation: 'Upload agreement + Submit installation',
  ...Object.fromEntries(STAGES.filter((s) => s.key !== 'other').map((s) => [s.key, s.label])),
}
