import api from './client'

// The NP Agreement on its own (backend: routers/agreement.py).
export const getAgreement = (customerId) => api.get(`/agreement/${customerId}`)

export const saveAgreementSignature = (customerId, image) =>
  api.put(`/agreement/${customerId}/signature`, { image })

export const removeAgreementSignature = (customerId) =>
  api.delete(`/agreement/${customerId}/signature`)

// part: 'first_page' (to print on the stamp paper) | 'complete' (stamped page +
// signature). Made from the customer's current details; answers a short-lived R2 link.
export const makeAgreement = (customerId, part) =>
  api.post(`/agreement/${customerId}/pdf`, { part })
