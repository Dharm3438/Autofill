import { Suspense } from 'react'
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { Toaster } from 'react-hot-toast'
import { AuthProvider } from './context/AuthContext'
import { ThemeProvider } from './context/ThemeContext'
import { CatalogProvider } from './context/CatalogContext'
import ProtectedRoute, { HomeRedirect } from './components/ProtectedRoute'
import Layout from './components/Layout'
import { ServerStatusBanner } from './components/ServerStatus'
import LoginPage from './pages/LoginPage'
import DashboardPage from './pages/DashboardPage'
import CustomersPage from './pages/CustomersPage'
import InstallationsPage from './pages/InstallationsPage'
import UsersPage from './pages/UsersPage'
import SalesPage from './pages/SalesPage'
import PaymentsPage from './pages/PaymentsPage'
import TodayPage from './pages/TodayPage'
import ActivityPage from './pages/ActivityPage'
import WelcomePage from './pages/WelcomePage'
import ForgotPasswordPage from './pages/ForgotPasswordPage'
import AccountPage from './pages/AccountPage'
import { PERM, CUSTOMERS_VIEW } from './utils/access'
import { lazyPage } from './utils/chunkReload'
import ErrorBoundary from './components/ErrorBoundary'
import PageLoading from './components/PageLoading'

// Admin-only page that draws PDFs with pdf-lib: loaded on first visit so its
// code (and pdf-lib) stays out of the bundle every user downloads.
const QuotationsPage = lazyPage(() => import('./pages/QuotationsPage'))
// The worker's site link (no login) and the admin's review page: loaded on
// first visit, so the scanner stays out of the main bundle.
const SitePage = lazyPage(() => import('./pages/SitePage'))
const SiteWorkPage = lazyPage(() => import('./pages/SiteWorkPage'))
// The customer's inverter photo link (no login) and the admin's page for them.
const CustomerPhotoPage = lazyPage(() => import('./pages/CustomerPhotoPage'))
const InverterPhotosPage = lazyPage(() => import('./pages/InverterPhotosPage'))
const PortalPage = lazyPage(() => import('./pages/PortalPage'))
// Installations' two printouts, each in its own tab.
const InstallationPrintPage = lazyPage(() => import('./pages/InstallationPrintPage'))
const DealerUpdatesPage = lazyPage(() => import('./pages/DealerUpdatesPage'))

function Page({ perm, children }) {
  return (
    <ProtectedRoute perm={perm}>
      <Layout>
        <Suspense fallback={<PageLoading />}>{children}</Suspense>
      </Layout>
    </ProtectedRoute>
  )
}

function PrintPage({ children }) {
  return (
    <ProtectedRoute perm={PERM.INSTALLATIONS_PRINT}>
      <Suspense fallback={<PageLoading full />}>{children}</Suspense>
    </ProtectedRoute>
  )
}

// A page that crashes shows "Something went wrong · Reload" instead of a blank
// screen; going to another page clears it.
function GuardedRoutes({ children }) {
  const { pathname } = useLocation()
  return <ErrorBoundary resetKey={pathname}>{children}</ErrorBoundary>
}

export default function App() {
  return (
    <ThemeProvider>
      <AuthProvider>
        <CatalogProvider>
          <BrowserRouter>
            <Toaster position="top-right" toastOptions={{ duration: 3000 }} />
            <ServerStatusBanner />
            <GuardedRoutes>
            <Routes>
              <Route path="/login" element={<LoginPage />} />
              <Route path="/forgot-password" element={<ForgotPasswordPage />} />
              {/* Workers open this from WhatsApp: no login, no app chrome. */}
              <Route path="/site/:token" element={<Suspense fallback={<PageLoading full />}><SitePage /></Suspense>} />
              <Route path="/photo/:token" element={<Suspense fallback={<PageLoading full />}><CustomerPhotoPage /></Suspense>} />
              {/* No Layout: pending users get no navbar or tabs at all. */}
              <Route path="/welcome" element={<ProtectedRoute><WelcomePage /></ProtectedRoute>} />
              {/* Standalone too, so pending users can manage their account without app chrome. */}
              <Route path="/account" element={<ProtectedRoute><AccountPage /></ProtectedRoute>} />
              <Route path="/dashboard" element={<Page perm={PERM.DASHBOARD_VIEW}><DashboardPage /></Page>} />
              <Route path="/customers" element={<Page perm={CUSTOMERS_VIEW}><CustomersPage /></Page>} />
              <Route path="/installations" element={<Page perm={PERM.INSTALLATIONS_READ}><InstallationsPage /></Page>} />
              {/* No Layout: the report takes over the whole page. */}
              <Route path="/print/installations" element={<PrintPage><InstallationPrintPage /></PrintPage>} />
              <Route path="/print/45-day-plan" element={<PrintPage><InstallationPrintPage plan /></PrintPage>} />
              <Route path="/sales" element={<Page perm={PERM.SALES_VIEW}><SalesPage /></Page>} />
              <Route path="/payments" element={<Page perm={PERM.PAYMENTS_MANAGE}><PaymentsPage /></Page>} />
              <Route path="/today" element={<Page perm={PERM.TODAY_VIEW}><TodayPage /></Page>} />
              <Route path="/quotations" element={<Page perm={PERM.QUOTATIONS_MANAGE}><QuotationsPage /></Page>} />
              <Route path="/site-work" element={<Page perm={PERM.SITE_REVIEW}><SiteWorkPage /></Page>} />
              <Route path="/inverter-photos" element={<Page perm={PERM.SITE_REVIEW}><InverterPhotosPage /></Page>} />
              <Route path="/activity" element={<Page perm={PERM.ACTIVITY_VIEW}><ActivityPage /></Page>} />
              <Route path="/portal" element={<Page perm={PERM.SUBSIDY_CHECK}><PortalPage /></Page>} />
              <Route path="/dealer-updates" element={<Page perm={PERM.DEALER_UPDATES}><DealerUpdatesPage /></Page>} />
              {/* The page's first address (Subsidy check), now the Portal page's Subsidy tab. */}
              <Route path="/subsidy-check" element={<Navigate to="/portal?tab=subsidy" replace />} />
              <Route path="/users" element={<Page perm={PERM.USERS_MANAGE}><UsersPage /></Page>} />
              <Route path="*" element={<HomeRedirect />} />
            </Routes>
            </GuardedRoutes>
          </BrowserRouter>
        </CatalogProvider>
      </AuthProvider>
    </ThemeProvider>
  )
}
