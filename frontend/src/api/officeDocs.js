import api from './client'

// The documents signed in the office (backend: routers/office_docs.py).
export const getOfficeDocs = (customerId) => api.get(`/office-docs/${customerId}`)

// side: 'front' | 'back'
export const saveAadhaar = (customerId, side, image) =>
  api.put(`/office-docs/${customerId}/aadhaar/${side}`, { image })

// The whole set with the signature and Aadhaar photos. `agreed`: the user
// confirmed the customer agreed to the signature on all documents.
export const buildOfficeDocs = (customerId, agreed) =>
  api.post(`/office-docs/${customerId}/build`, { agreed })
