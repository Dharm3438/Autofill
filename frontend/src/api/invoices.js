import api from './client'

// A customer's tax invoice (admin only): customer details + the saved invoice,
// or a pre-filled draft when there is none (routers/invoices.py).
export const getInvoice = (customerId) => api.get(`/invoices/${customerId}`)

// Save it; the first save gives the number. `base_updated_at` = the saved
// invoice's updated_at when the window opened (null if there was none).
export const saveInvoice = (customerId, body) => api.put(`/invoices/${customerId}`, body)

// what: 'sent' (WhatsApp) | 'printed'
export const markInvoice = (customerId, what) => api.put(`/invoices/${customerId}/mark`, { what })
