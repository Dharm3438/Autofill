import api from './client'

// Today page → Inventory & Orders tab: lines (need / order / stock), the
// customers with structure done, and totals. Admin (inventory:manage).
export const getInventoryOrders = () => api.get('/inventory/orders')

// data: { category, company, spec, stock } — set the on-hand base stock.
export const setInventoryStock = (data) => api.put('/inventory/stock', data)
