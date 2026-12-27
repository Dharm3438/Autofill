import api from './client'

// Subsidy check (admin, subsidy:check): routers/subsidy_check.py.
// One upload: the MIS export and/or the application list (either order).
export const uploadSubsidyCheck = (files) => {
  const form = new FormData()
  for (const f of files) form.append('files', f)
  return api.post('/subsidy-check', form)
}
export const getSubsidyChecks = () => api.get('/subsidy-check')
// Whose subsidy came in (the day-wise sheet). by: 'portal' = the subsidy's date, 'ticked' = the day ticked here.
export const getSubsidiesReceived = (dateFrom, dateTo, by) =>
  api.get('/subsidy-check/received', { params: { date_from: dateFrom, date_to: dateTo, by } })
export const getSubsidyCheck = (id) => api.get(`/subsidy-check/${id}`)
export const markSubsidyReceived = (id, customerIds) =>
  api.post(`/subsidy-check/${id}/mark`, { customer_ids: customerIds })
// Checked on the portal by hand: the subsidy isn't there yet (on = false takes it back).
export const markSubsidyNotYet = (id, customerId, on = true) =>
  api.post(`/subsidy-check/${id}/not-yet`, { customer_id: customerId, on })
// Save the status changes the admin ticked (the upload itself saves nothing).
export const applyPortalStatus = (id, customerIds, details) =>
  api.post(`/subsidy-check/${id}/apply-status`, { customer_ids: customerIds, details })
