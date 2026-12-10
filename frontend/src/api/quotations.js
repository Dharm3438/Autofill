import api from './client'

// Quotations page (every role; admins also see everyone's). The PDF is drawn
// in the browser (utils/quotationPdf.js); the server only keeps the history.
// One page at a time, newest first; the answer carries `total`.
export const listQuotations = (search = '', createdBy = '', page = 1, limit = 10) =>
  api.get('/quotations', { params: { search, page, limit, ...(createdBy ? { created_by: createdBy } : {}) } })
export const listQuotationMakers = () => api.get('/quotations/makers') // admin
export const createQuotation = (data) => api.post('/quotations', data)
export const updateQuotation = (id, data) => api.put(`/quotations/${id}`, data)
export const deleteQuotation = (id) => api.delete(`/quotations/${id}`)
