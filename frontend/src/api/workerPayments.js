import api from './client'

// Worker payments (components/workerPay/): accounts worked out from the
// checklist, and the payments entered for each worker.
export const getWorkerAccounts = () => api.get('/worker-payments')
export const getWorkerAccount = (id) => api.get(`/worker-payments/worker/${id}`)
export const getSiteWorkerPay = (customerId) => api.get(`/worker-payments/customer/${customerId}`)
export const setGattu = (customerId, body) => api.put(`/worker-payments/customer/${customerId}/gattu`, body)
export const addWorkerPayment = (body) => api.post('/worker-payments', body)
export const editWorkerPayment = (id, body) => api.put(`/worker-payments/${id}`, body)
export const deleteWorkerPayment = (id) => api.delete(`/worker-payments/${id}`)
export const saveWorkerRates = (body) => api.put('/worker-payments/settings', body)
export const saveWorkerOpening = (id, body) => api.put(`/worker-payments/opening/${id}`, body)
