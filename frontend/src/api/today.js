import api from './client'

// Today page: each team's jobs, worked out from the checklist, stock and
// (admins only) payments. Marking work done uses the installations API.
export const getToday = () => api.get('/today')
// One customer's rows, with their place in each list, after a change that
// touches only them (see applySlice in pages/TodayPage.jsx).
export const getTodayCustomer = (id) => api.get(`/today/customer/${id}`)
// data: { customer_id, job, worker } — worker null = unassign
export const assignWorker = (data) => api.put('/today/assign', data)

// Phase 2: day plans per team.
export const getPlan = (date) => api.get('/today/plan', { params: { date } })
// data: { date, customer_id, job, actions[] } — a ready row from getToday()
export const addPlanItem = (data) => api.post('/today/plan', data)
export const removePlanItem = (id) => api.delete(`/today/plan/${id}`)
// data: { date, team, ids[] } — visit order, first to last
export const orderPlan = (data) => api.put('/today/plan/order', data)
// data: { status: 'done' | 'missed' | 'planned', reason? } — 'planned' = Undo
export const setPlanResult = (id, data) => api.put(`/today/plan/${id}/result`, data)
export const getReview = (date) => api.get('/today/review', { params: { date } })
