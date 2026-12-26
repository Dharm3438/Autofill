// Permission names — must match backend/app/core/permissions.py (class P).
// The backend sends each user's computed permission list from /auth/me; the UI
// only uses it to decide what to show. Every API call is enforced server-side.
export const PERM = {
  CUSTOMERS_READ_ALL: 'customers:read_all',
  CUSTOMERS_READ_OWN: 'customers:read_own',
  CUSTOMERS_READ_DEALER: 'customers:read_dealer', // dealer: their dealer's customers + ones they added, view only
  CUSTOMERS_CREATE: 'customers:create',
  CUSTOMERS_UPDATE: 'customers:update',
  CUSTOMERS_DELETE: 'customers:delete',
  INSTALLATIONS_READ: 'installations:read',
  INSTALLATIONS_WRITE: 'installations:write',
  DOCUMENTS_MANAGE: 'documents:manage',
  UPLOADS_MANAGE: 'uploads:manage',
  SIGNING_SEND: 'signing:send',
  DASHBOARD_VIEW: 'dashboard:view',
  USERS_MANAGE: 'users:manage',
  CATALOG_MANAGE: 'catalog:manage',
  INVENTORY_MANAGE: 'inventory:manage',
  INSTALLATIONS_PRINT: 'installations:print',
  SALES_VIEW: 'sales:view',
  PAYMENTS_MANAGE: 'payments:manage',
  PAYMENTS_RECORD: 'payments:record',     // Installations → Manage Payment card (admin + installation; no removing)
  PAYMENTS_VIEW: 'payments:view',         // dealer + documents: the Payment card, view only
  PAYMENTS_LIST: 'payments:list',         // Installations list + prints: see amounts (admin + documents)
  CUSTOMERS_HOLD: 'customers:hold',
  TODAY_VIEW: 'today:view',
  QUOTATIONS_MANAGE: 'quotations:manage', // every role: make / edit / delete your own
  QUOTATIONS_ALL: 'quotations:all',       // admin: see everyone's, view only
  ACTIVITY_VIEW: 'activity:view',         // admin: Activity page (who did what on a day)
  INVOICES_MANAGE: 'invoices:manage',     // admin: tax invoices (Payment card → Invoice)
  SUBSIDY_CHECK: 'subsidy:check',         // admin: Subsidy check page (portal MIS → Subsidy Received)
  DEALER_UPDATES: 'dealer_updates:manage', // admin: daily WhatsApp update to dealers
  WORKER_PAYMENTS_RECORD: 'worker_payments:record', // admin only for now: worker accounts, enter / correct payments
  WORKER_PAYMENTS_MANAGE: 'worker_payments:manage', // admin: delete them, rates, opening balances, totals
  RELEASE_ORDER_SEND: 'release_orders:send', // admin: Customers → Release order on WhatsApp
  SITE_REVIEW: 'site:review',             // admin: site links for workers + the Site work page
}

// Admin's "do it from any page" tools: Manage on the Customers rows, Edit on
// the Installations rows, and assigning workers inside Manage (PUT /today/assign
// needs today:view + installations:write, which only admins have today).
export function canWorkAnywhere(user) {
  return hasPerm(user, PERM.TODAY_VIEW) && hasPerm(user, PERM.INSTALLATIONS_WRITE) && hasPerm(user, PERM.CUSTOMERS_UPDATE)
}

export const CUSTOMERS_VIEW = [PERM.CUSTOMERS_READ_ALL, PERM.CUSTOMERS_READ_OWN, PERM.CUSTOMERS_READ_DEALER]

// A dealer account: sees only its own dealer's customers (and ones it added),
// everything view only; may add customers, filed under its dealer. Matches
// is_dealer_scoped in backend/app/core/permissions.py.
export function isDealerScoped(user) {
  return hasPerm(user, PERM.CUSTOMERS_READ_DEALER)
    && !hasPerm(user, PERM.CUSTOMERS_READ_ALL)
    && !hasPerm(user, PERM.INSTALLATIONS_WRITE)
}

// `perm` may be a single permission or an array (any-of).
export function hasPerm(user, perm) {
  const granted = user?.permissions || []
  if (Array.isArray(perm)) return perm.some((p) => granted.includes(p))
  return granted.includes(perm)
}

// Where a user lands after login or when they hit a page they can't open.
export function homePath(user) {
  if (hasPerm(user, PERM.DASHBOARD_VIEW)) return '/dashboard'
  if (hasPerm(user, CUSTOMERS_VIEW)) return '/customers'
  if (hasPerm(user, PERM.INSTALLATIONS_READ)) return '/installations'
  if (hasPerm(user, PERM.QUOTATIONS_MANAGE)) return '/quotations' // e.g. a dealer
  return '/welcome'
}

// Short role names shown in the side menu and on the Account page.
export const ROLE_NAMES = {
  admin: 'Admin', data_entry: 'Data entry', installation: 'Installation',
  documents: 'Documents', dealer: 'Dealer',
}
