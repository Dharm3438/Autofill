import api from './client'

// Site work link (backend routers/site.py). The worker's calls carry the
// link's token and this phone's device key; no login.

export const openSite = (token, deviceKey) =>
  api.get(`/site/${encodeURIComponent(token)}`, { headers: { 'X-Site-Device': deviceKey } })

export const siteUploadUrls = (token, body) =>
  api.post(`/site/${encodeURIComponent(token)}/upload-urls`, body)

export const sendSitePart = (token, part, body) =>
  api.post(`/site/${encodeURIComponent(token)}/send/${part}`, body)

// Admin (site:review)
// The Today page's Send: the worker's own link for each customer, made (or
// renewed) now. data.links = {customer id: {url, sent_at, opened_at, …} | null}
// (null = `job` of that customer is already ticked, or not assigned to them).
export const sendSiteLinks = (worker, customerIds, job) =>
  api.post('/site-links', { worker, customer_ids: customerIds, job })
// worker = cancel that worker's link; none = every link of the customer.
export const cancelSiteLink = (customerId, worker) =>
  api.delete(`/site-link/${customerId}`, { params: worker ? { worker } : {} })
// One page of the Site work list: {view: back|waiting, search, worker, job,
// look, sort, page, limit} → {rows, total, pages, counts, workers, …}.
export const listSiteWork = (params) => api.get('/site-work', { params })
// The counts alone ({back, look, waiting}): the side menu's badge.
export const siteWorkSummary = () => api.get('/site-work/summary')
// Per worker, what came back between two India days (YYYY-MM-DD).
export const siteWorkTeam = (dateFrom, dateTo) => api.get('/site-work/team', { params: { date_from: dateFrom, date_to: dateTo } })
// What was done day by day: {date_from, date_to, search?, worker?}
export const siteWorkDays = (params) => api.get('/site-work/days', { params })
export const getSiteWork = (customerId) => api.get(`/site-work/${customerId}`)
// This user's own "opened" mark. seen = {part: the sent_at shown on screen}.
export const markSiteOpened = (customerId, seen) => api.put(`/site-work/${customerId}/opened`, { seen })
export const markSiteNotOpened = (customerId) => api.delete(`/site-work/${customerId}/opened`)
export const editSitePanels = (customerId, serials, base) =>
  api.put(`/site-work/${customerId}/panels`, { serials, base })
export const editSiteInverter = (customerId, value, base) =>
  api.put(`/site-work/${customerId}/inverter`, { value, base })
export const applySitePhoto = (customerId) => api.post(`/site-work/${customerId}/panels/use-photo`)
export const markPanelsLooked = (customerId) => api.post(`/site-work/${customerId}/panels/looked`)
export const rotateSitePhoto = (customerId, part, slot, degrees) => api.put(`/site-work/${customerId}/${part}/rotate`, { slot, degrees })
export const clearSiteOwner = (customerId, part) => api.post(`/site-work/${customerId}/${part}/clear-owner`)
// Reset (undo what the site link did): what it would clear, then do it.
export const resetSitePlan = (customerId) => api.get(`/site-work/${customerId}/reset`)
export const resetSiteWork = (customerId, body) => api.post(`/site-work/${customerId}/reset`, body)
