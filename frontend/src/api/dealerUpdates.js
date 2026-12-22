import api from './client'

// Dealers' daily WhatsApp updates (admin, dealer_updates:manage): routers/dealer_updates.py.
// `report`: "payment" (money to collect) or "agreement" (upload agreement pending).
export const getDealerUpdates = (report) => api.get('/dealer-updates', { params: { report } })
export const previewDealerUpdate = (report, dealer) => api.post('/dealer-updates/preview', { report, dealer })
export const testDealerUpdate = (report, dealer, to) => api.post('/dealer-updates/test', { report, dealer, to })
export const sendDealerUpdate = (report, dealer) => api.post('/dealer-updates/send', { report, dealer })
export const runDealerUpdates = (report) => api.post('/dealer-updates/run', { report })
export const saveDealerUpdateSettings = (report, changes) => api.put('/dealer-updates/settings', { report, ...changes })
export const refreshDealerUpdateStatus = () => api.post('/dealer-updates/refresh')
