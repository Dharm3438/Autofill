import api from './client'

// Today page: each team's jobs, worked out from the checklist, stock and
// (admins only) payments. Marking work done uses the installations API.
export const getToday = () => api.get('/today')
