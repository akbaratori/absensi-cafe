import { Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import { AuthProvider } from './contexts/AuthContext';
import { ThemeProvider } from './contexts/ThemeContext';
import ProtectedRoute from './components/shared/ProtectedRoute';
import ErrorBoundary from './components/shared/ErrorBoundary';
import MainLayout from './components/layout/MainLayout';
import AuthLayout from './components/layout/AuthLayout';
import NotificationPermissionBanner from './components/NotificationPermissionBanner';

import lazyWithRetry from './utils/lazyWithRetry';
import { LoadingSpinner } from './components/shared/Loading';

// Halaman yang paling sering dibuka karyawan dimuat langsung (tanpa jeda).
import LoginPage from './pages/auth/LoginPage';
import DashboardPage from './pages/employee/DashboardPage';
import AttendancePage from './pages/employee/AttendancePage';

// Halaman lain dimuat saat dibuka (code-splitting), agar karyawan di HP
// tidak ikut mengunduh halaman admin.
const LeavePage = lazyWithRetry(() => import('./pages/employee/LeavePage'));
const MySchedulePage = lazyWithRetry(() => import('./pages/employee/MySchedulePage'));
const TeamSchedulePage = lazyWithRetry(() => import('./pages/employee/TeamSchedulePage'));
const OvertimePage = lazyWithRetry(() => import('./pages/employee/OvertimePage'));
const AdminDashboardPage = lazyWithRetry(() => import('./pages/admin/AdminDashboardPage'));
const UsersPage = lazyWithRetry(() => import('./pages/admin/UsersPage'));
const AttendanceAdminPage = lazyWithRetry(() => import('./pages/admin/AttendanceAdminPage'));
const AttendanceRecapPage = lazyWithRetry(() => import('./pages/admin/AttendanceRecapPage'));
const AskAIPage = lazyWithRetry(() => import('./pages/admin/AskAIPage'));
const LeaveApprovalPage = lazyWithRetry(() => import('./pages/admin/LeaveApprovalPage'));
const SettingsPage = lazyWithRetry(() => import('./pages/admin/SettingsPage'));
const ShiftManagementPage = lazyWithRetry(() => import('./pages/admin/ShiftManagementPage'));
const SwapApprovalPage = lazyWithRetry(() => import('./pages/admin/SwapApprovalPage'));
const OffDayApprovalPage = lazyWithRetry(() => import('./pages/admin/OffDayApprovalPage'));
const ScheduleManagementPage = lazyWithRetry(() => import('./pages/admin/ScheduleManagementPage'));
const RotationManagementPage = lazyWithRetry(() => import('./pages/admin/RotationManagementPage'));
const PayrollPage = lazyWithRetry(() => import('./pages/admin/PayrollPage'));
const JobdeskClosingPage = lazyWithRetry(() => import('./pages/admin/JobdeskClosingPage'));
const OvertimeApprovalPage = lazyWithRetry(() => import('./pages/admin/OvertimeApprovalPage'));
const FullSchedulePage = lazyWithRetry(() => import('./pages/admin/FullSchedulePage'));

// Spinner di area konten selama halaman lazy dimuat; sidebar/topbar tetap tampil.
const PageFallback = () => <LoadingSpinner size="lg" className="py-24" />;

// Public routes (login)
const PublicRoute = ({ children }) => {
  return <AuthLayout>{children}</AuthLayout>;
};

// Protected routes (require auth)
const EmployeeRoute = ({ children }) => {
  return (
    <ProtectedRoute>
      <MainLayout>
        <Suspense fallback={<PageFallback />}>{children}</Suspense>
      </MainLayout>
    </ProtectedRoute>
  );
};

// Admin routes (require admin)
const AdminRoute = ({ children }) => {
  return (
    <ProtectedRoute requireAdmin>
      <MainLayout>
        <Suspense fallback={<PageFallback />}>{children}</Suspense>
      </MainLayout>
    </ProtectedRoute>
  );
};

function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <ThemeProvider>
          <ErrorBoundary>
          <Toaster
            position="top-right"
            toastOptions={{
              duration: 3000,
              style: {
                background: '#363636',
                color: '#fff',
              },
              success: {
                duration: 3000,
                iconTheme: {
                  primary: '#10b981',
                  secondary: '#fff',
                },
              },
              error: {
                duration: 5000,
                iconTheme: {
                  primary: '#ef4444',
                  secondary: '#fff',
                },
              },
            }}
          />

          <Routes>
            {/* Public routes */}
            <Route
              path="/login"
              element={
                <PublicRoute>
                  <LoginPage />
                </PublicRoute>
              }
            />

            {/* Protected employee routes */}
            <Route
              path="/dashboard"
              element={
                <EmployeeRoute>
                  <DashboardPage />
                </EmployeeRoute>
              }
            />

            <Route
              path="/attendance"
              element={
                <EmployeeRoute>
                  <AttendancePage />
                </EmployeeRoute>
              }
            />

            <Route
              path="/leaves"
              element={
                <EmployeeRoute>
                  <LeavePage />
                </EmployeeRoute>
              }
            />

            <Route
              path="/my-schedule"
              element={
                <EmployeeRoute>
                  <MySchedulePage />
                </EmployeeRoute>
              }
            />

            <Route
              path="/full-schedule"
              element={
                <EmployeeRoute>
                  <TeamSchedulePage />
                </EmployeeRoute>
              }
            />

            <Route
              path="/overtime"
              element={
                <EmployeeRoute>
                  <OvertimePage />
                </EmployeeRoute>
              }
            />

            {/* Protected admin routes */}
            <Route
              path="/admin/dashboard"
              element={
                <AdminRoute>
                  <AdminDashboardPage />
                </AdminRoute>
              }
            />
            <Route
              path="/admin/users"
              element={
                <AdminRoute>
                  <UsersPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/attendance"
              element={
                <AdminRoute>
                  <AttendanceAdminPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/attendance-recap"
              element={
                <AdminRoute>
                  <AttendanceRecapPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/ask-ai"
              element={
                <AdminRoute>
                  <AskAIPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/leaves"
              element={
                <AdminRoute>
                  <LeaveApprovalPage />
                </AdminRoute>
              }
            />

            {/* Halaman Laporan (`/admin/reports`) dihapus: isinya sudah pindah ke
                Rekap Absensi (kartu Estimasi Gaji + tombol "Rincian CSV").
                Endpoint `/admin/reports/*` di backend tetap ada karena masih
                dipakai Rekap Absensi dan test. */}

            <Route
              path="/admin/settings"
              element={
                <AdminRoute>
                  <SettingsPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/shifts"
              element={
                <AdminRoute>
                  <ShiftManagementPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/swaps"
              element={
                <AdminRoute>
                  <SwapApprovalPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/off-days"
              element={
                <AdminRoute>
                  <OffDayApprovalPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/schedules"
              element={
                <AdminRoute>
                  <ScheduleManagementPage />
                </AdminRoute>
              }
            />
            <Route
              path="/admin/rotation"
              element={
                <AdminRoute>
                  <RotationManagementPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/payroll"
              element={
                <AdminRoute>
                  <PayrollPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/jobdesk-closing"
              element={
                <AdminRoute>
                  <JobdeskClosingPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/overtime"
              element={
                <AdminRoute>
                  <OvertimeApprovalPage />
                </AdminRoute>
              }
            />

            <Route
              path="/admin/full-schedule"
              element={
                <AdminRoute>
                  <FullSchedulePage />
                </AdminRoute>
              }
            />



            {/* Default redirect */}
            <Route path="/" element={<Navigate to="/dashboard" replace />} />

            {/* 404 fallback */}
            <Route
              path="*"
              element={
                <div className="min-h-screen bg-stone-50 flex items-center justify-center px-4">
                  <div className="text-center">
                    <div className="text-6xl mb-4">☕</div>
                    <h1 className="text-4xl font-bold text-gray-900 mb-2">404</h1>
                    <p className="text-gray-600 mb-6">Halaman yang kamu cari tidak ditemukan</p>
                    <button
                      onClick={() => window.location.href = '/dashboard'}
                      className="btn btn-primary px-6 py-3"
                    >
                      Kembali ke Dasbor
                    </button>
                  </div>
                </div>
              }
            />
          </Routes>

          {/* Push notification permission banner (shows for logged-in users) */}
          <NotificationPermissionBanner />

          </ErrorBoundary>
        </ThemeProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}

export default App;
