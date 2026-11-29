import api from './client'

// Aggregated required-vs-available view for every equipment combination.
export const getInventoryOverview = () => api.get('/inventory/overview')

// data: { category, company, spec, stock } — set the on-hand base stock.
export const setInventoryStock = (data) => api.put('/inventory/stock', data)

// The customers behind one line's Need (urgent first) — { category, company, spec }.
export const getInventoryLineCustomers = (params) =>
  api.get('/inventory/line-customers', { params })
