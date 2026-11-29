import api from './client'

// Request payments page (admin only): customers to ask for money now, in three
// stages, plus per-dealer totals and each dealer's mobile number.
export const getPaymentsDue = () => api.get('/payments/due')
