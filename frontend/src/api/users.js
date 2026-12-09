import api from './client'

export const getUsers = () =>
  api.get('/users')

// body: { roles?: string[], is_active?: boolean, email?: string, username?: string, name?: string }
// A new name is also written to the activity log, customers, quotations and invoices.
// Changing the email marks it unverified (the user re-verifies from Account).
export const updateUserAccess = (id, body) =>
  api.put(`/users/${id}`, body)
