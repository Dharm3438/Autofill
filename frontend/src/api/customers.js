import api from './client'

export const getCustomers = (params) =>
  api.get('/customers', { params })

export const getCustomer = (id) =>
  api.get(`/customers/${id}`)

export const createCustomer = (data) =>
  api.post('/customers', data)

export const updateCustomer = (id, data) =>
  api.put(`/customers/${id}`, data)

export const deleteCustomer = (id) =>
  api.delete(`/customers/${id}`)

// Is this value already used by another customer? field: consumer_no |
// phone | aadhaar | app_no | subsidy_app_no. Answers only yes/no.
export const checkUnique = (field, value, exclude_id = null) =>
  api.get('/customers/check-unique', {
    params: { field, value, ...(exclude_id && { exclude_id }) },
  })

// Zones for the customer form's Zone box: U, R1, R2 + every zone already saved.
export const getZones = () => api.get('/customers/zones')

// Filled one-page Customer Details PDF, for printing.
export const getCustomerDetailsSheet = (id) =>
  api.get(`/customers/${id}/details-sheet`, { responseType: 'blob' })
