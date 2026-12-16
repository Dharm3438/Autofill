import api from './client'

// Subsidy check (admin, subsidy:check): routers/subsidy_check.py.
export const uploadSubsidyCheck = (file) => {
  const form = new FormData()
  form.append('file', file)
  return api.post('/subsidy-check', form)
}
export const getSubsidyChecks = () => api.get('/subsidy-check')
export const getSubsidyCheck = (id) => api.get(`/subsidy-check/${id}`)
export const markSubsidyReceived = (id, customerIds) =>
  api.post(`/subsidy-check/${id}/mark`, { customer_ids: customerIds })
