const prisma = require('../utils/database');
const { AppError } = require('../utils/AppError');
const { joinJobdesks } = require('../utils/jobdesk');
const { loadShiftMapByNumber } = require('../utils/shiftResolver');
const rotationService = require('./rotationService');

/**
 * Tukar libur langsung oleh admin dari halaman Jadwal Lengkap.
 *
 * A libur di dateA, B libur di dateB. Setelah ditukar:
 *   dateA: B libur, A masuk memakai shift + jobdesk B
 *   dateB: A libur, B masuk memakai shift + jobdesk A
 *
 * Keempat baris dikunci (isManualOverride) supaya generate ulang tidak
 * mengembalikan jadwal lama.
 */

const DAY_MS = 86400000;
const WITA_MS = 8 * 3600000;
const PENDING = ['PENDING_VALIDATION', 'PENDING_TARGET_RESPONSE', 'PENDING_APPROVAL'];
const toDate = (iso) => new Date(`${iso}T00:00:00.000Z`);
const toISO = (d) => new Date(d).toISOString().slice(0, 10);
const mondayOf = (iso) => toISO(toDate(iso).getTime() - ((toDate(iso).getUTCDay() + 6) % 7) * DAY_MS);
const todayWita = () => toISO(Date.now() + WITA_MS);
const invalid = (message, status = 400) => new AppError(message, status, status === 409 ? 'CONFLICT' : 'VALIDATION_ERROR');
const dayLabel = (iso) => toDate(iso).toLocaleDateString('id-ID', {
  weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
});

const parseISO = (value, label) => {
  const s = String(value || '');
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? toDate(s) : null;
  if (!d || Number.isNaN(d.getTime()) || toISO(d) !== s) throw invalid(`${label} tidak valid`);
  return s;
};

class DayOffSwapService {
  /** Validasi + hitung hasil tukarnya. READ-ONLY. */
  async _plan(input, today = todayWita()) {
    const userAId = Number(input.userAId);
    const userBId = Number(input.userBId);
    if (![userAId, userBId].every((id) => Number.isInteger(id) && id > 0)) {
      throw invalid('Kedua pegawai wajib dipilih');
    }
    if (userAId === userBId) throw invalid('Pilih dua pegawai yang berbeda');
    const dateA = parseISO(input.dateA, 'Tanggal libur pertama');
    const dateB = parseISO(input.dateB, 'Tanggal libur kedua');
    if (dateA === dateB) throw invalid('Tanggal liburnya sama, tidak ada yang perlu ditukar');
    if (dateA < today || dateB < today) throw invalid('Tanggal yang sudah lewat tidak bisa ditukar');

    const userIds = [userAId, userBId];
    const isos = [dateA, dateB].sort();
    const dates = isos.map(toDate);
    const inDates = { in: dates };
    const mondays = [...new Set(isos.map(mondayOf))];

    const [users, weekly, rows, leaves, holidays, backups, offRequests, shiftSwaps, attendance, shiftByNumber] = await Promise.all([
      prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true, isActive: true } }),
      prisma.weeklySchedule.findMany({
        where: { userId: { in: userIds }, weekStart: { in: mondays.map(toDate) } },
        select: { userId: true, positionId: true, weekStart: true, shiftNumber: true },
      }),
      prisma.userSchedule.findMany({
        where: { userId: { in: userIds }, date: inDates },
        include: { shift: { select: { name: true } } },
      }),
      prisma.leave.findMany({
        where: { userId: { in: userIds }, status: 'APPROVED', startDate: { lte: dates[1] }, endDate: { gte: dates[0] } },
        select: { userId: true, startDate: true, endDate: true },
      }),
      prisma.publicHoliday.findMany({ where: { date: inDates }, select: { date: true } }),
      prisma.backupAssignment.findMany({
        where: { date: inDates, OR: [{ absentUserId: { in: userIds } }, { backupUserId: { in: userIds } }] },
        select: { date: true },
      }),
      prisma.offDayRequest.findMany({
        where: {
          status: { in: PENDING },
          AND: [
            { OR: [{ userId: { in: userIds } }, { targetUserId: { in: userIds } }] },
            { OR: [{ offDate: inDates }, { workDate: inDates }] },
          ],
        },
        select: { id: true },
      }),
      prisma.shiftSwap.findMany({
        where: {
          date: inDates,
          status: { in: [...PENDING, 'APPROVED'] },
          OR: [{ requesterId: { in: userIds } }, { targetUserId: { in: userIds } }],
        },
        select: { date: true },
      }),
      prisma.attendance.findMany({
        where: {
          userId: { in: userIds },
          // Tanggal absensi disimpan sebagai tengah malam WITA.
          OR: isos.map((d) => ({ date: { gte: new Date(toDate(d) - WITA_MS), lt: new Date(toDate(d) - WITA_MS + DAY_MS) } })),
        },
        select: { userId: true },
      }),
      loadShiftMapByNumber(),
    ]);

    const userById = new Map(users.map((u) => [u.id, u]));
    for (const id of userIds) {
      if (!userById.get(id)?.isActive) throw invalid('Pegawai tidak ditemukan atau nonaktif', 404);
    }
    const nameOf = (id) => userById.get(id).fullName;

    // Posisi yang memuat KEDUA pegawai pada semua minggu yang tersentuh.
    const positionIds = [...new Set(weekly.map((w) => w.positionId))].filter((positionId) =>
      userIds.every((userId) => mondays.every((monday) =>
        weekly.some((w) => w.positionId === positionId && w.userId === userId && toISO(w.weekStart) === monday))));
    if (positionIds.length === 0) {
      throw invalid('Tukar libur hanya untuk dua pegawai di posisi yang sama dan jadwalnya sudah dibuat. Untuk beda posisi, pakai Backup');
    }
    const positionId = positionIds[0];

    const holiday = holidays[0];
    if (holiday) throw invalid(`${dayLabel(toISO(holiday.date))} adalah libur nasional, tidak bisa ditukar`);
    const leave = leaves.find((l) => isos.some((d) => d >= toISO(l.startDate) && d <= toISO(l.endDate)));
    if (leave) throw invalid(`${nameOf(leave.userId)} sedang cuti pada tanggal itu, liburnya tidak bisa ditukar`, 409);
    if (backups.length) {
      throw invalid(`Sudah ada backup pada ${dayLabel(toISO(backups[0].date))}. Hapus backup itu dulu, lalu tukar liburnya`, 409);
    }
    if (offRequests.length) {
      throw invalid('Masih ada pengajuan tukar libur yang menunggu untuk pegawai ini. Selesaikan dulu di menu Tukar Libur', 409);
    }
    if (shiftSwaps.length) {
      throw invalid(`Ada tukar shift pada ${dayLabel(toISO(shiftSwaps[0].date))} untuk pegawai ini. Batalkan dulu tukar shiftnya`, 409);
    }
    if (attendance.length) throw invalid(`${nameOf(attendance[0].userId)} sudah absen pada tanggal itu`, 409);

    const offMap = await rotationService.getOffDayUserIds(positionId, dates, userIds);
    const isOff = (userId, date) => offMap.get(userId)?.has(date) === true;

    // `taker` semula libur lalu masuk; `giver` semula masuk lalu libur.
    const days = [
      { date: dateA, takerId: userAId, giverId: userBId },
      { date: dateB, takerId: userBId, giverId: userAId },
    ].map(({ date, takerId, giverId }) => {
      if (!isOff(takerId, date)) throw invalid(`${nameOf(takerId)} tidak libur pada ${dayLabel(date)}`, 409);
      if (isOff(giverId, date)) throw invalid(`${nameOf(giverId)} juga libur pada ${dayLabel(date)}`, 409);
      const row = rows.find((r) => r.userId === giverId && toISO(r.date) === date);
      const week = weekly.find((w) => w.userId === giverId && w.positionId === positionId && toISO(w.weekStart) === mondayOf(date));
      const fallback = row?.shift ? null : shiftByNumber.get(week.shiftNumber);
      const shiftId = row?.shift ? row.shiftId : fallback?.id;
      if (!shiftId) throw invalid(`Shift ${nameOf(giverId)} pada ${dayLabel(date)} belum diatur`, 409);
      return {
        date,
        offUserId: giverId,
        offUserName: nameOf(giverId),
        workUserId: takerId,
        workUserName: nameOf(takerId),
        shiftId,
        shiftName: row?.shift?.name || fallback.name,
        jobdesk: joinJobdesks(row?.kitchenStation) || null,
        temporaryDepartment: row?.temporaryDepartment || null,
      };
    });

    return { days: days.sort((x, y) => x.date.localeCompare(y.date)) };
  }

  async preview(input, today) {
    return this._plan(input, today);
  }

  async apply(input, today) {
    const plan = await this._plan(input, today);

    await prisma.$transaction(async (tx) => {
      for (const day of plan.days) {
        const date = toDate(day.date);
        const save = (userId, data) => tx.userSchedule.upsert({
          where: { userId_date: { userId, date } },
          update: { ...data, isManualOverride: true },
          create: { userId, date, ...data, isManualOverride: true },
        });
        await save(day.workUserId, {
          isOffDay: false, shiftId: day.shiftId, kitchenStation: day.jobdesk, temporaryDepartment: day.temporaryDepartment,
        });
        await save(day.offUserId, {
          isOffDay: true, shiftId: null, kitchenStation: null, temporaryDepartment: null,
        });
        // Libur manual ikut pindah supaya panel Libur Manual tetap cocok.
        const moved = await tx.manualOffDay.deleteMany({ where: { userId: day.workUserId, date } });
        if (moved.count) {
          await tx.manualOffDay.createMany({
            data: [{ userId: day.offUserId, date, weekStart: toDate(mondayOf(day.date)) }],
            skipDuplicates: true,
          });
        }
      }
    }, { maxWait: 10000, timeout: 30000 });

    await rotationService.syncKitchenJobdeskLogs(plan.days.flatMap((d) => [
      { userId: d.workUserId, date: d.date, isOffDay: false, kitchenStation: d.jobdesk },
      { userId: d.offUserId, date: d.date, isOffDay: true, kitchenStation: null },
    ]));

    // Pemberitahuan tidak boleh menggagalkan tukar yang sudah tersimpan.
    const [d1, d2] = plan.days;
    const messageFor = (userId) => [d1, d2].map((d) => (d.offUserId === userId
      ? `${dayLabel(d.date)}: libur`
      : `${dayLabel(d.date)}: masuk ${d.shiftName}${d.jobdesk ? `, ${d.jobdesk}` : ''}`)).join('. ');
    await prisma.notification.createMany({
      data: [d1.offUserId, d1.workUserId].map((userId) => ({
        userId, title: 'Jadwal Libur Ditukar', message: `Admin menukar libur Anda. ${messageFor(userId)}.`, type: 'OFFDAY_APPROVED',
      })),
    }).catch((err) => console.warn('[tukar-libur] Gagal mengirim pemberitahuan:', err?.message));

    return plan;
  }
}

module.exports = new DayOffSwapService();
