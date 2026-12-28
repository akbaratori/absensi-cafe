import api from './api';

/**
 * Get all users
 */
export const getUsers = async (params = {}) => {
  const response = await api.get('/admin/users', { params });
  return response.data;
};

/**
 * Get user by ID
 */
export const getUserById = async (id) => {
  const response = await api.get(`/admin/users/${id}`);
  return response.data;
};

/**
 * Create new user
 */
export const createUser = async (data) => {
  const response = await api.post('/admin/users', data);
  return response.data;
};

/**
 * Update user
 */
export const updateUser = async (id, data) => {
  const response = await api.put(`/admin/users/${id}`, data);
  return response.data;
};

/**
 * Deactivate user
 */
export const deleteUser = async (id) => {
  const response = await api.delete(`/admin/users/${id}`);
  return response.data;
};

/**
 * Hapus BEBERAPA pengguna sekaligus
 * POST /api/v1/admin/users/bulk-delete
 * @param {number[]} ids daftar id pengguna yang dihapus (maks 100)
 * @returns {{ deletedCount, failed, skippedIds }} ringkasan hasil per pengguna
 */
export const bulkDeleteUsers = async (ids) => {
  const response = await api.post('/admin/users/bulk-delete', { ids });
  return response.data;
};

/**
 * Get next available Employee ID
 */
export const getNextEmployeeId = async (role = 'EMPLOYEE') => {
  const response = await api.get('/admin/users/next-id', { params: { role } });
  return response.data;
};

/**
 * Get system configuration
 */
export const getConfig = async () => {
  const response = await api.get('/admin/config');
  return response.data;
};

/**
 * Update system configuration
 */
export const updateConfig = async (data) => {
  const response = await api.put('/admin/config', data);
  return response.data;
};

export const deleteAttendance = async (id) => {
  const response = await api.delete(`/admin/attendance/${id}`);
  return response.data;
};

/**
 * Update data absensi (jam, status, catatan)
 * PUT /api/v1/admin/attendance/:id
 * body: { clockIn, clockOut, status, notes } — semua opsional, gunakan format ISO string
 */
export const updateAttendance = async (id, data) => {
  const response = await api.put(`/admin/attendance/${id}`, data);
  return response.data;
};

/**
 * Tambah absensi manual untuk tanggal lampau
 * POST /api/v1/admin/attendance
 * body: { userId, date (YYYY-MM-DD), clockIn (HH:mm), clockOut (HH:mm), status, notes }
 */
export const createAttendance = async (data) => {
  const response = await api.post('/admin/attendance', data);
  return response.data;
};

/**
 * Catat pulang awal sakit & opsi kompensasi libur
 * @param {Object} data { userId, date, clockOut, reason, convertOffDayDate }
 */
export const processSickEarlyLeave = async (data) => {
  const response = await api.post('/admin/attendance/sick-early-leave', data);
  return response.data;
};

/**
 * Isi jam pulang otomatis untuk record yang lupa clock-out.
 * Jam pulang = akhir shift efektif + 1 jam, lalu durasi dinilai aturan setengah hari.
 * @param {Object} data { from?, to?, userId?, dryRun? } — dryRun true = pratinjau saja
 */
export const fillMissingClockOut = async (data) => {
  const response = await api.post('/admin/attendance/fill-missing-clockout', data);
  return response.data;
};

/**
 * Hapus SEMUA data absensi (untuk testing/reset)
 */
export const deleteAllAttendance = async () => {
  const response = await api.delete('/admin/attendance/all');
  return response.data;
};

/**
 * Pantauan pegawai part time (telat, SP, libur, kontrak). Default bulan ini.
 */
export const getPartTimeSummary = async (month) => {
  const response = await api.get('/payroll/part-time', { params: { month } });
  return response.data;
};

/**
 * Get dashboard statistics
 */
export const getDashboardStats = async () => {
  const response = await api.get('/admin/dashboard-stats');
  return response.data;
};
