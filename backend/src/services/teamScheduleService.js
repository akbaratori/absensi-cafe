const { AppError } = require('../utils/AppError');
const prisma = require('../utils/database');
const { PART_TIME } = require('../utils/partTime');
const rotationService = require('./rotationService');

/**
 * Jadwal lengkap semua posisi untuk PEGAWAI (hanya baca).
 *
 * Bentuk `positions[].schedule` sengaja sama dengan /rotation/all-schedules
 * (khusus admin) supaya frontend memakai logika tampilan yang sama. Bedanya:
 * isinya disaring lewat daftar field eksplisit di bawah. Alasan libur
 * (cuti/sakit), catatan backup, username, dan roster TIDAK ikut dikirim.
 */

const DAY_MS = 86400000;
const toISO = (date) => new Date(date).toISOString().slice(0, 10);

/** Senin (UTC) dari minggu yang memuat `value`; 400 bila tanggalnya tidak valid. */
const parseMonday = (value) => {
  const raw = String(value || '');
  const date = new Date(`${raw}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(date.getTime()) || toISO(date) !== raw) {
    throw new AppError('Parameter weekStart wajib berformat YYYY-MM-DD', 400, 'VALIDATION_ERROR');
  }
  return new Date(date.getTime() - ((date.getUTCDay() + 6) % 7) * DAY_MS);
};

const pickDay = (day) => ({
  shiftId: day.shiftId,
  shiftNumber: day.shiftNumber,
  isOffDay: day.isOffDay,
  isManualOverride: day.isManualOverride,
  kitchenStation: day.kitchenStation,
});

const pickRow = (row) => ({
  userId: row.userId,
  shiftNumber: row.shiftNumber,
  isBackupOnly: Boolean(row.isBackupOnly),
  inactiveDates: row.inactiveDates,
  user: { fullName: row.user.fullName },
  jobdesksByDate: row.jobdesksByDate,
  userSchedulesByDate: Object.fromEntries(
    Object.entries(row.userSchedulesByDate).map(([date, day]) => [date, pickDay(day)]),
  ),
  swapsByDate: row.swapsByDate,
});

const loadBackups = async (monday, sunday, positions) => {
  const rows = await prisma.backupAssignment.findMany({
    where: { date: { gte: monday, lte: sunday } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, date: true, absentUserId: true, backupUserId: true, absentPositionId: true, shiftNumber: true },
  });
  if (rows.length === 0) return [];

  const users = await prisma.user.findMany({
    where: { id: { in: [...new Set(rows.flatMap((b) => [b.absentUserId, b.backupUserId]))] } },
    select: { id: true, fullName: true },
  });
  const userById = new Map(users.map((u) => [u.id, { fullName: u.fullName }]));
  const positionById = new Map(positions.map((p) => [p.id, { name: p.name }]));
  return rows.map((b) => ({
    ...b,
    date: toISO(b.date),
    absentUser: userById.get(b.absentUserId) || null,
    backupUser: userById.get(b.backupUserId) || null,
    absentPosition: positionById.get(b.absentPositionId) || null,
  }));
};

/** Pegawai part time tidak ikut rotasi posisi, jadi jadwalnya dikirim terpisah. */
const loadPartTime = async (monday, sunday) => {
  const users = await prisma.user.findMany({
    where: { isActive: true, role: 'EMPLOYEE', employmentType: PART_TIME },
    orderBy: { fullName: 'asc' },
    select: {
      id: true,
      fullName: true,
      schedules: {
        where: { date: { gte: monday, lte: sunday } },
        select: { date: true, isOffDay: true, shiftId: true },
      },
    },
  });
  return users.map((u) => ({
    userId: u.id,
    fullName: u.fullName,
    days: Object.fromEntries(
      u.schedules.map((s) => [toISO(s.date), { isOffDay: s.isOffDay, shiftId: s.shiftId }]),
    ),
  }));
};

const getTeamSchedule = async (weekStart) => {
  const monday = parseMonday(weekStart);
  const sunday = new Date(monday.getTime() + 7 * DAY_MS - 1);
  const mondayISO = toISO(monday);

  const positions = await rotationService.listPositions(false);
  const [schedules, offDays, backups, partTime, shifts] = await Promise.all([
    Promise.all(positions.map((p) => rotationService.getSchedule(p.id, mondayISO))),
    rotationService.getAllOffDayEntries(monday, sunday),
    loadBackups(monday, sunday, positions),
    loadPartTime(monday, sunday),
    prisma.shift.findMany({ select: { id: true, name: true, startTime: true, endTime: true } }),
  ]);

  return {
    weekStart: mondayISO,
    shifts,
    positions: positions.map((p, i) => ({
      position: { id: p.id, name: p.name },
      schedule: { schedules: schedules[i].schedules.map(pickRow) },
    })),
    offDays: offDays.map(({ userId, date }) => ({ userId, date })),
    backups,
    partTime,
  };
};

module.exports = { getTeamSchedule };
