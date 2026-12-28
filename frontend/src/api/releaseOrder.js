import api from './client'

// The release order sent by hand on WhatsApp (backend: routers/release_order.py).
export const getReleaseOrder = (customerId) => api.get(`/release-order/${customerId}`)

// The photo through our server: only when the browser can't fetch the R2 link.
export const getReleasePhoto = (customerId) => api.get(`/release-order/${customerId}/photo`, { responseType: 'blob' })

export const uploadReleasePhoto = (customerId, file) => {
  const form = new FormData()
  form.append('file', file)
  return api.put(`/release-order/${customerId}/photo`, form)
}

// what: 'message' | 'photo' | 'both' (one message, the photo with its text)
export const markReleaseSent = (customerId, what, phone) => api.put(`/release-order/${customerId}/sent`, { what, phone })
