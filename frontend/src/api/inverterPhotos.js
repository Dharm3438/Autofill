import api from './client'

// Inverter photos (backend routers/inverter_photos.py).
// The customer's link: the token is the key, no login.
export const openPhotoLink = (token) => api.get(`/inverter-photo/${encodeURIComponent(token)}`)
export const customerPhotoUrls = (token) => api.post(`/inverter-photo/${encodeURIComponent(token)}/upload-urls`)
export const sendCustomerPhoto = (token, body) => api.post(`/inverter-photo/${encodeURIComponent(token)}/send`, body)

// Admin (site:review)
export const listInverterPhotos = (params) => api.get('/inverter-photos', { params })
export const makePhotoLinks = (customerIds) => api.post('/inverter-photos/links', { customer_ids: customerIds })
export const markPhotoLinkSent = (id, via) => api.put(`/inverter-photos/${id}/sent`, { via })
export const sendPhotoLinks = (customerIds) => api.post('/inverter-photos/send', { customer_ids: customerIds })
export const refreshPhotoDelivery = () => api.post('/inverter-photos/refresh')
export const officePhotoUrls = (id) => api.post(`/inverter-photos/${id}/upload-urls`)
export const saveOfficePhoto = (id, body) => api.put(`/inverter-photos/${id}/photo`, body)
export const checkInverterPhoto = (id, body) => api.put(`/inverter-photos/${id}/check`, body)
export const markPhotosUploaded = (customerIds, on = true) => api.put('/inverter-photos/uploaded', { customer_ids: customerIds, on })
