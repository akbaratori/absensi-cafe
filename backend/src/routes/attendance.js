const express = require('express');
const router = express.Router();
const attendanceController = require('../controllers/attendanceController');
const { authenticate, authorize } = require('../middleware/auth');
const { validate, validateQuery } = require('../utils/validator');
const {
  clockInSchema,
  clockOutSchema,
  attendanceHistorySchema,
} = require('../utils/validator');
const { asyncHandler, successResponse, errorResponse } = require('../utils/response');
const prisma = require('../utils/database');
const upload = require('../middleware/upload');
const { attendanceActionLimiter } = require('../middleware/rateLimiter');
const { sendDailyAttendanceReport } = require('../services/whatsappService');
const { optionalAuth } = require('../middleware/auth');
const { toWITA } = require('../utils/attendanceHelpers');
const { findShiftById } = require('../utils/shiftResolver');
const { asyncHandler: ah } = require('../utils/response');
const attendanceService = require('../services/attendanceService');

/**
 * POST /api/v1/attendance/cron/daily-report
 *
 * Dipanggil layanan cron (cron-job.org / Vercel Cron / sejenis) untuk mengirim
 * LAPORAN ABSENSI HARIAN CAFE ke grup WhatsApp.
 *
 * Body opsional: { date: 'YYYY-MM-DD', target: '628xxx@g.us' }.
 * Tanpa body, tanggal dihitung dari WITA (UTC+8) — bukan jam server.
 *
 * Aman dipanggil berkali-kali: mengirim ulang laporan tanggal yang sama hanya
 * memperbarui angka, tidak menulis/mengubah data absensi (read-only). `force`
 * diperlukan untuk mengirim ulang tanggal yang sudah pernah dikirim.
 *
 * Auth bersifat OPSIONAL supaya URL cron tidak pernah mengembalikan 500 yang
 * bikin cron mengulang terus: kalau CRON_SECRET diset, caller WAJIB memakai
 * header Authorization: Bearer <CRON_SECRET>.
 */
router.post('/cron/daily-report', optionalAuth, ah(async (req, res) => {
  const cronSecret = process.env.CRON_SECRET;
  const expected = `Bearer ${cronSecret}`;
  const provided = req.headers.authorization;

  // Hanya ADMIN yang boleh memanggil manual dari dalam aplikasi. Cron (tanpa
  // token user) diverifikasi lewat CRON_SECRET.
  const manualCallerAllowed = req.user && req.user.role === 'ADMIN';
  if (!manualCallerAllowed) {
    if (!cronSecret) {
      return errorResponse(
        res, 503, 'CRON_NOT_CONFIGURED',
        'CRON_SECRET belum diset. Set env CRON_SECRET lalu panggil ulang dengan header Authorization: Bearer <CRON_SECRET>.',
      );
    }
    if (provided !== expected) {
      return errorResponse(res, 401, 'UNAUTHORIZED', 'Authorization header tidak cocok dengan CRON_SECRET');
    }
  }

  // Tanggal default memakai WITA (UTC+8) agar cocok dengan data absensi.
  const WITA_OFFSET_MS = 8 * 60 * 60 * 1000;
  const nowWITA = new Date(Date.now() + WITA_OFFSET_MS);
  const date = (req.body?.date || req.query.date || nowWITA.toISOString().slice(0, 10));

  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
    return errorResponse(res, 400, 'VALIDATION_ERROR', 'Parameter date harus format YYYY-MM-DD');
  }

  const waConfig = await prisma.systemConfig.findMany({
    where: { key: { in: ['waGroupTarget', 'waToken'] } },
  });
  const waCfg = Object.fromEntries(waConfig.map((c) => [c.key, c.value]));
  if (waCfg.waToken) process.env.FONNTE_TOKEN = waCfg.waToken;

  // `target` dari body hanya untuk uji coba; default tetap grup dari config/env.
  const target = req.body?.target || waCfg.waGroupTarget || process.env.WA_GROUP_TARGET;

  const result = await attendanceService.getDailySummary(date);
  const wa = await sendDailyAttendanceReport({
    date: result.date || date,
    summary: result.summary,
    records: result.records,
  }, target);

  // 502 kalau pengiriman gagal supaya cron melaporkannya sebagai error.
  const status = wa && wa.success ? 200 : 502;
  return successResponse(res, status, {
    date: result.date || date,
    sent: Boolean(wa && wa.success),
    reason: wa && wa.success ? null : (wa?.reason || 'Kirim WhatsApp gagal'),
    summary: result.summary,
  }, wa && wa.success ? 'Laporan absensi harian terkirim ke grup WhatsApp' : 'Laporan dibuat, pengiriman WhatsApp gagal');
}));

module.exports = router;

router.post('/clock-in', authenticate, authorize('EMPLOYEE', 'ADMIN'), attendanceActionLimiter, upload.single('photo'), validate(clockInSchema), attendanceController.clockIn);
router.post('/clock-out', authenticate, authorize('EMPLOYEE', 'ADMIN'), attendanceActionLimiter, upload.single('photo'), validate(clockOutSchema), attendanceController.clockOut);
router.get('/today', authenticate, authorize('EMPLOYEE', 'ADMIN'), attendanceController.getToday);
router.get('/history', authenticate, authorize('EMPLOYEE', 'ADMIN'), validateQuery(attendanceHistorySchema), attendanceController.getHistory);
router.get('/monthly-summary', authenticate, authorize('EMPLOYEE', 'ADMIN'), attendanceController.getMonthlySummary);

/**
 * GET /api/v1/attendance/my-penalty?month=YYYY-MM
 * Rekap denda keterlambatan bertingkat:
 *   - Terlambat 15–30 mnt → latePenaltyAmount    (default Rp 7.500)
 *   - Terlambat > 30 mnt  → latePenaltyAmountHigh (default Rp 15.000)
 *
 * Menit terlambat dihitung dari shift aktual (UserSchedule → Shift),
 * bukan workStartTime global — fix untuk Shift Ramadhan (14:00).
 *
 * `lateCount` = jumlah record yang BENAR-BENAR melewati toleransi. Record yang
 * statusnya LATE tetapi jam masuknya masih di dalam toleransi (mis. 11:01 untuk
 * shift 2 yang toleran sampai 11:15) tidak dihitung dan tidak didenda; record
 * itu tetap dikirim di `records` dengan `withinTolerance: true` supaya tidak
 * ada angka yang disembunyikan.
 */
router.get('/my-penalty', authenticate, authorize('EMPLOYEE', 'ADMIN'), asyncHandler(async (req, res) => {
  const userId = req.user.id;
  // Default bulan berjalan WITA, bukan zona waktu server.
  const monthStr = req.query.month || toWITA(new Date()).toISOString().slice(0, 7);

  const [year, month] = monthStr.split('-').map(Number);
  // Gunakan WITA (UTC+8) agar range bulan konsisten dengan data yang disimpan
  const startDate = new Date(`${year}-${String(month).padStart(2, '0')}-01T00:00:00+08:00`);
  const lastDay = new Date(year, month, 0).getDate(); // hari terakhir bulan
  const endDate = new Date(`${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59:59+08:00`);

  // Config denda dan grace period
  const configs = await prisma.systemConfig.findMany({
    where: { key: { in: ['latePenaltyAmount', 'latePenaltyAmountHigh', 'workStartTime', 'lateGraceMinutes'] } }
  });
  const cfgMap = Object.fromEntries(configs.map(c => [c.key, c.value]));

  const penaltyLow = parseInt(cfgMap.latePenaltyAmount ?? '7500');
  const penaltyHigh = parseInt(cfgMap.latePenaltyAmountHigh ?? '15000');
  const graceMin = parseInt(cfgMap.lateGraceMinutes ?? '15');
  const defaultWorkStart = cfgMap.workStartTime ?? '08:00';

  // Ambil LATE records + shift default user
  const lateRecords = await prisma.attendance.findMany({
    where: { userId, status: 'LATE', date: { gte: startDate, lte: endDate } },
    orderBy: { date: 'asc' },
    select: {
      id: true,
      date: true,
      clockIn: true,
      user: { select: { shiftId: true, shift: { select: { startTime: true } } } },
    },
  });

  if (lateRecords.length === 0) {
    return successResponse(res, 200, {
      month: monthStr, lateCount: 0, penaltyLow, penaltyHigh, totalDeduction: 0, records: [],
    });
  }

  // Ambil UserSchedule untuk semua tanggal LATE sekaligus (batch query).
  //
  // PENTING soal rentang, bukan `in`: kolom `Attendance.date` menyimpan
  // tengah malam WITA sebagai instant UTC (mis. 19 Sep -> 2026-09-18T16:00Z),
  // sedangkan `UserSchedule.date` menyimpan tengah malam UTC (2026-09-19T00:00Z).
  // Filter `date: { in: lateDates }` karena itu TIDAK PERNAH cocok, sehingga
  // jadwal selalu dianggap tidak ada dan jam shift jatuh ke default 08:00 —
  // staff shift 2 yang telat 11 menit dihitung telat ~3 jam dan dendanya
  // melonjak ke tier tertinggi. Pakai rentang hari + pencocokan string WITA.
  const rangeStart = new Date(Math.min(...lateRecords.map((r) => r.date.getTime())) - 86400000);
  const rangeEnd = new Date(Math.max(...lateRecords.map((r) => r.date.getTime())) + 2 * 86400000);
  const schedules = await prisma.userSchedule.findMany({
    where: { userId, date: { gte: rangeStart, lte: rangeEnd } },
    select: { date: true, shiftId: true, shift: { select: { startTime: true } } },
  });
  // Map: "YYYY-MM-DD" (WITA) -> jam mulai shift hari itu
  const scheduleByDate = {};
  for (const s of schedules) {
    const key = toWITA(s.date).toISOString().split('T')[0];
    const start = s.shift?.startTime
      // `shiftId` menggantung (mis. 2 padahal tabel `shifts` berisi 1, 3, 5)
      // membuat relasi `shift` null; pulihkan lewat NAMA sebelum menyerah ke
      // jam default, supaya denda dihitung terhadap shift yang benar.
      ?? (s.shiftId != null ? (await findShiftById(s.shiftId))?.startTime : null);
    if (start) scheduleByDate[key] = start;
  }

  // Helper: "HH:mm" → menit sejak tengah malam
  const parseMins = (t) => { const [h, m] = (t || '08:00').split(':').map(Number); return h * 60 + m; };

  const records = await Promise.all(lateRecords.map(async (r) => {
    // Gunakan WITA (UTC+8) untuk format tanggal agar konsisten dengan riwayat absensi
    const dateStr = toWITA(r.date).toISOString().split('T')[0];

    // Prioritas: UserSchedule hari itu → default shift user → config default.
    // Shift default pun bisa menggantung (shiftId menunjuk baris yang tidak ada),
    // jadi pulihkan lewat NAMA dulu sebelum jatuh ke jam default.
    const userShiftStart = r.user?.shift?.startTime
      ?? (r.user?.shiftId != null ? (await findShiftById(r.user.shiftId))?.startTime : null);
    const shiftStart = scheduleByDate[dateStr]
      ?? userShiftStart
      ?? defaultWorkStart;

    const [shiftH] = shiftStart.split(':').map(Number);
    // Shift Ramadhan (14:xx): toleransi fix 15 mnt dari 14:00 → sama seperti di attendanceHelpers
    const effectiveGrace = shiftH === 14 ? 15 : graceMin;

    const shiftStartMins = parseMins(shiftStart);
    const ci = new Date(r.clockIn);
    // Konversi ke WITA (UTC+8) sebelum ambil jam:menit, agar konsisten dengan shiftStart yang dalam WITA
    const ciWITA = new Date(ci.getTime() + 8 * 60 * 60 * 1000);
    const clockInMins = ciWITA.getUTCHours() * 60 + ciWITA.getUTCMinutes();

    // Menit telat dihitung dari AKHIR toleransi (batas 11:15 untuk shift 2),
    // bukan dari jam mulai shift. `Math.max(1, ...)` yang lama membuat jam masuk
    // 11:01 — masih di dalam toleransi 15 menit — tetap muncul sebagai
    // "telat 1 menit" berikut denda Rp 7.500. Padahal selama masih di dalam
    // toleransi, tidak ada keterlambatan sama sekali: menitnya 0, dendanya 0.
    const rawLate = clockInMins - shiftStartMins - effectiveGrace;
    const withinTolerance = rawLate <= 0;
    const minutesLate = withinTolerance ? 0 : rawLate;
    const penalty = withinTolerance ? 0 : (minutesLate > 30 ? penaltyHigh : penaltyLow);

    return {
      id: r.id,
      date: dateStr,
      clockIn: r.clockIn,
      shiftStart,
      graceMinutes: effectiveGrace,
      minutesLate,
      penalty,
      withinTolerance,
      tier: withinTolerance ? 'none' : (minutesLate > 30 ? 'high' : 'low'),
    };
  }));

  // Yang dihitung sebagai keterlambatan hanya record yang benar-benar melewati
  // toleransi — sama dengan angka yang tampil di rincian, jadi ringkasan dan
  // daftar tidak mungkin berbeda.
  const counted = records.filter((r) => !r.withinTolerance);
  const totalDeduction = counted.reduce((sum, r) => sum + r.penalty, 0);

  return successResponse(res, 200, {
    month: monthStr,
    lateCount: counted.length,
    withinToleranceCount: records.length - counted.length,
    penaltyLow,
    penaltyHigh,
    totalDeduction,
    records,
  });
}));

router.get('/photo/:id/:type', authenticate, authorize('EMPLOYEE', 'ADMIN'), asyncHandler(async (req, res) => {
  const { id, type } = req.params;
  const field = type === 'in' ? 'clockInPhoto' : 'clockOutPhoto';

  const record = await prisma.attendance.findUnique({
    where: { id: parseInt(id) },
    select: { [field]: true },
  });

  if (!record || !record[field]) {
    return res.status(404).json({ success: false, message: 'Photo not found' });
  }

  const base64 = record[field];
  const img = Buffer.from(base64, 'base64');

  // Detect MIME type from base64 magic bytes
  let contentType = 'image/jpeg'; // default
  if (base64.startsWith('iVBORw0KGgo')) {
    contentType = 'image/png';
  } else if (base64.startsWith('/9j/')) {
    contentType = 'image/jpeg';
  } else if (base64.startsWith('R0lGOD')) {
    contentType = 'image/gif';
  } else if (base64.startsWith('UklGR')) {
    contentType = 'image/webp';
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': img.length,
    'Cache-Control': 'public, max-age=31536000',
  });
  res.end(img);
}));

router.get('/photo/:id/data/:type', authenticate, authorize('EMPLOYEE', 'ADMIN'), asyncHandler(async (req, res) => {
  const { id, type } = req.params;
  const field = type === 'in' ? 'clockInPhoto' : 'clockOutPhoto';

  const record = await prisma.attendance.findUnique({
    where: { id: parseInt(id) },
    select: { [field]: true },
  });

  if (!record || !record[field]) {
    return res.status(404).json({ success: false, message: 'Photo not found' });
  }

  return successResponse(res, 200, { base64: record[field] });
}));

router.get('/:id', authenticate, authorize('EMPLOYEE', 'ADMIN'), attendanceController.getById);

module.exports = router;
