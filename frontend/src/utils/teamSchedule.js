/**
 * Logika "siapa masuk / libur / digantikan" pada satu tanggal.
 *
 * Dipakai bersama oleh Jadwal Lengkap admin dan Jadwal Lengkap pegawai supaya
 * keduanya selalu menampilkan hasil yang sama.
 */

/** Baris shift yang perlu ditampilkan: Shift 3 (part time) hanya bila ada orangnya. */
export function getShiftNumbers(schedule) {
  const hasShift3 = (schedule?.schedules || []).some((s) => s.shiftNumber === 3
    || Object.values(s.userSchedulesByDate || {}).some((d) => d?.shiftNumber === 3 && !d.isOffDay));
  return hasShift3 ? [1, 2, 3] : [1, 2];
}

export function getUsersOnDayWithOffDay(schedule, dateISO, shiftNum, offDaySet, backupsOnDay = [], currentPositionId = null) {
  if (!schedule || !schedule.schedules?.length) return { working: [], offDay: [], movedToOtherShift: [], absent: [] };
  
  const all = [];
  for (const s of schedule.schedules) {
    if (s.isBackupOnly) continue;
    const duty = backupsOnDay.find((b) => b.backupUserId === s.userId);
    // Bertugas backup di posisi lain: tampil di baris Backup, bukan jadwal normal.
    if (duty && duty.absentPositionId !== currentPositionId) continue;
    // Minggu pergantian pegawai: baris ini bukan miliknya pada tanggal ini.
    if (s.inactiveDates?.includes(dateISO)) continue;

    const userSched = s.userSchedulesByDate?.[dateISO];
    const swapInfo = s.swapsByDate?.[dateISO];
    const hasSwap = Boolean(swapInfo);
    // Jika UserSchedule.isManualOverride=true dan isOffDay=false (KOMPENSASI SAKIT),
    // atau jika user memiliki swap APPROVED (tukar shift/libur),
    // paksa bukan libur jika userSched.isOffDay = false / ada swap aktif yang bekerja.
    const forcedWork = Boolean((userSched?.isManualOverride && !userSched?.isOffDay) || (hasSwap && (!userSched || !userSched.isOffDay)));
    // Backup di posisinya sendiri tetap bekerja walau barisnya sempat ditandai libur.
    const isOff = !duty && !forcedWork && (offDaySet.has(`${s.userId}_${dateISO}`) || Boolean(userSched?.isOffDay));

    // Effective shift for this day (prioritize manual override from userSchedule, then swap target shift)
    let effectiveShift = s.shiftNumber;
    if (userSched?.shiftNumber != null) {
      // shiftNumber berasal dari NAMA shift. Baris tabel hanya 1-3; nomor lain ikut baris 2.
      effectiveShift = userSched.shiftNumber > 3 ? 2 : userSched.shiftNumber;
    } else if (hasSwap && swapInfo?.withUserId) {
      // Fallback jika userSched belum tersinkron shiftId: gunakan shift lawan swap di roster
      const partnerSched = schedule.schedules.find(p => p.userId === swapInfo.withUserId);
      if (partnerSched?.shiftNumber) {
        effectiveShift = partnerSched.shiftNumber;
      }
    }

    if (effectiveShift === shiftNum) {
      // Cari jobdesk hari ini (dari userSched, rotasi mingguan, atau jika swap ambil dari partner swap jika sendiri null)
      let resolvedJobdesk = userSched?.kitchenStation || s.jobdesksByDate?.[dateISO] || null;
      if (!resolvedJobdesk && hasSwap && swapInfo?.withUserId) {
        const partnerSched = schedule.schedules.find(p => p.userId === swapInfo.withUserId);
        resolvedJobdesk = partnerSched?.userSchedulesByDate?.[dateISO]?.kitchenStation || partnerSched?.jobdesksByDate?.[dateISO] || null;
      }

      all.push({
        ...s,
        name: s.user?.fullName || `User #${s.userId}`,
        userId: s.userId,
        // Jobdesk hari ini (rotasi harian, manual override, atau swap)
        jobdesk: resolvedJobdesk,
        // Info tukar shift (swap APPROVED) di tanggal ini, jika ada
        swapInfo: swapInfo || null,
        _isOff: isOff,
      });
    }
  }

  // Peta user yang dipindah ke SHIFT LAIN di posisi yang sama
  // (backup yang absentPositionId-nya = posisi ini). shiftNumber pada backup
  // menunjukkan shift TUJUAN. Jika baris ini shift 1 dan backup.shiftNumber = 2,
  // berarti user dipindahkan Shift 1 → Shift 2, sehingga baris Shift 1 juga
  // harus diberi tanda (bukan hanya baris Backup).
  const movedShiftMap = new Map();
  backupsOnDay.forEach(b => {
    if (!b.backupUserId) return;
    const targetShift = b.shiftNumber || null;
    if (targetShift && targetShift !== shiftNum) movedShiftMap.set(b.backupUserId, targetShift);
  });
  // Karyawan yang absen hari ini dan digantikan oleh backup
  // (absentPositionId = posisi ini → posisi asal karyawan tersebut).
  const absentMap = new Map();
  backupsOnDay.forEach(b => {
    if (b.absentUserId && b.absentPositionId === currentPositionId)
      absentMap.set(b.absentUserId, b.backupUser?.fullName || (b.backupUserId ? `#${b.backupUserId}` : null));
  });
  const offDay            = all.filter(u => u._isOff);
  const movedToOtherShift = all
    .filter(u => !u._isOff && movedShiftMap.has(u.userId))
    .map(u => ({ ...u, targetShift: movedShiftMap.get(u.userId) }));
  const absent            = all
    .filter(u => !u._isOff && absentMap.has(u.userId))
    .map(u => ({ ...u, backupName: absentMap.get(u.userId) }));
  const working           = all.filter(u => !u._isOff && !movedShiftMap.has(u.userId) && !absentMap.has(u.userId));
  return { working, offDay, movedToOtherShift, absent };
}

/**
 * Isi baris "Backup" satu posisi pada satu tanggal: backup yang masuk ke posisi
 * ini, dan anggota posisi ini yang hari itu bertugas backup di posisi lain
 * (`outgoing`).
 */
export function getBackupsOnDay(schedule, dateISO, backupsOnDay = [], currentPositionId = null) {
  const members = new Set((schedule?.schedules || [])
    .filter((s) => !s.isBackupOnly && !s.inactiveDates?.includes(dateISO))
    .map((s) => s.userId));
  return backupsOnDay
    .map((b) => ({ ...b, outgoing: b.absentPositionId !== currentPositionId }))
    .filter((b) => !b.outgoing || members.has(b.backupUserId));
}

/**
 * Baris jadwal yang LIBUR pada satu tanggal, tanpa memandang shift-nya.
 * Yang bertugas backup hari itu tidak dihitung libur.
 */
export function getOffRowsOnDay(schedule, dateISO, offDaySet, backupsOnDay = []) {
  return (schedule?.schedules || []).filter((s) => {
    if (s.isBackupOnly || s.inactiveDates?.includes(dateISO)) return false;
    if (backupsOnDay.some((b) => b.backupUserId === s.userId)) return false;
    const userSched = s.userSchedulesByDate?.[dateISO];
    const hasSwap = Boolean(s.swapsByDate?.[dateISO]);
    const forcedWork = Boolean((userSched?.isManualOverride && !userSched?.isOffDay) || (hasSwap && userSched && !userSched.isOffDay));
    return !forcedWork && (offDaySet.has(`${s.userId}_${dateISO}`) || Boolean(userSched?.isOffDay));
  });
}

/**
 * Jobdesk yang dicover backup: kitchenStation UserSchedule (absent/backup) di
 * tanggal itu, fallback jobdesk rotasi. userSchedulesByDate.kitchenStation =
 * jobdesk yang ditempelkan _assignBackupJobdesk (backend) saat backup dibuat.
 */
export function getBackupJobdesk(schedule, backup, dateISO) {
  const rowOf = (uid) => (schedule?.schedules || []).find((s) => s.userId === uid);
  const absent = rowOf(backup.absentUserId);
  const cover = rowOf(backup.backupUserId);
  return absent?.userSchedulesByDate?.[dateISO]?.kitchenStation
    || cover?.userSchedulesByDate?.[dateISO]?.kitchenStation
    || absent?.jobdesksByDate?.[dateISO]
    || cover?.jobdesksByDate?.[dateISO]
    || null;
}
