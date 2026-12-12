// Site work reset choices (Site work page → ResetSiteModal). Wiring and the
// inverter are one card on the worker's page, so they reset together; so do
// the structure, grouting and colour photos.
export const RESET_SCOPES = {
  all: { label: 'Reset everything', parts: ['structure', 'grouting', 'painting', 'panels', 'wiring', 'inverter'], cancelLinks: true },
  structure_work: { label: 'Reset structure, grouting & colour only', parts: ['structure', 'grouting', 'painting'], cancelLinks: false },
  panels: { label: 'Reset panels only', parts: ['panels'], cancelLinks: false },
  wiring_inverter: { label: 'Reset wiring & inverter only', parts: ['inverter', 'wiring'], cancelLinks: false },
}
