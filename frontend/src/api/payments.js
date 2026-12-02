import api from './client'

// Request payments page (admin only): customers to ask for money now, in three
// stages, plus per-dealer totals and each dealer's mobile number.
export const getPaymentsDue = () => api.get('/payments/due')

// Dashboard's Payment Receipt window (admin only). params: { search, filter }
// (filter: all | due | unsent | paid). New customers not on hold, latest
// payment first; a search looks at everyone.
export const getReceiptCustomers = (params) => api.get('/payments/receipts', { params })
