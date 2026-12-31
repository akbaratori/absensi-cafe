/**
 * Hari libur mingguan tetap (`User.offDay`): 1 = Senin … 6 = Sabtu.
 *
 * 0 dan null berarti "belum diatur", BUKAN libur hari Minggu: form pegawai lama
 * mengirim 0 sebagai nilai bawaan. Libur hari Minggu untuk orang tertentu diatur
 * lewat libur manual. Semua pembaca offDay wajib memakai fungsi ini supaya hasil
 * generate dan tampilan jadwal tidak berbeda.
 */
const hasWeeklyOffDay = (offDay) => Number.isInteger(offDay) && offDay >= 1 && offDay <= 6;

/** @param {Number} dayOfWeek hasil getUTCDay() */
const isWeeklyOffDay = (offDay, dayOfWeek) => hasWeeklyOffDay(offDay) && offDay === dayOfWeek;

module.exports = { hasWeeklyOffDay, isWeeklyOffDay };
