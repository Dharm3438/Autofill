import api from './client'

// params: { search, status, pending_step, payment, dealer, category (new|old), page, limit }
// (payment: paid | due | no_cost) — one page,
// sorted by completion then name. Pass { all: true } instead of page/limit to
// get every filtered row (used by Print).
export const getInstallationOverview = (params) =>
  api.get('/installations/overview', { params })

export const getInstallation = (customerId) =>
  api.get(`/installations/${customerId}`)

// Admin only. data: { on_hold: bool, reason?: string } — on hold = out of the
// New / Old lists (category=on_hold lists them).
export const updateInstallationHold = (customerId, data) =>
  api.put(`/installations/${customerId}/hold`, data)

// Every checklist change goes through the server's services/work_steps.py
// (docs/INSTALLATION_STEPS.md).
// data: { status, completed_date, performed_by, base } (all optional).
// base = the step as the window showed it ({status, completed_date,
// performed_by, tick_id}); a step changed by someone else since → 409
// {conflict: "steps", steps}.
export const updateInstallationStep = (customerId, stepKey, data) =>
  api.put(`/installations/${customerId}/steps/${stepKey}`, data)

// data: { received_payments: [{ amount, date, mode, cheque_no, cheque_bank, receipt_no }] }
// (receipt_no: send back what the server gave; new entries get one)
export const updateInstallationPayment = (customerId, data) =>
  api.put(`/installations/${customerId}/payment`, data)

// data: { INVERTER_SR_NO } — equipment data only.
// Installation date is derived from the Inverter / Solar Panel Installation
// checklist steps, not from serials.
export const updateInstallationSerials = (customerId, data) =>
  api.put(`/installations/${customerId}/serials`, data)

// Save a step group (e.g. wiring) at once: which members are done, plus the
// single completed date and "done by" shared by all done members.
// data: { done_keys: string[], completed_date, performed_by, base: {key: step as shown} }
export const updateInstallationGroup = (customerId, groupKey, data) =>
  api.put(`/installations/${customerId}/groups/${groupKey}`, data)

// Today page's Mark done: ticks only the steps still pending.
// data: { keys: string[], performed_by } → { ticked, already, tick_id, steps }
export const tickInstallationSteps = (customerId, data) =>
  api.post(`/installations/${customerId}/tick`, data)

// Undo one Mark done: un-ticks only the steps still carrying its tick_id (else 409).
export const undoInstallationTick = (customerId, tickId) =>
  api.post(`/installations/${customerId}/untick`, { tick_id: tickId })

// Payment receipts (admin). Gives receipt numbers to payments saved before
// receipts existed; returns the payment data like updateInstallationPayment.
export const numberPaymentReceipts = (customerId) =>
  api.post(`/installations/${customerId}/receipts`)

// Records that a receipt was sent to the customer. data: { receipt_no }
export const markReceiptSent = (customerId, receiptNo) =>
  api.put(`/installations/${customerId}/receipts/sent`, { receipt_no: receiptNo })

// Records that a receipt was printed (customer + office copy). data: { receipt_no }
export const markReceiptPrinted = (customerId, receiptNo) =>
  api.put(`/installations/${customerId}/receipts/printed`, { receipt_no: receiptNo })
