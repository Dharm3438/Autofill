import api from './client'

// One day of everyone's activity (admin only). date: 'YYYY-MM-DD', omitted =
// India's today. The whole day comes back at once; the page filters it.
export const getActivity = (date) => api.get('/activity', { params: date ? { date } : {} })
