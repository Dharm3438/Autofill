// "In portal" / "Portal missing": is the customer's consumer number on the
// government portal's application list? Set by backend/scripts/mark_portal_found.py
// (`portal_found`); a customer added since counts as missing. Both list pages
// filter with `portal=found|missing` (PORTAL_QUERIES in models/customer.py).
export const PORTAL_FILTER_LABEL = { found: 'In portal', missing: 'Portal missing' }
