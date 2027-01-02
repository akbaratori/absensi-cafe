const { AppError } = require('../utils/AppError');
const prisma = require('../utils/database');
const { loadShiftMapByNumber } = require('../utils/shiftResolver');
const rotationService = require('./rotationService');

/**
 * Tukar Shift 1 <-> Shift 2 untuk satu posisi mulai satu bulan, tanpa merusak
 * rolling: yang dibalik adalah shift AWAL di roster, lalu jadwal digenerate
 * ulang per minggu. Aturan "bertukar tiap Senin" tetap dihitung _planShifts.
 *
 * Minggu yang sudah mulai tidak pernah digenerate ulang supaya riwayat absensi
 * tetap cocok dengan jadwalnya.
 */

const DAY_MS = 86400000;
const PART_TIME = 3;
const toISO = (d) => new Date(d).toISOString().slice(0, 10);
const toDate = (iso) => new Date(`${iso}T00:00:00Z`);
const addDays = (iso, n) => toISO(toDate(iso).getTime() + n * DAY_MS);
const mondayOf = (iso) => addDays(iso, -((toDate(iso).getUTCDay() + 6) % 7));
const todayWita = () => toISO(Date.now() + 8 * 3600000);
const invalid = (message) => new AppError(message, 400, 'VALIDATION_ERROR');
const opposite = (shift) => (shift === PART_TIME ? PART_TIME : 3 - shift);

/** Shift tiap pegawai pada satu pratinjau minggu: Map userId -> 1 | 2 | 3. */
const shiftsOf = (preview) => new Map([
  ...preview.shift1UserIds.map((id) => [id, 1]),
  ...preview.shift2UserIds.map((id) => [id, 2]),
  ...preview.shift3UserIds.map((id) => [id, PART_TIME]),
]);

const sameIds = (a, b) => a.length === b.length && a.every((id) => b.includes(id));

async function buildPlan(positionId, month, today) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month || '')) throw invalid('Format bulan harus YYYY-MM');
  const [year, mon] = month.split('-').map(Number);
  const mondays = rotationService._mondaysOverlappingMonth(year, mon - 1)
    .map(toISO)
    .filter((m) => m.startsWith(month));
  const upcoming = mondays.filter((m) => m >= today);
  if (!upcoming.length) throw invalid('Semua minggu di bulan ini sudah berjalan. Pilih bulan berikutnya');

  // Roster efektif bulan itu + pembagian di Senin pertamanya (= shift awal).
  const position = await rotationService.getPosition(positionId, undefined, month);
  const current = shiftsOf(position.rotationPreview);
  const roster = position.rosters.map((r) => ({ ...r, rosterShift: opposite(current.get(r.userId)) }));
  if (!roster.some((r) => r.rosterShift !== PART_TIME)) throw invalid('Belum ada pegawai rolling di roster posisi ini');

  // Sama dengan "Atur Roster": bulan berjalan tanpa roster kustom mengubah roster
  // berjalan, selain itu hanya roster bulan tersebut.
  const scope = !position.rosterIsSnapshot && month === today.slice(0, 7) ? 'LIVE' : 'MONTH';
  const weeks = mondays.map((weekStart) => {
    const p = rotationService.buildRotationPreview(position, roster, weekStart);
    return {
      weekStart,
      willChange: weekStart >= today,
      shift1UserIds: p.shift1UserIds,
      shift2UserIds: p.shift2UserIds,
      shift3UserIds: p.shift3UserIds,
    };
  });
  return { position, roster, scope, weeks, upcoming };
}

/** Edit manual dan backup yang shift-nya tidak lagi cocok setelah ditukar. */
async function findLeftovers(positionId, roster, weeks, upcoming) {
  const range = { gte: toDate(upcoming[0]), lte: toDate(addDays(upcoming[upcoming.length - 1], 6)) };
  const [overrides, backups, shiftMap] = await Promise.all([
    prisma.userSchedule.findMany({
      where: {
        userId: { in: roster.map((r) => r.userId) },
        date: range,
        isManualOverride: true,
        isOffDay: false,
        shiftId: { not: null },
      },
      select: { userId: true, date: true, shiftId: true },
      orderBy: { date: 'asc' },
    }),
    prisma.backupAssignment.findMany({
      where: { date: range },
      select: { date: true, absentUserId: true, backupUserId: true, absentPositionId: true, shiftNumber: true },
      orderBy: { date: 'asc' },
    }),
    loadShiftMapByNumber(),
  ]);

  const shiftByWeek = new Map(weeks.map((w) => [w.weekStart, shiftsOf(w)]));
  const newShift = (userId, date) => shiftByWeek.get(mondayOf(date))?.get(userId);
  const numberById = new Map([...shiftMap].map(([num, s]) => [s.id, num]));
  // Hari saat pegawai ini sendiri menjadi backup posisi lain memang punya shift sendiri.
  const onBackupDuty = new Set(backups.map((b) => `${b.backupUserId}|${toISO(b.date)}`));

  return {
    manualDays: overrides
      .map((o) => ({ date: toISO(o.date), userId: o.userId, shiftNumber: numberById.get(o.shiftId) ?? null }))
      .filter((o) => !onBackupDuty.has(`${o.userId}|${o.date}`) && o.shiftNumber !== newShift(o.userId, o.date)),
    backups: backups
      .map((b) => ({ ...b, date: toISO(b.date) }))
      .filter((b) => b.absentPositionId === positionId
        && newShift(b.absentUserId, b.date) !== undefined
        && b.shiftNumber !== newShift(b.absentUserId, b.date))
      .map(({ date, absentUserId, backupUserId, shiftNumber }) => ({ date, absentUserId, backupUserId, shiftNumber })),
  };
}

/** Pratinjau hasil tukar. Tidak menulis apa pun. */
async function planSwap(positionId, month, today = todayWita()) {
  const { position, roster, scope, weeks, upcoming } = await buildPlan(positionId, month, today);
  const leftovers = await findLeftovers(positionId, roster, weeks, upcoming);
  const ids = [...new Set([
    ...roster.map((r) => r.userId),
    ...leftovers.backups.flatMap((b) => [b.absentUserId, b.backupUserId]),
  ])];
  const people = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, fullName: true } });
  return {
    positionId,
    positionName: position.name,
    month,
    scope,
    weeks,
    names: Object.fromEntries(people.map((p) => [p.id, p.fullName])),
    ...leftovers,
  };
}

/**
 * Bila minggu yang sedang berjalan milik bulan SEBELUMNYA, simpan roster lamanya
 * sebagai roster bulan itu. Tanpa ini, "Generate Jadwal" bulan berjalan (yang
 * ikut menulis minggu tanggal 1) akan membalik shift minggu yang sedang berjalan.
 */
async function freezeRunningWeek(positionId, month, today) {
  const monday = mondayOf(today);
  const previousMonth = monday.slice(0, 7);
  if (previousMonth === month) return [];
  const before = await rotationService.getPosition(positionId, monday);
  if (before.rosterIsSnapshot) return [];
  const shifts = shiftsOf(before.rotationPreview);
  const isSwappedWeek = Math.floor((toDate(monday).getUTCDate() - 1) / 7) % 2 === 1;
  return before.rosters.map((r, orderIndex) => {
    const shift = shifts.get(r.userId);
    const rosterShift = isSwappedWeek ? opposite(shift) : shift;
    return prisma.positionRosterMonth.create({
      data: { positionId, month: previousMonth, userId: r.userId, orderIndex, shiftNumber: rosterShift, rosterShift },
    });
  });
}

/**
 * Balik shift awal di roster. `expectedShift1UserIds` = isi Shift 1 minggu
 * pertama pada pratinjau yang disetujui admin; bila tidak cocok lagi (roster
 * berubah, atau permintaan terkirim dua kali) ditolak supaya tidak terbalik lagi.
 *
 * @returns {{ scope: string, weeks: string[] }} weeks = Senin yang harus digenerate ulang
 */
async function applySwap(positionId, month, expectedShift1UserIds, today = todayWita()) {
  const { position, roster, scope, weeks, upcoming } = await buildPlan(positionId, month, today);
  if (!Array.isArray(expectedShift1UserIds)
    || !sameIds(weeks[0].shift1UserIds, expectedShift1UserIds.map(Number))) {
    throw new AppError('Roster sudah berubah sejak pratinjau dibuka. Tutup jendela ini lalu buka lagi', 409, 'CONFLICT');
  }

  const shiftData = (r) => ({ shiftNumber: r.rosterShift, rosterShift: r.rosterShift });
  let writes;
  if (scope === 'LIVE') {
    writes = [
      ...(await freezeRunningWeek(positionId, month, today)),
      ...roster.map((r) => prisma.positionRoster.update({ where: { id: r.id }, data: shiftData(r) })),
    ];
  } else if (position.rosterIsSnapshot) {
    writes = roster.map((r) => prisma.positionRosterMonth.update({ where: { id: r.id }, data: shiftData(r) }));
  } else {
    writes = roster.map((r, orderIndex) => prisma.positionRosterMonth.create({
      data: { positionId, month, userId: r.userId, orderIndex, ...shiftData(r) },
    }));
  }
  await prisma.$transaction(writes);
  return { scope, weeks: upcoming };
}

module.exports = { planSwap, applySwap };
