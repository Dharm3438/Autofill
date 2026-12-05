import api from './client'

// Every dealer / equipment option list (inactive items included, flagged).
export const getCatalog = () => api.get('/catalog')

// body: { type, value, warranty? } — admin only.
export const addCatalogItem = (body) => api.post('/catalog', body)

// body: { value?, warranty?, active?, parent?, phone? } — admin only.
// `value` renames the option and every customer using it (text lists only);
// a new warranty is copied onto the make's customers as their guarantee.
export const updateCatalogItem = (id, body) => api.put(`/catalog/${id}`, body)

// What depends on an option: { customers, with_documents, sample, cities,
// can_rename, rename_reason, can_delete, delete_reason } — admin only.
export const getCatalogUsage = (id) => api.get(`/catalog/${id}/usage`)

// Deletes an option for good; 409 while anything uses it — admin only.
export const deleteCatalogItem = (id) => api.delete(`/catalog/${id}`)
