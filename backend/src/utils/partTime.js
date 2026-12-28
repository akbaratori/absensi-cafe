/**
 * Aturan pegawai PART TIME (fungsi murni, tanpa DB).
 *
 *   - Gaji bulanan tetap: sebulan penuh dibayar penuh, baik 26 maupun 27 hari kerja.
 *   - Bulan yang belum selesai / kontrak tidak mencakup sebulan penuh:
 *     hari masuk x gaji harian, maksimal sebesar gaji bulanan.
 *   - Tidak masuk melebihi 4 kali sebulan: potongan flat per hari kelebihan.
 *   - Surat Peringatan dihitung per bulan dari jumlah telat.
 */
const PART_TIME = 'PART_TIME';
const OFF_QUOTA_PER_MONTH = 4;
const WORK_DAYS_BASIS = 26;
const SEVERE_LATE_MINUTES = 60;

const isPartTime = (user) => user?.employmentType === PART_TIME;

/** Gaji per hari, dibulatkan ke Rp 500 terdekat (1.000.000 / 26 -> 38.500). */
const dailyRateOf = (monthlySalary) =>
  Math.round((Number(monthlySalary) || 0) / WORK_DAYS_BASIS / 500) * 500;

/** Telat 3x = SP1, 4x = SP2, 5x atau pernah > 60 menit = SP3. */
const warningLevelOf = (lateCount, hasSevereLate) => {
  if (hasSevereLate || lateCount >= 5) return 3;
  if (lateCount === 4) return 2;
  if (lateCount === 3) return 1;
  return 0;
};

/**
 * Level SP tertinggi dari record hasil latePenaltyService, dihitung per bulan.
 * "> 60 menit" diukur dari jam mulai shift, sama dengan tingkat denda berat.
 */
const warningFromRecords = (records) => {
  const byMonth = {};
  for (const r of records) {
    if (r.withinTolerance) continue;
    const m = r.date.slice(0, 7);
    byMonth[m] = byMonth[m] || { count: 0, severe: false };
    byMonth[m].count += 1;
    if (r.minutesLate + r.graceMinutes > SEVERE_LATE_MINUTES) byMonth[m].severe = true;
  }
  return Object.values(byMonth).reduce((max, m) => Math.max(max, warningLevelOf(m.count, m.severe)), 0);
};

const dateKey = (value) => {
  if (!value) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
};

const nextDay = (key) => {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
};

const lastDayOfMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

/**
 * @param {Object} p
 * @param {Object} p.user         - monthlySalary, excessOffPenalty, contractStart, contractEnd
 * @param {Object} p.statusByDate - { "YYYY-MM-DD": status absensi } (tanggal WITA)
 * @param {String} p.start        - "YYYY-MM-DD"
 * @param {String} p.end          - "YYYY-MM-DD"
 * @param {String} p.today        - "YYYY-MM-DD" hari ini WITA
 */
const computePartTimePay = ({ user, statusByDate, start, end, today }) => {
  const monthlySalary = Number(user.monthlySalary) || 0;
  const dailyRate = dailyRateOf(monthlySalary);
  const contractStart = dateKey(user.contractStart);
  const contractEnd = dateKey(user.contractEnd);
  const from = contractStart && contractStart > start ? contractStart : start;
  const to = contractEnd && contractEnd < end ? contractEnd : end;

  const months = {};
  for (let day = from; day <= to && day <= today; day = nextDay(day)) {
    const month = day.slice(0, 7);
    months[month] = months[month] || { workedDays: 0, offDays: 0 };
    const status = statusByDate[day];
    const cameIn = status === 'PRESENT' || status === 'LATE' || status === 'HALF_DAY';
    if (cameIn) months[month].workedDays += 1;
    // Setengah hari memotong 1 jatah libur, sama dengan aturan umum sistem.
    // Hari ini yang belum ada absennya belum dianggap tidak masuk.
    const pendingToday = day === today && !status;
    if ((!cameIn || status === 'HALF_DAY') && !pendingToday) months[month].offDays += 1;
  }

  const total = { baseSalary: 0, workedDays: 0, offDays: 0, excessOffDays: 0, isProrated: false };
  for (const [month, m] of Object.entries(months)) {
    const lastDay = lastDayOfMonth(month);
    const isFullMonth = from <= `${month}-01` && to >= lastDay && today >= lastDay;
    if (!isFullMonth) total.isProrated = true;
    total.workedDays += m.workedDays;
    total.offDays += m.offDays;
    // Tidak pernah masuk sama sekali = tidak ada gaji.
    if (m.workedDays === 0) continue;
    total.baseSalary += isFullMonth ? monthlySalary : Math.min(monthlySalary, m.workedDays * dailyRate);
    total.excessOffDays += Math.max(0, m.offDays - OFF_QUOTA_PER_MONTH);
  }

  return {
    ...total,
    monthlySalary,
    dailyRate,
    excessOffDeduction: total.excessOffDays * (Number(user.excessOffPenalty) || 0),
  };
};

module.exports = {
  PART_TIME, OFF_QUOTA_PER_MONTH, isPartTime, dailyRateOf, warningLevelOf,
  warningFromRecords, computePartTimePay, dateKey, lastDayOfMonth,
};
