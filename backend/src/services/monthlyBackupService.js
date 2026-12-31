const { AppError } = require('../utils/AppError');
const prisma = require('../utils/database');
const { loadReplacements, inactiveDatesInWeek } = require('../utils/employeeReplacement');
const rotationService = require('./rotationService');

/**
 * Backup satu bulan untuk satu posisi: cari semua hari anggota posisi itu libur,
 * lalu bagikan ke pegawai backup yang dipilih admin. Hanya membaca dan
 * menghitung; penulisannya lewat BackupController supaya efeknya sama persis
 * dengan backup harian.
 */

const DAY_MS = 86400000;
const MAX_BACKUP_USERS = 10;
// Satu hari butuh ± 10 query; batas ini menjaga request di bawah 60 detik (Vercel).
// Halaman admin mengirim per 5 hari.
const MAX_PER_REQUEST = 8;
const toISO = (d) => new Date(d).toISOString().slice(0, 10);
const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const mondayOf = (iso) => toISO(toDate(iso).getTime() - ((toDate(iso).getUTCDay() + 6) % 7) * DAY_MS);
const todayWita = () => toISO(Date.now() + 8 * 3600000);
const invalid = (message) => new AppError(message, 400, 'VALIDATION_ERROR');

/**
 * Bagikan slot kosong ke pegawai backup (fungsi murni).
 * Yang boleh: tidak libur dan belum bertugas backup di hari itu. Yang paling
 * sedikit kebagian didahulukan, seri mengikuti urutan pilihan admin.
 *
 * @param {Array<{date, absentUserId, existing}>} slots urut tanggal
 * @param {Number[]} userIds
 * @param {(userId, date) => boolean} isBusy
 */
function assignBackups(slots, userIds, isBusy) {
  const counts = new Map(userIds.map((id) => [id, 0]));
  const taken = new Set();
  return slots.map((slot) => {
    if (slot.existing) return { ...slot, available: [], backupUserId: null };
    const available = userIds.filter((id) => !isBusy(id, slot.date));
    const [pick = null] = available
      .filter((id) => !taken.has(`${id}|${slot.date}`))
      .sort((a, b) => counts.get(a) - counts.get(b));
    if (pick !== null) {
      counts.set(pick, counts.get(pick) + 1);
      taken.add(`${pick}|${slot.date}`);
    }
    return { ...slot, available, backupUserId: pick };
  });
}

async function planMonth(positionId, month, rawUserIds, today = todayWita()) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) throw invalid('Format bulan harus YYYY-MM');
  const userIds = [...new Set((rawUserIds || []).map(Number))];
  if (userIds.some((id) => !Number.isInteger(id) || id <= 0)) throw invalid('Pegawai backup tidak valid');
  if (userIds.length > MAX_BACKUP_USERS) throw invalid(`Maksimal ${MAX_BACKUP_USERS} pegawai backup`);

  const position = await prisma.position.findUnique({ where: { id: positionId }, select: { id: true, name: true } });
  if (!position) throw new AppError('Posisi tidak ditemukan', 404, 'NOT_FOUND');

  const [year, mon] = month.split('-').map(Number);
  const lastDay = toISO(Date.UTC(year, mon, 0));
  // Hari yang sudah lewat tidak disentuh supaya riwayat jadwal tidak berubah.
  const firstDay = today > `${month}-01` ? today : `${month}-01`;
  if (firstDay > lastDay) throw invalid('Bulan ini sudah lewat. Pilih bulan berjalan atau bulan depan');
  const dates = [];
  for (let t = toDate(firstDay).getTime(); t <= toDate(lastDay).getTime(); t += DAY_MS) dates.push(toISO(t));
  const mondays = [...new Set(dates.map(mondayOf))];
  const dateRange = { gte: toDate(firstDay), lte: toDate(lastDay) };

  const [weekly, replacements, holidays, backups] = await Promise.all([
    prisma.weeklySchedule.findMany({
      where: { positionId, weekStart: { in: mondays.map(toDate) } },
      select: { userId: true, weekStart: true, shiftNumber: true },
      orderBy: [{ shiftNumber: 'asc' }, { userId: 'asc' }],
    }),
    loadReplacements(prisma, [positionId]),
    prisma.publicHoliday.findMany({ where: { date: dateRange }, select: { date: true } }),
    prisma.backupAssignment.findMany({
      where: { date: dateRange },
      select: { id: true, date: true, absentUserId: true, backupUserId: true },
    }),
  ]);
  if (weekly.length === 0) throw invalid(`Jadwal ${position.name} bulan ini belum dibuat. Tutup jendela ini dan klik Generate Jadwal dulu`);

  const memberIds = [...new Set(weekly.map((w) => w.userId))];
  if (userIds.some((id) => memberIds.includes(id))) {
    throw invalid(`Pegawai backup harus dari luar jadwal ${position.name}`);
  }
  const people = await prisma.user.findMany({
    where: { id: { in: [...new Set([...memberIds, ...userIds, ...backups.map((b) => b.backupUserId)])] } },
    select: { id: true, fullName: true, isActive: true, role: true },
  });
  const personById = new Map(people.map((p) => [p.id, p]));
  if (userIds.some((id) => !personById.get(id)?.isActive || personById.get(id).role === 'ADMIN')) {
    throw invalid('Pegawai backup tidak ditemukan atau nonaktif');
  }
  const nameOf = (id) => personById.get(id)?.fullName || `#${id}`;

  const offMap = await rotationService.getOffDayUserIds(positionId, dates.map(toDate), [...memberIds, ...userIds]);
  const isOff = (id, date) => offMap.get(id)?.has(date) === true;
  const existingBySlot = new Map(backups.map((b) => [`${b.absentUserId}|${toISO(b.date)}`, b]));
  // Sudah bertugas backup, atau dirinya sendiri sedang digantikan, di hari itu.
  const committed = new Set(backups.flatMap((b) => [`${b.backupUserId}|${toISO(b.date)}`, `${b.absentUserId}|${toISO(b.date)}`]));
  const holidaySet = new Set(holidays.map((h) => toISO(h.date)));

  const slots = [];
  for (const date of dates) {
    if (holidaySet.has(date)) continue; // libur nasional: semua libur
    const monday = mondayOf(date);
    const week = Array.from({ length: 7 }, (_, i) => toISO(toDate(monday).getTime() + i * DAY_MS));
    for (const w of weekly) {
      // Libur part time (Shift 3) tidak dihitung kekurangan, sama seperti laporan generate.
      if (w.shiftNumber === 3 || toISO(w.weekStart) !== monday || !isOff(w.userId, date)) continue;
      if (inactiveDatesInWeek(w.userId, week, replacements).includes(date)) continue;
      const existing = existingBySlot.get(`${w.userId}|${date}`);
      slots.push({
        date,
        shiftNumber: w.shiftNumber,
        absentUserId: w.userId,
        absentName: nameOf(w.userId),
        existing: existing ? { id: existing.id, backupUserId: existing.backupUserId, backupName: nameOf(existing.backupUserId) } : null,
      });
    }
  }

  const generated = new Set(weekly.map((w) => toISO(w.weekStart)));
  return {
    position,
    month,
    slots: assignBackups(slots, userIds, (id, date) => isOff(id, date) || committed.has(`${id}|${date}`)),
    missingWeeks: mondays.filter((m) => !generated.has(m)),
  };
}

/**
 * Cocokkan pilihan admin dengan rencana TERBARU di server: jadwal bisa berubah
 * sejak pratinjau dibuka, dan isi kiriman browser tidak dipercaya begitu saja.
 */
async function validateAssignments(positionId, month, assignments, today) {
  if (!Array.isArray(assignments) || assignments.length === 0) throw invalid('Belum ada hari yang dipilih');
  if (assignments.length > MAX_PER_REQUEST) throw invalid(`Maksimal ${MAX_PER_REQUEST} hari sekali simpan`);
  const plan = await planMonth(positionId, month, assignments.map((a) => a?.backupUserId), today);
  const slotByKey = new Map(plan.slots.map((s) => [`${s.absentUserId}|${s.date}`, s]));
  const used = new Set();
  return assignments.map((a) => {
    const backupUserId = Number(a.backupUserId);
    const slotKey = `${Number(a.absentUserId)}|${a.date}`;
    const slot = slotByKey.get(slotKey);
    const personKey = `backup:${backupUserId}|${a.date}`;
    if (!slot || !slot.available.includes(backupUserId) || used.has(slotKey) || used.has(personKey)) {
      throw new AppError(`Jadwal ${a.date} sudah berubah atau pegawainya tidak bisa. Muat ulang lalu coba lagi`, 409, 'CONFLICT');
    }
    used.add(slotKey).add(personKey);
    return { date: slot.date, absentUserId: slot.absentUserId, shiftNumber: slot.shiftNumber, backupUserId };
  });
}

module.exports = { planMonth, validateAssignments, assignBackups };
