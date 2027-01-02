const express = require('express');
const router = express.Router();
const rotationController = require('../controllers/rotationController');
const backupController = require('../controllers/backupController');
const { authenticate, authorize } = require('../middleware/auth');

// All rotation routes require authentication
router.use(authenticate);

// Employee's own schedule (new rotation scheme)
router.get('/my-schedule', authorize('ADMIN', 'EMPLOYEE'), rotationController.getMySchedule);

// Backward-compatible alias: legacy frontend calls /rotation/positions
router.get('/positions', authorize('ADMIN'), rotationController.listPositions);

// Jadwal lengkap semua posisi untuk pegawai (hanya baca, data sudah disaring).
// WAJIB di atas route '/:id'.
router.get('/team-schedule', authorize('ADMIN', 'EMPLOYEE'), rotationController.getTeamSchedule);

// All positions schedule for a given week
router.get('/all-schedules', authorize('ADMIN'), rotationController.getAllSchedules);

// Laporan bulanan jobdesk Kitchen (dari KitchenJobdeskLog, pisah rotationVersion 1 vs 2).
// WAJIB di atas route '/:id' agar tidak tertangkap sebagai parameter id.
router.get('/kitchen-jobdesk-report', authorize('ADMIN'), rotationController.getKitchenJobdeskReport);

// Cakupan stasiun dapur A–D per hari (READ-ONLY) — dipakai tampilan jadwal untuk
// menandai "stasiun belum ada pegawainya". WAJIB di atas route '/:id'.
router.get('/kitchen-station-coverage', authorize('ADMIN'), rotationController.getKitchenStationCoverage);

// Manual Off-days
router.get('/manual-off-days', rotationController.getManualOffDays);

// Union SEMUA sumber libur (untuk Jadwal Lengkap)
router.get('/off-days-all', authorize('ADMIN'), rotationController.getAllOffDays);
router.post('/manual-off-days', authorize('ADMIN'), rotationController.saveManualOffDays);

// Backup assignments
router.get('/backups', authorize('ADMIN'), backupController.listBackups.bind(backupController));
router.get('/backup-candidates', authorize('ADMIN'), backupController.getBackupCandidates.bind(backupController));
router.post('/backups', authorize('ADMIN'), backupController.createBackup.bind(backupController));
router.delete('/backups/:id', authorize('ADMIN'), backupController.deleteBackup.bind(backupController));

// Position management (ADMIN only)
router.get('/', authorize('ADMIN'), rotationController.listPositions);
router.post('/', authorize('ADMIN'), rotationController.createPosition);

// Roster snapshot per bulan ('YYYY-MM') — WAJIB di atas route '/:id' agar tidak
// tertangkap sebagai parameter id. Simpan/edit/hapus roster bulan DEPAN secara
// terpisah tanpa menyentuh roster bulan berjalan.
router.get('/:id/roster-month', authorize('ADMIN'), rotationController.getRosterMonth);
router.put('/:id/roster-month', authorize('ADMIN'), rotationController.saveRosterMonth);
router.delete('/:id/roster-month', authorize('ADMIN'), rotationController.deleteRosterMonth);

router.get('/:id', authorize('ADMIN'), rotationController.getPosition);
router.put('/:id', authorize('ADMIN'), rotationController.updatePosition);
router.get('/:id/jobdesks', authorize('ADMIN'), rotationController.listJobdesks);
router.put('/:id/jobdesks', authorize('ADMIN'), rotationController.setJobdesks);
router.delete('/:id', authorize('ADMIN'), rotationController.deletePosition);

// Roster management (ADMIN only)
router.post('/:id/roster', authorize('ADMIN'), rotationController.setRoster);
router.post('/:id/roster/insert', authorize('ADMIN'), rotationController.insertRosterMember);
router.post('/:id/roster/remove', authorize('ADMIN'), rotationController.removeRosterMember);

// Tukar Shift 1 <-> 2 (rolling tetap jalan): pratinjau lalu terapkan ke roster
router.get('/:id/swap-shifts', authorize('ADMIN'), rotationController.getShiftSwapPlan);
router.post('/:id/swap-shifts', authorize('ADMIN'), rotationController.applyShiftSwap);

// Schedule generation & viewing (ADMIN + EMPLOYEE can view)
router.post('/:id/generate-week', authorize('ADMIN'), rotationController.generateWeek);
// Satu minggu + laporan kekurangan staff minggu itu. Dipakai UI "Generate
// Jadwal" per-minggu karena /generate-month (semua minggu sekaligus) melewati
// batas 60 s function Vercel -> 504.
router.post('/:id/generate-week-with-check', authorize('ADMIN'), rotationController.generateWeekWithCheck);
router.post('/:id/generate-month', authorize('ADMIN'), rotationController.generateMonth);
router.get('/:id/schedule', authorize('ADMIN', 'EMPLOYEE'), rotationController.getSchedule);
router.get('/:id/schedules', authorize('ADMIN', 'EMPLOYEE'), rotationController.listSchedules);

// Backup satu bulan untuk satu posisi: rencana (baca saja) lalu simpan
router.get('/:id/backup-month', authorize('ADMIN'), backupController.getMonthlyPlan.bind(backupController));
router.post('/:id/backup-month', authorize('ADMIN'), backupController.saveMonthlyBackups.bind(backupController));

// Monthly schedule view & manual override (edit hasil generate)
router.get('/:id/month-schedule', authorize('ADMIN'), rotationController.getMonthSchedule);
router.put('/:id/schedule-assignment', authorize('ADMIN'), rotationController.setScheduleAssignment);
router.delete('/:id/schedule-assignment', authorize('ADMIN'), rotationController.removeScheduleAssignment);

module.exports = router;