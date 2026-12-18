import api from './api';

// Kecilkan foto sebelum diupload: sisi terpanjang maks 1024px, JPEG kualitas 0.75.
// Satu baris absensi menyimpan foto masuk + pulang (base64), dan TiDB membatasi
// satu baris 6 MiB secara default, jadi foto dijaga tetap kecil (biasanya < 200KB).
const MAX_PHOTO_SIDE = 1024;
const PHOTO_QUALITY = 0.75;

const compressPhoto = async (dataUrl) => {
  try {
    const img = await new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = reject;
      image.src = dataUrl;
    });
    const scale = Math.min(1, MAX_PHOTO_SIDE / Math.max(img.width, img.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', PHOTO_QUALITY));
    if (blob) return blob;
  } catch (e) {
    console.warn('Kompres foto gagal, kirim foto asli:', e);
  }
  const res = await fetch(dataUrl);
  return res.blob();
};


// Helper to create FormData
const createAttendanceFormData = (location, notes, photo) => {
  const formData = new FormData();
  if (location) {
    formData.append('location[latitude]', location.latitude);
    formData.append('location[longitude]', location.longitude);
    if (location.accuracy != null) formData.append('location[accuracy]', location.accuracy);
  }
  if (notes) formData.append('notes', notes);
  if (photo) {
    // Convert base64 to blob if needed, or append file directly
    // Assuming photo is a File object or Blob
    formData.append('photo', photo, 'photo.jpg');
  }
  return formData;
};


/**
 * Clock in
 */
export const clockIn = async (location, notes, photo) => {
  // If photo is base64 string (from react-webcam), convert to blob
  let photoBlob = photo;
  if (typeof photo === 'string' && photo.startsWith('data:image')) {
    photoBlob = await compressPhoto(photo);
  }

  const formData = createAttendanceFormData(location, notes, photoBlob);

  const response = await api.post('/attendance/clock-in', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return response.data;
};

/**
 * Clock out
 */
export const clockOut = async (location, photo) => {
  // If photo is base64 string (from react-webcam), convert to blob
  let photoBlob = photo;
  if (typeof photo === 'string' && photo.startsWith('data:image')) {
    photoBlob = await compressPhoto(photo);
  }

  const formData = createAttendanceFormData(location, null, photoBlob);

  const response = await api.post('/attendance/clock-out', formData, {
    headers: { 'Content-Type': 'multipart/form-data' },
  });
  return response.data;
};

/**
 * Get today's attendance
 */
export const getTodayAttendance = async () => {
  const response = await api.get('/attendance/today');
  return response.data;
};

/**
 * Get attendance history
 */
export const getAttendanceHistory = async (params = {}) => {
  const response = await api.get('/attendance/history', { params });
  return response.data;
};

/**
 * Get specific attendance record
 */
export const getAttendanceById = async (id) => {
  const response = await api.get(`/attendance/${id}`);
  return response.data;
};

/**
 * Get monthly summary for dashboard
 */
export const getMonthlySummary = async (month) => {
  const response = await api.get('/attendance/monthly-summary', {
    params: { month }
  });
  return response.data;
};

/**
 * Get late penalty summary for current user
 */
export const getMyPenalty = async (month) => {
  const response = await api.get('/attendance/my-penalty', {
    params: month ? { month } : {}
  });
  return response.data;
};

// Admin services

/**
 * Get all attendance records (admin)
 */
export const getAllAttendance = async (params = {}) => {
  const response = await api.get('/admin/attendance', { params });
  return response.data;
};

/**
 * Update attendance record (admin)
 */
export const updateAttendance = async (id, data) => {
  const response = await api.put(`/admin/attendance/${id}`, data);
  return response.data;
};

/**
 * Get daily report (admin)
 *
 * Dipakai halaman Laporan dulu; setelah halaman itu dihapus, tidak ada UI yang
 * memanggilnya lagi. Sengaja TIDAK dihapus supaya kontrak endpoint backend
 * (`GET /admin/reports/daily`) tetap punya pembungkus di sisi frontend dan
 * tidak perlu ditulis ulang kalau nanti dipakai lagi.
 */
export const getDailyReport = async (params = {}) => {
  const response = await api.get('/admin/reports/daily', { params });
  return response.data;
};

/**
 * Get monthly report (admin) — alasan sama dengan `getDailyReport` di atas.
 */
export const getMonthlyReport = async (params = {}) => {
  const response = await api.get('/admin/reports/monthly', { params });
  return response.data;
};

/**
 * Rekap absensi SELURUH pegawai dengan periode fleksibel (admin).
 *
 * @param {Object} params
 * @param {string} [params.start] - "YYYY-MM-DD" awal rentang (inklusif)
 * @param {string} [params.end]   - "YYYY-MM-DD" akhir rentang (inklusif)
 * @param {string} [params.month] - "YYYY-MM" preset bulan penuh
 * @param {string} [params.date]  - "YYYY-MM-DD" preset satu hari
 * @param {number} [params.userId]     - filter satu pegawai
 * @param {string} [params.department] - filter satu departemen
 * @param {boolean} [params.includeSalary] - true = minta `hourlyRate` +
 *   `estimatedSalary` per pegawai dan `summary.totalEstimatedSalary` (default
 *   tidak dikirim, supaya rekap besar tidak membawa data tarif per jam).
 * @returns {Promise<{success: boolean, data: {period, summary, employees, daily,
 *   holidays, departments, staffOptions}}>} seluruh body respons — payload ada
 *   di `.data`, konsisten dengan getDailyReport/getMonthlyReport.
 */
export const getAttendanceRecap = async (params = {}) => {
  // Buang key kosong/undefined supaya axios tidak mengirim "?start=undefined".
  // `false` sengaja TIDAK dibuang supaya `includeSalary=false` tetap eksplisit.
  const clean = Object.fromEntries(
    Object.entries(params).filter(([, v]) => v !== '' && v !== null && v !== undefined)
  );
  const response = await api.get('/admin/reports/recap', { params: clean });
  return response.data;
};

/**
 * Export rincian absensi (per record) sebagai CSV dari server (admin).
 *
 * Berbeda dari tombol CSV di `AttendanceRecapPanel` yang menyusun CSV di
 * browser dari tabel rekap: fungsi ini mengambil baris MENTAH tiap absensi
 * (tanggal, jam masuk/pulang, lokasi peta, bukti foto) untuk rentang & filter
 * yang sama. Dipindahkan dari halaman Laporan yang dihapus.
 *
 * @param {Object} params
 * @param {string} [params.startDate] - "YYYY-MM-DD"
 * @param {string} [params.endDate]   - "YYYY-MM-DD"
 * @param {number} [params.userId]    - filter satu pegawai
 * @param {string} [params.department] - filter satu departemen
 */
export const exportReport = async (params = {}) => {
  const response = await api.get('/admin/reports/export', {
    params,
    responseType: 'blob',
  });
  return response;
};

/**
 * Get attendance photo as base64 data (authenticated)
 * Uses /data/:type endpoint that returns JSON with base64
 */
export const getAttendancePhotoData = async (photoUrl) => {
  if (!photoUrl) return null;
  // photoUrl is like /api/v1/attendance/photo/123/in or https://.../api/v1/attendance/photo/123/in
  // Convert to data endpoint relative path: /attendance/photo/123/data/in
  const dataUrl = photoUrl.replace(/\/photo\/(\d+)\/(in|out)$/, '/photo/$1/data/$2')
    .replace(/^.*\/api\/v1\//, '/'); // Strip full URL down to relative path
  try {
    const response = await api.get(dataUrl);
    return response.data?.data?.base64 || response.data?.data || response.data?.base64 || null;
  } catch (error) {
    console.error('Failed to fetch photo data:', error);
    return null;
  }
};
