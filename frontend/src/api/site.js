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
export const makeSiteLink = (customerId, renew = false) =>
  api.post(`/site-link/${customerId}`, null, { params: renew ? { renew: true } : {} })
export const cancelSiteLink = (customerId) => api.delete(`/site-link/${customerId}`)
export const listSiteWork = () => api.get('/site-work')
export const getSiteWork = (customerId) => api.get(`/site-work/${customerId}`)
export const editSitePanels = (customerId, serials, base) =>
  api.put(`/site-work/${customerId}/panels`, { serials, base })
export const editSiteInverter = (customerId, value, base) =>
  api.put(`/site-work/${customerId}/inverter`, { value, base })
export const applySitePhoto = (customerId) => api.post(`/site-work/${customerId}/panels/use-photo`)
export const clearSiteOwner = (customerId, part) => api.post(`/site-work/${customerId}/${part}/clear-owner`)
