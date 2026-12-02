import api from './client'

// Today page → Inventory & Orders tab: panels / inverters required by
// customers whose structure is done, and who needs what. Admin
// (inventory:manage). No stock is kept.
export const getInventoryOrders = () => api.get('/inventory/orders')
