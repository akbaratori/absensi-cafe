import api from './api';

const rotationService = {
  // Posisi
  listPositions: () => api.get('/rotation'),
  // `month` ('YYYY-MM'): roster bulan itu + pratinjau Senin pertamanya
  getPosition: (id, weekStart, month) =>
    api.get(`/rotation/${id}`, { params: { weekStart, month } }),
  createPosition: (data) => api.post('/rotation', data),
  updatePosition: (id, data) => api.put(`/rotation/${id}`, data),
  getJobdesks: (id) => api.get(`/rotation/${id}/jobdesks`),
  setJobdesks: (id, names) => api.put(`/rotation/${id}/jobdesks`, { names }),
  deletePosition: (id) => api.delete(`/rotation/${id}`),

  // Roster
  setRoster: (id, roster) => api.post(`/rotation/${id}/roster`, { roster }),
  insertRosterMember: (id, userId, orderIndex) =>
    api.post(`/rotation/${id}/roster/insert`, { userId, orderIndex }),
  removeRosterMember: (id, userId) =>
    api.post(`/rotation/${id}/roster/remove`, { userId }),

  // Roster snapshot per bulan (bulan depan, terpisah dari roster bulan berjalan)
  getRosterMonth: (id, month) =>
    api.get(`/rotation/${id}/roster-month`, { params: { month } }),
  saveRosterMonth: (id, month, roster) =>
    api.put(`/rotation/${id}/roster-month`, { month, roster }),
  deleteRosterMonth: (id, month) =>
    api.delete(`/rotation/${id}/roster-month`, { params: { month } }),

  // Tukar Shift 1 <-> 2 mulai satu bulan. Setelah apply, minggu yang dikembalikan
  // server wajib digenerate ulang lewat generateWeekWithCheck.
  getShiftSwapPlan: (id, month) =>
    api.get(`/rotation/${id}/swap-shifts`, { params: { month } }),
  applyShiftSwap: (id, month, shift1UserIds) =>
    api.post(`/rotation/${id}/swap-shifts`, { month, shift1UserIds }),

  // Jadwal
  generateWeek: (id, weekStart) =>
    api.post(`/rotation/${id}/generate-week`, { weekStart }),
  // Satu minggu + laporan kekurangan staff minggu itu. Dipakai UI generate
  // bulanan per-minggu karena /generate-month (semua minggu sekaligus) melewati
  // batas waktu function Vercel -> 504.
  generateWeekWithCheck: (id, weekStart, month) =>
    api.post(`/rotation/${id}/generate-week-with-check`, { weekStart, month }),
  generateMonth: (id, month) =>
    api.post(`/rotation/${id}/generate-month`, { month }),
  getSchedule: (id, weekStart) =>
    api.get(`/rotation/${id}/schedule`, { params: { weekStart } }),
  listSchedules: (id, startWeek, endWeek) =>
    api.get(`/rotation/${id}/schedules`, { params: { startWeek, endWeek } }),

  // Jadwal bulanan per posisi + override manual (edit hasil generate)
  getMonthSchedule: (id, month) =>
    api.get(`/rotation/${id}/month-schedule`, { params: { month } }),
  setScheduleAssignment: (id, data) =>
    api.put(`/rotation/${id}/schedule-assignment`, data),
  removeScheduleAssignment: (id, data) =>
    api.delete(`/rotation/${id}/schedule-assignment`, { data }),

  // Semua jadwal posisi untuk satu minggu (FullSchedulePage)
  getAllSchedules: (weekStart) =>
    api.get('/rotation/all-schedules', { params: { weekStart } }),

  // Semua jadwal posisi untuk satu bulan (FullSchedulePage - mode bulan)
  getAllSchedulesMonth: (month) =>
    api.get('/rotation/all-schedules', { params: { month } }),

  // Jadwal lengkap semua posisi, versi pegawai (hanya baca)
  getTeamSchedule: (weekStart) =>
    api.get('/rotation/team-schedule', { params: { weekStart } }),

  // Jadwal milik karyawan (skema rotasi baru)
  getMySchedule: (from, to) =>
    api.get('/rotation/my-schedule', { params: { from, to } }),

  // Manual Off-days (month-based: month = "YYYY-MM")
  getManualOffDays: (weekStart) =>
    api.get('/rotation/manual-off-days', { params: { weekStart } }),
  saveManualOffDays: (weekStart, offDays) =>
    api.post('/rotation/manual-off-days', { weekStart, offDays }),
  getManualOffDaysMonth: (month) =>
    api.get('/rotation/manual-off-days', { params: { month } }),
  // Union SEMUA sumber libur (cuti, tukar libur, libur mingguan, libur nasional, manual)
  getAllOffDaysMonth: (month) =>
    api.get('/rotation/off-days-all', { params: { month } }),
  saveManualOffDaysMonth: (month, offDays) =>
    api.post('/rotation/manual-off-days', { month, offDays }),

  // Cakupan stasiun dapur A–D per hari (tanda "stasiun kosong" di tampilan jadwal)
  getKitchenStationCoverage: (startDate, endDate) =>
    api.get('/rotation/kitchen-station-coverage', { params: { startDate, endDate } }),

  // Backup assignments
  listBackups: (date) =>
    api.get('/rotation/backups', { params: { date } }),
  getBackupCandidates: (date, absentPositionId, shiftNumber) =>
    api.get('/rotation/backup-candidates', { params: { date, absentPositionId, shiftNumber } }),
  createBackup: (data) =>
    api.post('/rotation/backups', data),
  // Backup satu bulan untuk satu posisi (rencana dihitung server, belum tersimpan)
  getMonthlyBackupPlan: (positionId, month, userIds) =>
    api.get(`/rotation/${positionId}/backup-month`, { params: { month, userIds: userIds.join(',') } }),
  saveMonthlyBackups: (positionId, month, assignments) =>
    api.post(`/rotation/${positionId}/backup-month`, { month, assignments }),
  deleteBackup: (id) =>
    api.delete(`/rotation/backups/${id}`),
};

export default rotationService;
