/**
 * Aturan "siapa mengerjakan slot rotasi ini pada tanggal X" setelah ada
 * penggantian pegawai (tabel employee_replacements). Fungsi murni kecuali
 * `loadReplacements`.
 *
 * - PERMANEN (endDate null): roster sudah berisi pegawai BARU, jadi yang perlu
 *   dipetakan adalah tanggal SEBELUM startDate → kembali ke pegawai lama. Tanpa
 *   ini, generate ulang bulan berjalan menimpa riwayat pegawai lama.
 * - SEMENTARA (endDate terisi): roster tetap berisi pegawai LAMA, tanggal di
 *   dalam rentang dipetakan ke pegawai pengganti.
 */
const iso = (d) => (typeof d === 'string' ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10));

const covers = (r, date) => date >= r.startDate && (!r.endDate || date <= r.endDate);

const normalize = (rows) => (rows || []).map((r) => ({
  ...r,
  startDate: iso(r.startDate),
  endDate: r.endDate ? iso(r.endDate) : null,
}));

/** Semua penggantian untuk satu/lebih posisi (null = semua posisi). */
async function loadReplacements(prisma, positionIds = null) {
  const rows = await prisma.employeeReplacement.findMany({
    where: positionIds ? { positionId: { in: positionIds } } : {},
    orderBy: { id: 'asc' },
  });
  return normalize(rows);
}

/** Pegawai yang mengerjakan slot milik `slotUserId` pada `date` (YYYY-MM-DD). */
function ownerOnDate(slotUserId, date, replacements) {
  if (!replacements.length) return slotUserId;
  let owner = slotUserId;
  // Dari penggantian terbaru ke terlama, sekali jalan: A→B lalu B→C ditelusuri
  // mundur C→B→A.
  const permanent = replacements
    .filter((r) => !r.endDate)
    .sort((a, b) => b.startDate.localeCompare(a.startDate) || b.id - a.id);
  for (const r of permanent) {
    if (r.newUserId === owner && date < r.startDate) owner = r.oldUserId;
  }
  const temporary = replacements.find((r) => r.endDate && r.oldUserId === owner && covers(r, date));
  return temporary ? temporary.newUserId : owner;
}

/**
 * Tanggal dalam satu minggu di mana baris WeeklySchedule `userId` TIDAK berlaku.
 *
 * WeeklySchedule disimpan per minggu, jadi pada minggu pergantian pegawai lama
 * dan baru sama-sama punya baris; daftar ini memotong masing-masing ke harinya.
 * Hanya melihat penggantian yang beririsan dengan minggu itu, supaya pegawai
 * lama yang kelak bekerja lagi tidak ikut tersembunyi.
 */
function inactiveDatesInWeek(userId, weekDates, replacements) {
  const first = weekDates[0];
  const last = weekDates[weekDates.length - 1];
  const inWeek = replacements.filter((r) => r.startDate <= last && (!r.endDate || r.endDate >= first));
  const asNew = inWeek.filter((r) => r.newUserId === userId);
  const asOld = inWeek.filter((r) =>
    r.oldUserId === userId && !(covers(r, first) && covers(r, last)));
  if (!asNew.length && !asOld.length) return [];
  return weekDates.filter((d) =>
    (asNew.length > 0 && !asNew.some((r) => covers(r, d))) || asOld.some((r) => covers(r, d)));
}

module.exports = { loadReplacements, normalize, ownerOnDate, inactiveDatesInWeek, covers };
