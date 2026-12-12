// Site work reset choices (Site work page → ResetSiteModal). Wiring and the
// inverter are one card on the worker's page, so they reset together.
export const RESET_SCOPES = {
  all: { label: 'Reset everything', parts: ['panels', 'wiring', 'inverter'], cancelLinks: true },
  panels: { label: 'Reset panels only', parts: ['panels'], cancelLinks: false },
  wiring_inverter: { label: 'Reset wiring & inverter only', parts: ['inverter', 'wiring'], cancelLinks: false },
}
