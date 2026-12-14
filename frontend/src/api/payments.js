import api from './client'

// Request payments page (admin only): customers to ask for money now, in three
// stages, plus per-dealer totals and each dealer's mobile number.
// `{ details: true }` (the Print button) adds each customer's system and every
// payment (date, mode, cheque, receipt no).
export const getPaymentsDue = (params) => api.get('/payments/due', { params })

// Dashboard's Payment Receipt window (admin only). params: { search, filter }
// (filter: all | due | unsent | paid). New customers not on hold, latest
// payment first; a search looks at everyone.
export const getReceiptCustomers = (params) => api.get('/payments/receipts', { params })
