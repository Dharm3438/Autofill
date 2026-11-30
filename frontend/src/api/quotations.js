import api from './client'

// Quotations page (admin only). The PDF is drawn in the browser
// (utils/quotationPdf.js); the server only keeps the history.
export const listQuotations = (search = '') => api.get('/quotations', { params: { search } })
export const createQuotation = (data) => api.post('/quotations', data)
export const updateQuotation = (id, data) => api.put(`/quotations/${id}`, data)
export const deleteQuotation = (id) => api.delete(`/quotations/${id}`)
