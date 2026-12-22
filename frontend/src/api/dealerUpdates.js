import api from './client'

// Dealers' daily WhatsApp update (admin, dealer_updates:manage): routers/dealer_updates.py.
export const getDealerUpdates = () => api.get('/dealer-updates')
export const previewDealerUpdate = (dealer) => api.post('/dealer-updates/preview', { dealer })
export const testDealerUpdate = (dealer, to) => api.post('/dealer-updates/test', { dealer, to })
export const sendDealerUpdate = (dealer) => api.post('/dealer-updates/send', { dealer })
export const runDealerUpdates = () => api.post('/dealer-updates/run')
export const saveDealerUpdateSettings = (changes) => api.put('/dealer-updates/settings', changes)
export const refreshDealerUpdateStatus = () => api.post('/dealer-updates/refresh')
