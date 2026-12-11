import api from './client'

// Today page: each team's jobs, worked out from the checklist, stock and
// (admins only) payments. Marking work done uses the installations API.
export const getToday = () => api.get('/today')
// One customer's rows, with their place in each list, after a change that
// touches only them (see applySlice in pages/TodayPage.jsx).
export const getTodayCustomer = (id) => api.get(`/today/customer/${id}`)
// The search box: customers on no job list (on hold, imported as installed,
// subsidy received), each with `off` = why, and `done` like the board.
export const lookupToday = (search) => api.get('/today/lookup', { params: { search } })
// data: { customer_id, job, worker } — worker null = unassign
export const assignWorker = (data) => api.put('/today/assign', data)

