import api from './client'

// Quotations page (every role; admins also see everyone's). The PDF is drawn
// in the browser (utils/quotationPdf.js); the server only keeps the history.
export const listQuotations = (search = '', createdBy = '') =>
  api.get('/quotations', { params: { search, ...(createdBy ? { created_by: createdBy } : {}) } })
export const listQuotationMakers = () => api.get('/quotations/makers') // admin
export const createQuotation = (data) => api.post('/quotations', data)
export const updateQuotation = (id, data) => api.put(`/quotations/${id}`, data)
export const deleteQuotation = (id) => api.delete(`/quotations/${id}`)
