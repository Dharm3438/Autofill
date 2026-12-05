import api from './client'

// The bank letter's values: customer details + panel serial numbers (from the DCR).
export const getBankLetter = (customerId) => api.get(`/bank-letter/${customerId}`)

// Type / correct the panel serial numbers by hand.
export const saveBankLetterSerials = (customerId, serials) =>
  api.put(`/bank-letter/${customerId}/serials`, { serials })
