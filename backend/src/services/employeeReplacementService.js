const { Prisma } = require('@prisma/client');
const prisma = require('../utils/database');
const { AppError } = require('../utils/AppError');
const { loadShiftMapByNumber } = require('../utils/shiftResolver');
const { covers, normalize } = require('../utils/employeeReplacement');

const DAY_MS = 86400000;
const MAX_TEMPORARY_DAYS = 92;
// Pengajuan yang sudah ditutup: REJECTED, REJECTED_BY_*, CANCELLED.
const OPEN_OR_APPROVED = { NOT: [{ status: { startsWith: 'REJECTED' } }, { status: { startsWith: 'CANCEL' } }] };

const toDate = (iso) => new Date(`${iso}T00:00:00.000Z`);
const toISO = (d) => new Date(d).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * DAY_MS);
const mondayOf = (d) => addDays(d, -((d.getUTCDay() + 6) % 7));
const todayWita = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
const invalid = (message, status = 400) => new AppError(message, status, 'VALIDATION_ERROR');

const parseISO = (value, label) => {
  const s = String(value || '');
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? toDate(s) : null;
  if (!d || Number.isNaN(d.getTime()) || toISO(d) !== s) throw invalid(`${label} tidak valid`);
  return s;
};

/**
 * Ganti pegawai lama dengan pegawai baru mulai tanggal tertentu.
 *
 * Baris jadwal dipindahkan APA ADANYA (shift, jobdesk, libur, kunci manual),
 * tidak dihitung ulang, sehingga jadwal rekan lain tidak bergeser.
 */
class EmployeeReplacementService {
  /** Validasi + kumpulkan semua yang akan berubah. READ-ONLY. */
  async _plan(input) {
    const oldUserId = Number(input.oldUserId);
    const newUserId = Number(input.newUserId);
    const permanent = input.permanent === true;
    const deactivateOld = input.deactivateOld === true;
    if (!Number.isInteger(oldUserId) || !Number.isInteger(newUserId) || oldUserId <= 0 || newUserId <= 0) {
      throw invalid('Pegawai lama dan pegawai baru wajib dipilih');
    }
    if (oldUserId === newUserId) throw invalid('Pegawai lama dan pegawai baru tidak boleh sama');

    const startDate = parseISO(input.startDate, 'Tanggal mulai');
    const endDate = permanent ? null : parseISO(input.endDate, 'Tanggal selesai');
    if (endDate && endDate < startDate) throw invalid('Tanggal selesai tidak boleh sebelum tanggal mulai');
    if (endDate && (toDate(endDate) - toDate(startDate)) / DAY_MS >= MAX_TEMPORARY_DAYS) {
      throw invalid(`Penggantian sementara maksimal ${MAX_TEMPORARY_DAYS} hari`);
    }
    if (deactivateOld && !permanent) throw invalid('Akun hanya bisa dinonaktifkan pada penggantian permanen');
    if (deactivateOld && startDate > todayWita()) {
      throw invalid('Akun pegawai lama belum bisa dinonaktifkan karena masih bekerja sampai tanggal mulai');
    }

    const start = toDate(startDate);
    const end = endDate ? toDate(endDate) : null;
    const range = end ? { gte: start, lte: end } : { gte: start };
    const firstMonday = mondayOf(start);

    const users = await prisma.user.findMany({
      where: { id: { in: [oldUserId, newUserId] } },
      select: {
        id: true, fullName: true, role: true, isActive: true, department: true, offDay: true, shiftId: true,
      },
    });
    const oldUser = users.find((u) => u.id === oldUserId);
    const newUser = users.find((u) => u.id === newUserId);
    if (!oldUser || !newUser) throw invalid('Pegawai tidak ditemukan', 404);
    if (oldUser.role === 'ADMIN' || newUser.role === 'ADMIN') throw invalid('Akun admin tidak bisa dipakai untuk penggantian');
    if (!newUser.isActive) throw invalid(`Akun ${newUser.fullName} nonaktif. Aktifkan dulu akunnya`);

    const [rosters, snapshots, replacementRows] = await Promise.all([
      prisma.positionRoster.findMany({
        where: { userId: { in: [oldUserId, newUserId] }, position: { isActive: true } },
        include: { position: { select: { id: true, name: true } } },
      }),
      prisma.positionRosterMonth.findMany({
        where: {
          userId: { in: [oldUserId, newUserId] },
          month: { gte: toISO(firstMonday).slice(0, 7), ...(endDate ? { lte: endDate.slice(0, 7) } : {}) },
          position: { isActive: true },
        },
        include: { position: { select: { id: true, name: true } } },
      }),
      prisma.employeeReplacement.findMany({
        where: {
          OR: [
            { oldUserId: { in: [oldUserId, newUserId] } },
            { newUserId: { in: [oldUserId, newUserId] } },
          ],
        },
        include: { position: { select: { id: true, name: true } } },
      }),
    ]);
    const existing = normalize(replacementRows);

    // Kebalikan persis dari penggantian yang sudah ada = PEMBATALAN.
    const inverse = existing.filter((r) =>
      r.oldUserId === newUserId && r.newUserId === oldUserId && r.startDate === startDate && r.endDate === endDate);

    const positions = new Map();
    if (inverse.length) {
      inverse.forEach((r) => positions.set(r.positionId, r.position));
    } else {
      const overlapping = existing.find((r) => r.endDate
        && (r.oldUserId === oldUserId || r.newUserId === newUserId)
        && (!endDate || r.startDate <= endDate) && r.endDate >= startDate);
      if (overlapping) {
        throw invalid(
          `Sudah ada penggantian sementara ${overlapping.startDate} s/d ${overlapping.endDate} yang bertabrakan`, 409);
      }
      [...rosters, ...snapshots].filter((r) => r.userId === oldUserId)
        .forEach((r) => positions.set(r.positionId, r.position));
      if (!positions.size) throw invalid(`${oldUser.fullName} tidak ada di roster posisi mana pun`);
    }

    const cancelsTemporary = inverse.length > 0 && !permanent;
    if (!cancelsTemporary) {
      const own = rosters.find((r) => r.userId === newUserId)
        || snapshots.find((r) => r.userId === newUserId && positions.has(r.positionId)
          && snapshots.some((o) => o.userId === oldUserId && o.positionId === r.positionId && o.month === r.month));
      if (own) {
        throw invalid(
          `${newUser.fullName} sudah ada di roster ${own.position.name}${own.month ? ` bulan ${own.month}` : ''}. `
          + 'Keluarkan dulu dari roster itu', 409);
      }
    }

    const weekRange = { gte: firstMonday, ...(end ? { lte: end } : {}) };
    const [schedules, weekly, manualOffs, leaves, holidays, logs, backups, attendanceCount, swaps, offRequests, newSchedules] =
      await Promise.all([
        prisma.userSchedule.findMany({
          where: { userId: oldUserId, date: range },
          include: { shift: { select: { name: true } } },
          orderBy: { date: 'asc' },
        }),
        prisma.weeklySchedule.findMany({ where: { userId: oldUserId, weekStart: weekRange } }),
        prisma.manualOffDay.findMany({ where: { userId: oldUserId, date: range }, select: { date: true } }),
        prisma.leave.findMany({
          where: { userId: oldUserId, status: 'APPROVED', endDate: { gte: start }, ...(end ? { startDate: { lte: end } } : {}) },
          select: { startDate: true, endDate: true },
        }),
        prisma.publicHoliday.findMany({ where: { date: range }, select: { date: true } }),
        prisma.kitchenJobdeskLog.findMany({ where: { userId: oldUserId, date: range }, select: { date: true } }),
        prisma.backupAssignment.findMany({
          where: { date: range, OR: [{ absentUserId: oldUserId }, { backupUserId: oldUserId }] },
          select: { date: true, absentUserId: true },
        }),
        prisma.attendance.count({ where: { userId: oldUserId, date: range } }),
        prisma.shiftSwap.count({
          where: {
            date: range,
            ...OPEN_OR_APPROVED,
            OR: [{ requesterId: oldUserId }, { targetUserId: oldUserId }],
          },
        }),
        prisma.offDayRequest.count({
          where: {
            ...OPEN_OR_APPROVED,
            AND: [
              { OR: [{ userId: oldUserId }, { targetUserId: oldUserId }] },
              { OR: [{ offDate: range }, { workDate: range }] },
            ],
          },
        }),
        prisma.userSchedule.findMany({ where: { userId: newUserId, date: range }, select: { date: true } }),
      ]);

    const shiftByNumber = await loadShiftMapByNumber();
    const shiftByMonday = new Map(weekly.map((w) => [toISO(w.weekStart), shiftByNumber.get(w.shiftNumber)]));
    const manualOffSet = new Set(manualOffs.map((m) => toISO(m.date)));
    const holidaySet = new Set(holidays.map((h) => toISO(h.date)));
    const backupDates = new Set(backups.filter((b) => b.absentUserId === oldUserId).map((b) => toISO(b.date)));

    // Libur karena CUTI PRIBADI pegawai lama tidak diwariskan: pegawai baru masuk.
    const days = schedules.map((s) => {
      const date = toISO(s.date);
      const leaveOnly = s.isOffDay
        && leaves.some((l) => date >= toISO(l.startDate) && date <= toISO(l.endDate))
        && !manualOffSet.has(date) && !holidaySet.has(date)
        && !(oldUser.offDay >= 1 && oldUser.offDay <= 6 && oldUser.offDay === s.date.getUTCDay());
      const shift = leaveOnly ? shiftByMonday.get(toISO(mondayOf(toDate(date)))) : null;
      if (shift) {
        return {
          date, isOffDay: false, shiftId: shift.id, shiftName: shift.name, jobdesk: null, fromLeave: true,
        };
      }
      return {
        date,
        isOffDay: s.isOffDay,
        shiftId: s.shiftId,
        shiftName: s.shift?.name || null,
        jobdesk: s.isOffDay ? null : s.kitchenStation,
        fromLeave: false,
      };
    });

    const dayKeys = new Set(days.map((d) => d.date));
    const overwritten = newSchedules.filter((s) => dayKeys.has(toISO(s.date))).length;
    const leaveDays = days.filter((d) => d.fromLeave);

    const warnings = [];
    if (!days.length) {
      warnings.push('Belum ada jadwal yang ter-generate di rentang ini. Penggantian tetap berlaku saat jadwal di-generate.');
    }
    if (overwritten) warnings.push(`${overwritten} hari jadwal ${newUser.fullName} yang sudah ada akan ditimpa.`);
    if (attendanceCount) {
      warnings.push(`${oldUser.fullName} sudah punya ${attendanceCount} catatan absensi di rentang ini. Absensinya tetap tersimpan, tetapi jadwal hari itu pindah ke ${newUser.fullName}.`);
    }
    if (leaveDays.length) {
      warnings.push(`Cuti ${oldUser.fullName} tidak diwariskan: ${newUser.fullName} dijadwalkan masuk ${leaveDays.length} hari tanpa jobdesk, isi manual (${leaveDays.map((d) => d.date).join(', ')}).`);
    }
    const coveredLeave = leaveDays.filter((d) => backupDates.has(d.date));
    if (coveredLeave.length) {
      warnings.push(`Sudah ada backup pada ${coveredLeave.map((d) => d.date).join(', ')}. Hapus backup itu bila tidak diperlukan lagi.`);
    }
    if (swaps || offRequests) {
      warnings.push(`Ada ${swaps + offRequests} tukar shift/libur yang melibatkan ${oldUser.fullName} di rentang ini. Pengajuannya tidak dipindahkan, silakan dicek.`);
    }
    if (!permanent && newUser.offDay >= 1 && newUser.offDay <= 6 && newUser.offDay !== oldUser.offDay) {
      warnings.push(`${newUser.fullName} punya libur mingguan sendiri yang akan ikut dipakai bila jadwal di-generate ulang.`);
    }

    return {
      input: { oldUserId, newUserId, startDate, endDate, permanent, deactivateOld },
      start, end, range, oldUser, newUser, inverse,
      positions: [...positions.values()],
      days, weekly, warnings,
      touchedDates: [...new Set([...dayKeys, ...manualOffSet, ...logs.map((l) => toISO(l.date))])],
      backupDates: [...backupDates].map(toDate),
      isBackupForOthers: backups.some((b) => b.absentUserId !== oldUserId),
    };
  }

  _summary(plan) {
    const { oldUser, newUser, input } = plan;
    return {
      ...input,
      oldUserName: oldUser.fullName,
      newUserName: newUser.fullName,
      isCancellation: plan.inverse.length > 0,
      positions: plan.positions.map((p) => ({ id: p.id, name: p.name })),
      days: plan.days,
      workDays: plan.days.filter((d) => !d.isOffDay).length,
      offDays: plan.days.filter((d) => d.isOffDay).length,
      warnings: plan.warnings,
    };
  }

  async preview(input) {
    return this._summary(await this._plan(input));
  }

  async apply(input) {
    const plan = await this._plan(input);
    const { oldUserId, newUserId, startDate, endDate, permanent, deactivateOld } = plan.input;
    const { start, end, oldUser, newUser, inverse, weekly, touchedDates } = plan;
    const positionIds = plan.positions.map((p) => p.id);

    // SQL langsung, satu perintah per langkah: `updateMany`/`upsert` Prisma
    // memecah tiap operasi jadi beberapa bolak-balik (total ±60). Di produksi
    // satu bolak-balik bisa ratusan ms, sehingga transaksinya kehabisan waktu.
    const now = new Date();
    const ids = Prisma.join(positionIds);
    const inRange = end ? Prisma.sql`\`date\` BETWEEN ${start} AND ${end}` : Prisma.sql`\`date\` >= ${start}`;
    const isWhole = (w) => inverse.length > 0
      || (covers({ startDate, endDate }, toISO(w.weekStart))
        && covers({ startDate, endDate }, toISO(addDays(w.weekStart, 6))));
    const whole = weekly.filter(isWhole);
    const partial = weekly.filter((w) => !isWhole(w));

    await prisma.$transaction(async (tx) => {
      const run = (sql) => tx.$executeRaw(sql);

      if (inverse.length) {
        await run(Prisma.sql`DELETE FROM employee_replacements WHERE id IN (${Prisma.join(inverse.map((r) => r.id))})`);
      } else {
        await tx.employeeReplacement.createMany({
          data: positionIds.map((positionId) => ({ positionId, oldUserId, newUserId, startDate: start, endDate: end })),
        });
      }

      // 1. Jadwal harian, hari libur, dan log jobdesk. DATE() dipakai supaya
      //    baris lama yang jamnya bukan tengah malam UTC tetap dikenali bentrok.
      if (touchedDates.length) {
        const clash = Prisma.sql`user_id = ${newUserId} AND DATE(\`date\`) IN (${Prisma.join(touchedDates)})`;
        await run(Prisma.sql`DELETE FROM user_schedules WHERE ${clash}`);
        await run(Prisma.sql`UPDATE user_schedules SET user_id = ${newUserId}, updated_at = ${now} WHERE user_id = ${oldUserId} AND ${inRange}`);
        await run(Prisma.sql`DELETE FROM manual_off_days WHERE ${clash}`);
        await run(Prisma.sql`UPDATE manual_off_days SET user_id = ${newUserId} WHERE user_id = ${oldUserId} AND ${inRange}`);
        await run(Prisma.sql`DELETE FROM kitchen_jobdesk_logs WHERE ${clash}`);
        await run(Prisma.sql`UPDATE kitchen_jobdesk_logs SET user_id = ${newUserId} WHERE user_id = ${oldUserId} AND ${inRange}`);
      }

      const leaveByShift = new Map();
      plan.days.filter((d) => d.fromLeave).forEach((d) => {
        leaveByShift.set(d.shiftId, [...(leaveByShift.get(d.shiftId) || []), d.date]);
      });
      for (const [shiftId, dates] of leaveByShift) {
        await run(Prisma.sql`UPDATE user_schedules
          SET shift_id = ${shiftId}, is_off_day = false, kitchen_station = NULL, is_manual_override = false
          WHERE user_id = ${newUserId} AND DATE(\`date\`) IN (${Prisma.join(dates)})`);
      }

      // 2. Jadwal mingguan: minggu penuh dipindah; di minggu pergantian keduanya
      //    punya baris (dipotong per tanggal oleh inactiveDatesInWeek).
      if (weekly.length) {
        await run(Prisma.sql`DELETE FROM weekly_schedules WHERE user_id = ${newUserId} AND (${Prisma.join(
          weekly.map((w) => Prisma.sql`(position_id = ${w.positionId} AND week_start = ${w.weekStart})`), ' OR ')})`);
      }
      if (whole.length) {
        await run(Prisma.sql`UPDATE weekly_schedules SET user_id = ${newUserId} WHERE id IN (${Prisma.join(whole.map((w) => w.id))})`);
      }
      if (partial.length) {
        await tx.weeklySchedule.createMany({
          data: partial.map((w) => ({
            positionId: w.positionId,
            weekStart: w.weekStart,
            userId: newUserId,
            shiftNumber: w.shiftNumber,
            isGenerated: w.isGenerated,
          })),
        });
      }

      // 3. Penugasan backup, sebagai yang digantikan maupun yang menggantikan.
      if (plan.backupDates.length) {
        await run(Prisma.sql`DELETE FROM backup_assignments WHERE absent_user_id = ${newUserId} AND \`date\` IN (${Prisma.join(plan.backupDates)})`);
        await run(Prisma.sql`UPDATE backup_assignments SET absent_user_id = ${newUserId} WHERE absent_user_id = ${oldUserId} AND ${inRange}`);
      }
      if (plan.isBackupForOthers) {
        await run(Prisma.sql`UPDATE backup_assignments SET backup_user_id = ${newUserId} WHERE backup_user_id = ${oldUserId} AND ${inRange}`);
      }

      // 4. Giliran antrian jobdesk dapur: pegawai baru memakai nomor yang sama.
      await run(Prisma.sql`INSERT INTO kitchen_jobdesk_states (position_id, user_id, queue_index, effective_from, is_active, created_at, updated_at)
        SELECT s.position_id, ${newUserId}, s.queue_index, ${start}, true, ${now}, ${now}
        FROM kitchen_jobdesk_states s WHERE s.user_id = ${oldUserId} AND s.position_id IN (${ids})
        ON DUPLICATE KEY UPDATE queue_index = VALUES(queue_index), updated_at = VALUES(updated_at)`);

      // 5. Permanen: ambil tempat di roster. RotationState sengaja TIDAK
      //    direset supaya giliran shift pegawai lain tidak bergeser.
      if (permanent) {
        await run(Prisma.sql`UPDATE position_rosters SET user_id = ${newUserId} WHERE user_id = ${oldUserId} AND position_id IN (${ids})`);
        await run(Prisma.sql`UPDATE position_roster_months SET user_id = ${newUserId}
          WHERE user_id = ${oldUserId} AND position_id IN (${ids}) AND \`month\` >= ${toISO(mondayOf(start)).slice(0, 7)}`);
        await run(Prisma.sql`UPDATE users SET department = ${oldUser.department}, off_day = ${oldUser.offDay},
          shift_id = ${newUser.shiftId ?? oldUser.shiftId}, updated_at = ${now} WHERE id = ${newUserId}`);
        if (deactivateOld) {
          await run(Prisma.sql`UPDATE users SET is_active = false, updated_at = ${now} WHERE id = ${oldUserId}`);
        }
      }
    }, { maxWait: 10000, timeout: 45000 });

    return this._summary(plan);
  }
}

module.exports = new EmployeeReplacementService();
