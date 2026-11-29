import api from './client'

// params: { period: month|quarter|fy|last_fy|all|custom, from, to, dealer, district }
// Everything is totalled on the server; the answer is a few KB whatever the
// number of customers.
export const getSalesSummary = (params) => api.get('/sales/summary', { params })
