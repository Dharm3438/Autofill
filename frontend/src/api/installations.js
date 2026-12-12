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
// Manage's one Save: every edited row at once, all or nothing.
// data: { steps: [{ key, status, completed_date, performed_by?, base }],
//         groups: [{ key, done_keys, completed_date, performed_by, base: {key: step as shown} }] }
// base = the row as the window showed it ({status, completed_date,
// performed_by, tick_id}); rows changed by someone else since → 409
// {conflict: "steps", steps, keys} and nothing is saved.
export const updateInstallationChecklist = (customerId, data) =>
  api.put(`/installations/${customerId}/steps`, data)

// data: { received_payments: [{ amount, date, mode, cheque_no, cheque_bank, receipt_no }] }
// (receipt_no: send back what the server gave; new entries get one)
export const updateInstallationPayment = (customerId, data) =>
  api.put(`/installations/${customerId}/payment`, data)

// data: { INVERTER_SR_NO } — equipment data only.
// Installation date is derived from the Inverter / Solar Panel Installation
// checklist steps, not from serials.
export const updateInstallationSerials = (customerId, data) =>
  api.put(`/installations/${customerId}/serials`, data)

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
