const prisma = require('../utils/database');
const { toWITA, computeLatePenalty } = require('../utils/attendanceHelpers');
const { findShiftById } = require('../utils/shiftResolver');
const { isPartTime } = require('../utils/partTime');

/**
 * Denda keterlambatan bertingkat per pegawai untuk satu rentang tanggal.
 *
 * Dipakai bersama oleh GET /attendance/my-penalty (widget pegawai) dan
 * payrollService (estimasi gaji admin), supaya kedua halaman memotong angka
 * yang sama persis. Aturan tingkat ada di `computeLatePenalty`.
 */

const PENALTY_CONFIG_KEYS = [
  'latePenaltyAmount',
  'latePenaltyAmountHigh',
  'latePenaltyAmountSevere',
  'workStartTime',
  'lateGraceMinutes',
];

const toInt = (v, fallback) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
};

/**
 * Nominal denda + toleransi dari SystemConfig (value disimpan sebagai string).
 */
async function getPenaltyConfig() {
  const configs = await prisma.systemConfig.findMany({
    where: { key: { in: PENALTY_CONFIG_KEYS } },
  });
  const cfg = Object.fromEntries(configs.map((c) => [c.key, c.value]));
  return {
    penaltyLow: toInt(cfg.latePenaltyAmount, 7500),
    penaltyHigh: toInt(cfg.latePenaltyAmountHigh, 15000),
    penaltySevere: toInt(cfg.latePenaltyAmountSevere, 25000),
    graceMinutes: toInt(cfg.lateGraceMinutes, 15),
    defaultWorkStart: cfg.workStartTime || '08:00',
  };
}

/**
 * Hitung denda telat untuk satu pegawai.
 *
 * @param {Object} params
 * @param {Number} params.userId
 * @param {Date}   params.startDate - instant UTC awal rentang (tengah malam WITA)
 * @param {Date}   params.endDate   - instant UTC akhir rentang
 * @param {Object} [params.config]  - hasil getPenaltyConfig() (opsional, untuk batch)
 * @returns {Promise<{config:Object, records:Array, lateCount:Number, withinToleranceCount:Number, totalDeduction:Number, tierCounts:Object}>}
 */
async function computeUserLatePenalties({ userId, startDate, endDate, config }) {
  const cfg = config || await getPenaltyConfig();
  const tierCounts = { low: 0, high: 0, severe: 0 };

  // Part time: satu nominal flat per kejadian telat, bukan denda bertingkat.
  const owner = await prisma.user.findUnique({
    where: { id: userId },
    select: { employmentType: true, latePenaltyFlat: true },
  });
  const flatPenalty = isPartTime(owner) ? owner.latePenaltyFlat : null;

  const lateRecords = await prisma.attendance.findMany({
    where: {
      userId,
      date: { gte: startDate, lte: endDate },
      // Shift part time hanya 6 jam: telat > 1 jam membuat durasinya berubah
      // menjadi HALF_DAY/ABSENT saat absen pulang. Telatnya tetap harus terhitung.
      ...(flatPenalty === null
        ? { status: 'LATE' }
        : { OR: [{ status: 'LATE' }, { status: { in: ['HALF_DAY', 'ABSENT'] }, lateMinutes: { gt: 0 } }] }),
    },
    orderBy: { date: 'asc' },
    select: {
      id: true,
      date: true,
      clockIn: true,
      user: { select: { shiftId: true, shift: { select: { startTime: true } } } },
    },
  });

  if (lateRecords.length === 0) {
    return { config: cfg, flatPenalty, records: [], lateCount: 0, withinToleranceCount: 0, totalDeduction: 0, tierCounts };
  }

  // Ambil UserSchedule untuk semua tanggal LATE sekaligus (batch query).
  //
  // PENTING soal rentang, bukan `in`: kolom `Attendance.date` menyimpan
  // tengah malam WITA sebagai instant UTC (mis. 19 Sep -> 2026-09-18T16:00Z),
  // sedangkan `UserSchedule.date` menyimpan tengah malam UTC (2026-09-19T00:00Z).
  // Filter `date: { in: lateDates }` karena itu TIDAK PERNAH cocok, sehingga
  // jadwal selalu dianggap tidak ada dan jam shift jatuh ke default 08:00.
  // Pakai rentang hari + pencocokan string WITA.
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

  const records = await Promise.all(lateRecords.map(async (r) => {
    const dateStr = toWITA(r.date).toISOString().split('T')[0];

    // Prioritas: UserSchedule hari itu -> default shift user -> config default.
    const userShiftStart = r.user?.shift?.startTime
      ?? (r.user?.shiftId != null ? (await findShiftById(r.user.shiftId))?.startTime : null);
    const shiftStart = scheduleByDate[dateStr] ?? userShiftStart ?? cfg.defaultWorkStart;

    const [shiftH] = shiftStart.split(':').map(Number);
    // Shift Ramadhan (14:xx): toleransi fix 15 mnt, sama seperti sebelumnya.
    const effectiveGrace = shiftH === 14 ? 15 : cfg.graceMinutes;

    const result = computeLatePenalty({
      clockIn: new Date(r.clockIn),
      shiftStart,
      graceMinutes: effectiveGrace,
      dateStr,
      penaltyLow: cfg.penaltyLow,
      penaltyHigh: cfg.penaltyHigh,
      penaltySevere: cfg.penaltySevere,
    });

    return {
      id: r.id,
      date: dateStr,
      clockIn: r.clockIn,
      shiftStart,
      graceMinutes: effectiveGrace,
      minutesLate: result.minutesLate,
      penalty: flatPenalty !== null && !result.withinTolerance ? flatPenalty : result.penalty,
      withinTolerance: result.withinTolerance,
      tier: result.tier,
    };
  }));

  // Yang dihitung sebagai keterlambatan hanya record yang benar-benar melewati
  // toleransi — sama dengan angka di rincian.
  const counted = records.filter((r) => !r.withinTolerance);
  for (const r of counted) tierCounts[r.tier] += 1;
  const totalDeduction = counted.reduce((sum, r) => sum + r.penalty, 0);

  return {
    config: cfg,
    flatPenalty,
    records,
    lateCount: counted.length,
    withinToleranceCount: records.length - counted.length,
    totalDeduction,
    tierCounts,
  };
}

module.exports = { getPenaltyConfig, computeUserLatePenalties };
