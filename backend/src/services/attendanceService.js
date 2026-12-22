const { AppError, ErrorCodes } = require('../utils/AppError');
const attendanceRepository = require('../repositories/attendanceRepository');
const prisma = require('../utils/database');
const { getAttendanceConfig, calculateAttendanceStatus, calculateTotalHours, formatLocation, getTodayStart, getTodayEnd, formatStatus, parseStatus, calculateDistance, toWITA, shiftDurationMinutes, getHalfDayThresholdMinutes, addMinutesToTime, getShiftEndInstant, formatDurationMinutes, getPeriodRange, enumerateDateStrings, witaDayBounds } = require('../utils/attendanceHelpers');
const swapService = require('./swapService'); // Import SwapService
const offDayService = require('./offDayService'); // Import OffDayService
const auditService = require('./auditService');
const { loadShiftMapByNumber, findShiftById } = require('../utils/shiftResolver');

const shifts = require('../config/shifts');

// Format kolom `date` (WITA-midnight yang disimpan sebagai UTC instant)
// menjadi string tanggal kalender WITA. Tanpa +8 jam, tanggal 1 Sep
// (disimpan 31 Agu 16:00Z) akan tampil sebagai "31 Agustus" di riwayat.
const toWITADateString = (date) => toWITA(date).toISOString().split('T')[0];

/**
 * Toleransi jam pulang (menit). Staff yang clock-out beberapa menit sebelum
 * shift berakhir TIDAK dihitung setengah hari — mis. pulang 22:27 untuk shift
 * yang berakhir 22:30 tetap hadir penuh. Tanpa toleransi ini, hampir semua
 * orang yang pulang tepat waktu akan terkena potong jatah libur.
 */
const ATTENDANCE_END_GRACE_MINUTES = 60;

/** Tambahkan keterangan ke notes tanpa menghapus isi sebelumnya. */
const appendNote = (existing, extra) => {
  const base = (existing || '').trim();
  return base ? `${base} | ${extra}` : extra;
};

/**
 * Buang catatan klasifikasi yang ditulis `clockOut()`, mis.
 * "[Setengah Hari: ... | shift 11:00-22:30 | potong jatah libur 1 hari]".
 * Dipakai saat admin membatalkan jam pulang: klasifikasinya tidak berlaku lagi,
 * dan clock-out berikutnya akan menulis catatan baru.
 */
const CLOCK_OUT_CLASSIFICATION_NOTE = /\[(?:Setengah Hari|Tidak Hadir): [^[\]]*?potong jatah libur 1 hari\]/g;
const stripClockOutClassificationNote = (notes) => {
  if (!notes) return notes;
  return notes
    .replace(CLOCK_OUT_CLASSIFICATION_NOTE, '')
    .split(' | ')
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' | ');
};

/** Catatan yang ditambahkan saat admin membatalkan jam pulang. */
const CLOCK_OUT_CANCELLED_NOTE = '[Jam pulang dibatalkan oleh admin]';

class AttendanceService {
  /**
   * Resolve shift efektif seorang user pada satu tanggal WITA.
   *
   * Prioritas (sama dengan rotationService.getMySchedule):
   *   1. BackupAssignment.shiftNumber — user merangkap posisi lain hari itu
   *   2. ShiftSwap APPROVED           — tukar shift
   *   3. UserSchedule.shift           — jadwal hasil rotasi
   *   4. User.shift                   — shift default
   *
   * PENTING: tanpa langkah 1, user yang merangkap dengan shift 2 akan dinilai
   * memakai jam shift 1 (mis. masuk 11:00 dihitung telat 2j45m).
   *
   * @param {Number} userId
   * @param {String} dateStr - tanggal WITA "YYYY-MM-DD"
   * @returns {Object} { shift, source } — shift bernilai null bila tidak ada acuan
   */
  async resolveEffectiveShift(userId, dateStr) {
    // Pakai boundary WITA — aman untuk kedua konvensi penyimpanan tanggal
    // (UTC-midnight maupun WITA-midnight), karena rentangnya mencakup keduanya.
    const dayStart = new Date(`${dateStr}T00:00:00+08:00`);
    const dayEnd = new Date(`${dateStr}T23:59:59+08:00`);

    // 1. Backup assignment — shiftNumber mengikuti urutan id tabel shifts
    const backup = await prisma.backupAssignment.findFirst({
      where: { backupUserId: userId, date: { gte: dayStart, lte: dayEnd } },
      select: { shiftNumber: true },
    });

    if (backup?.shiftNumber != null) {
      // Nomor shift harus dipetakan lewat NAMA ("Shift 2" -> nomor 2 -> id 3),
      // BUKAN lewat posisi di array (allShifts[n-1]). Posisi array hanya benar
      // selama id shift berurutan tanpa bolong; di produksi id-nya 1, 3, 5
      // sehingga asumsi itu rapuh dan bisa menunjuk jam shift yang salah.
      const shiftMap = await loadShiftMapByNumber();
      const shift = shiftMap.get(backup.shiftNumber) || null;
      if (shift) return { shift, source: `backup shift ${backup.shiftNumber}` };
    }

    // 2. Swap shift yang sudah disetujui
    const swapShift = await swapService.getActiveSwap(userId, dayStart);
    if (swapShift) return { shift: swapShift, source: 'swap' };

    // 3. Jadwal hasil rotasi
    const userSchedule = await prisma.userSchedule.findFirst({
      where: { userId, date: { gte: dayStart, lte: dayEnd } },
      include: { shift: true },
    });
    if (userSchedule?.shift) return { shift: userSchedule.shift, source: 'jadwal' };

    // 3b. Baris jadwal ADA tapi relasi shift-nya kosong -> `shiftId` menggantung
    // (mis. shiftId=2 padahal tabel `shifts` hanya punya id 1, 3, 5).
    // Tanpa langkah ini, `userSchedule.shift` bernilai null sehingga resolusi
    // jatuh ke jam default 08:00 dan staff shift 2 yang masuk 11:00 dicap
    // "terlambat ~180 menit" — padahal toleransi shift-nya sampai 11:15.
    // Pulihkan lewat NAMA ("S2"/"Shift 2") dan tandai di `source` supaya
    // penyebabnya terlihat di catatan absensi, bukan tersembunyi.
    if (userSchedule && userSchedule.shiftId != null) {
      const recovered = await findShiftById(userSchedule.shiftId);
      if (recovered) {
        return {
          shift: recovered,
          source: `jadwal (shiftId=${userSchedule.shiftId} tidak ada, dipulihkan ke "${recovered.name}")`,
        };
      }
    }

    // 4. Shift default user
    const user = await attendanceRepository.findUserById(userId);
    if (user?.shift) return { shift: user.shift, source: 'default user' };
    if (user?.shiftId != null) {
      const recovered = await findShiftById(user.shiftId);
      if (recovered) {
        return {
          shift: recovered,
          source: `default user (shiftId=${user.shiftId} tidak ada, dipulihkan ke "${recovered.name}")`,
        };
      }
    }

    return { shift: null, source: null };
  }

  /**
   * Tentukan status absensi dari durasi kerja terhadap shift efektif.
   *
   * Aturan (kebijakan September 2026 — TIDAK ada potongan 0.5):
   *   - durasi < setengah shift          -> ABSENT   (potong jatah libur 1 hari)
   *   - setengah <= durasi < penuh       -> HALF_DAY (potong jatah libur 1 hari)
   *   - durasi >= penuh - toleransi      -> hadir penuh, status LATE/PRESENT tetap
   *
   * Toleransi jam pulang mencegah orang yang pulang beberapa menit lebih awal
   * (mis. 22:27 untuk shift berakhir 22:30) ikut terhitung setengah hari.
   *
   * @param {Number} workedMinutes - durasi kerja aktual (menit)
   * @param {Object} shift - { startTime, endTime }
   * @returns {Object|null} { status, reason } atau null bila hadir penuh
   */
  classifyByDuration(workedMinutes, shift) {
    const fullMinutes = shiftDurationMinutes(shift.startTime, shift.endTime);
    const halfMinutes = getHalfDayThresholdMinutes(shift.startTime, shift.endTime);
    const fullWithGrace = fullMinutes - ATTENDANCE_END_GRACE_MINUTES;

    if (workedMinutes < halfMinutes) {
      return {
        status: 'ABSENT',
        reason: `durasi ${formatDurationMinutes(workedMinutes)} kurang dari setengah shift (${formatDurationMinutes(halfMinutes)} dari ${formatDurationMinutes(fullMinutes)})`,
      };
    }

    if (workedMinutes < fullWithGrace) {
      return {
        status: 'HALF_DAY',
        reason: `durasi ${formatDurationMinutes(workedMinutes)} dari ${formatDurationMinutes(fullMinutes)} — belum penuh`,
      };
    }

    return null;
  }

  /**
   * Validasi lokasi untuk absen masuk/pulang.
   *
   *   - lokasi wajib dikirim                 -> LOCATION_REQUIRED
   *   - akurasi GPS > batas (bila dikirim)   -> LOCATION_INACCURATE
   *   - jarak ke cafe > radius               -> INVALID_LOCATION
   *
   * Batas akurasi default = radius geofence; bisa diubah lewat
   * `gpsMaxAccuracyMeters` (SystemConfig) atau env GPS_MAX_ACCURACY_METERS.
   * Klien lama yang belum mengirim `accuracy` tetap diterima supaya PWA yang
   * masih ter-cache tidak langsung gagal absen.
   *
   * Pesan error sengaja TIDAK memuat koordinat cafe maupun koordinat pegawai.
   *
   * @param {Object} location - { latitude, longitude, accuracy? }
   * @param {Object} config - hasil getAttendanceConfig
   * @param {'masuk'|'pulang'} action
   */
  validateGeofence(location, config, action) {
    const hasCoords = location
      && Number.isFinite(Number(location.latitude))
      && Number.isFinite(Number(location.longitude))
      && location.latitude !== null && location.latitude !== ''
      && location.longitude !== null && location.longitude !== '';

    if (!hasCoords) {
      throw new AppError(
        `Izin lokasi diperlukan untuk absensi ${action}. Aktifkan GPS dan izinkan akses lokasi.`,
        400,
        'LOCATION_REQUIRED'
      );
    }

    const maxDistance = config.radiusMeters || 100;
    const maxAccuracy = config.gpsMaxAccuracyMeters || maxDistance;

    if (location.accuracy !== undefined && location.accuracy !== null && location.accuracy !== '') {
      const accuracy = Number(location.accuracy);
      if (Number.isFinite(accuracy) && accuracy > maxAccuracy) {
        throw new AppError(
          `Sinyal GPS kurang akurat (±${Math.round(accuracy)}m, maks ±${maxAccuracy}m). Coba dekat jendela atau di luar ruangan, lalu ulangi.`,
          400,
          'LOCATION_INACCURATE'
        );
      }
    }

    const cafeLocation = {
      latitude: config.cafeLatitude || -6.2088,
      longitude: config.cafeLongitude || 106.8456,
    };
    const distance = calculateDistance(
      { latitude: Number(location.latitude), longitude: Number(location.longitude) },
      cafeLocation
    );
    if (distance > maxDistance) {
      throw new AppError(
        `Terlalu jauh dari cafe untuk absensi ${action}. Jarak: ${Math.round(distance)}m, maks: ${maxDistance}m.`,
        400,
        'INVALID_LOCATION'
      );
    }
  }

  /**
   * Clock in user
   */
  async clockIn(userId, location, notes, photo, ipAddress) {
    // Use UTC midnight boundaries of today's WITA date to match how dates are stored (T00:00:00Z)
    const now = new Date();
    const todayWITAStr = toWITADateString(now);
    const todayUTCStart = new Date(`${todayWITAStr}T00:00:00.000Z`);
    const todayUTCEnd   = new Date(`${todayWITAStr}T23:59:59.999Z`);

    // Check backup assignment first — backup duty overrides any schedule off-day
    const backupTodayClockIn = await prisma.backupAssignment.findFirst({
      where: { backupUserId: userId, date: { gte: todayUTCStart, lte: todayUTCEnd } },
    });

    // Declare todaySchedule at function scope so it's accessible for shift resolution below
    let todaySchedule = null;

    if (!backupTodayClockIn) {
      const scheduleService = require('./scheduleService');
      todaySchedule = await scheduleService.getTodaySchedule(userId);

      const manualOffTodayClockIn = await prisma.manualOffDay.findFirst({
        where: { userId, date: { gte: todayUTCStart, lte: todayUTCEnd } },
      });

      // Check Leave APPROVED covering today — fallback only
      const leaveTodayClockIn = await prisma.leave.findFirst({
        where: {
          userId,
          status: 'APPROVED',
          startDate: { lte: todayUTCEnd },
          endDate:   { gte: todayUTCStart },
        },
      });

      // Check OffDayRequest APPROVED covering today — swap-aware, fallback only
      const offReqTodayClockIn = await prisma.offDayRequest.findFirst({
        where: {
          status: 'APPROVED',
          OR: [
            { userId, workDate: { gte: todayUTCStart, lte: todayUTCEnd } },
            // 'targetUserId: null' = permintaan libur legacy — tetap dihitung libur.
            // Baris SOLO punya targetUserId null juga, tapi pada offDate pemohon
            // justru masuk kerja, jadi harus dikecualikan dari sini.
            { userId, offDate: { gte: todayUTCStart, lte: todayUTCEnd }, targetUserId: null, mode: { not: 'SOLO' } },
            { targetUserId: userId, offDate: { gte: todayUTCStart, lte: todayUTCEnd } },
          ],
        },
      });

      const hasOffSourceClockIn = !!(manualOffTodayClockIn || leaveTodayClockIn || offReqTodayClockIn);

      let isClockInOffDay = false;
      if (todaySchedule) {
        // UserSchedule is source of truth — do not union with stale ManualOffDay/OffDayRequest
        isClockInOffDay = todaySchedule.isOffDay;
      } else if (hasOffSourceClockIn) {
        isClockInOffDay = true;
      } else {
        // No schedule exists — block clock-in entirely
        throw ErrorCodes.ATTENDANCE_ERRORS.NO_SCHEDULE;
      }

      if (isClockInOffDay) {
        throw ErrorCodes.ATTENDANCE_ERRORS.OFF_DAY_WORK;
      }
    }
    // If backup exists, or no ManualOffDay and todaySchedule.isOffDay=false → working day, proceed


    // Validate Location (Geofencing) — lokasi wajib + akurasi GPS diperiksa
    const config = await getAttendanceConfig(prisma);
    this.validateGeofence(location, config, 'masuk');

    const existingRecord = await attendanceRepository.findTodayByUserId(userId);

    if (existingRecord) {
      const error = ErrorCodes.ATTENDANCE_ERRORS.ALREADY_CLOCKED_IN;
      error.message = `You have already clocked in today at ${toWITA(existingRecord.clockIn).toISOString().slice(11, 16)} WITA`;
      throw error;
    }

    // config is already defined above

    // Shift efektif: backup shift > swap disetujui > jadwal > shift default user.
    // Backup WAJIB didahulukan — kalau tidak, staff yang merangkap posisi shift 2
    // (mis. masuk 11:00) akan dihitung terlambat 2j45m terhadap jam Shift 1.
    const { shift: effectiveShift, source: shiftSource } = await this.resolveEffectiveShift(userId, todayWITAStr);

    if (effectiveShift) {
      config.workStartTime = effectiveShift.startTime;
      config.workEndTime = effectiveShift.endTime;
    }

    // Create attendance record
    const clockInTime = new Date();
    const { status, lateMinutes } = calculateAttendanceStatus(clockInTime, config);

    // Use WITA midnight for the date field to ensure consistent day boundaries
    const todayMidnightWITA = getTodayStart(); // Returns UTC equivalent of 00:00:00+08:00

    // Lock shift info: append shift used for this clock-in to notes for audit
    const shiftInfo = `[Shift: ${config.workStartTime}-${config.workEndTime}${shiftSource ? `, ${shiftSource}` : ''}]`;
    // Terlambat tetap dihitung hadir penuh, tapi keterangannya wajib jelas.
    const lateInfo = status === 'LATE'
      ? `[Terlambat ${lateMinutes} menit — tetap dihitung hadir penuh]`
      : null;
    const finalNotes = [notes, shiftInfo, lateInfo].filter(Boolean).join(' ');

    let record;
    try {
      record = await attendanceRepository.create({
        userId,
        date: todayMidnightWITA,
        clockIn: clockInTime,
        clockInLocation: formatLocation(location),
        clockInPhoto: photo, // Store photo path
        clockInIp: ipAddress, // Store IP
        status,
        lateMinutes,
        notes: finalNotes,
      });
    } catch (err) {
      // Dua klik cepat / request ganda: unique (userId, date) mencegah record
      // dobel. Hasil P2002 diterjemahkan jadi 409 supaya pegawai melihat pesan
      // yang jelas, bukan error 500.
      if (err && err.code === 'P2002') {
        throw ErrorCodes.ATTENDANCE_ERRORS.ALREADY_CLOCKED_IN;
      }
      throw err;
    }

    return record;
  }

  /**
   * Clock out user
   */
  async clockOut(userId, location, photo, ipAddress) {
    // Find today's record
    const existingRecord = await attendanceRepository.findTodayByUserId(userId);

    if (!existingRecord) {
      throw ErrorCodes.ATTENDANCE_ERRORS.NOT_CLOCKED_IN;
    }

    if (existingRecord.clockOut) {
      const error = ErrorCodes.ATTENDANCE_ERRORS.ALREADY_CLOCKED_OUT;
      error.message = `You have already clocked out today at ${toWITA(existingRecord.clockOut).toISOString().slice(11, 16)} WITA`;
      throw error;
    }

    // Validate Location (Geofencing) — lokasi wajib + akurasi GPS diperiksa
    const config = await getAttendanceConfig(prisma);
    this.validateGeofence(location, config, 'pulang');

    // Update record with clock out time
    const clockOutTime = new Date();
    const totalHours = calculateTotalHours(existingRecord.clockIn, clockOutTime);

    // Validate duration: minimum 30 minutes, maximum 16 hours
    if (totalHours < 0.5) {
      const error = new Error(`Durasi kerja terlalu singkat (${Math.round(totalHours * 60)} menit). Minimum 30 menit.`);
      error.statusCode = 400;
      error.code = 'DURATION_TOO_SHORT';
      error.isOperational = true;
      throw error;
    }
    if (totalHours > 16) {
      const error = new Error(`Durasi kerja terlalu lama (${totalHours.toFixed(1)} jam). Jika lupa clock-out kemarin, hubungi admin.`);
      error.statusCode = 400;
      error.code = 'DURATION_TOO_LONG';
      error.isOperational = true;
      throw error;
    }

    // Klasifikasi durasi terhadap shift efektif hari itu.
    //   durasi < setengah shift      -> ABSENT   (potong jatah libur 1 hari)
    //   setengah..penuh-toleransi    -> HALF_DAY (potong jatah libur 1 hari)
    //   hadir penuh                  -> status dari clock-in tidak diubah
    const recordDateStr = toWITADateString(existingRecord.date);
    const { shift: effectiveShift, source: shiftSource } = await this.resolveEffectiveShift(userId, recordDateStr);

    const workedMinutes = Math.round((clockOutTime.getTime() - existingRecord.clockIn.getTime()) / 60000);
    const classification = effectiveShift ? this.classifyByDuration(workedMinutes, effectiveShift) : null;

    const updateData = {
      clockOut: clockOutTime,
      clockOutLocation: formatLocation(location),
      clockOutPhoto: photo, // Store photo path
      clockOutIp: ipAddress, // Store IP
    };

    if (classification) {
      const label = classification.status === 'ABSENT' ? 'Tidak Hadir' : 'Setengah Hari';
      const shiftWindow = `${effectiveShift.startTime}-${effectiveShift.endTime}${shiftSource ? `, ${shiftSource}` : ''}`;
      updateData.status = classification.status;
      updateData.notes = appendNote(
        existingRecord.notes,
        `[${label}: ${classification.reason} | shift ${shiftWindow} | potong jatah libur 1 hari]`
      );
    }

    const updatedRecord = await attendanceRepository.update(existingRecord.id, updateData);

    return {
      ...updatedRecord,
      totalHours,
      durationMinutes: workedMinutes,
      shift: effectiveShift || null,
      attendanceNote: classification ? classification.reason : null,
    };
  }

  /**
   * Get today's attendance for user
   */
  async getToday(userId) {
    const record = await attendanceRepository.findTodayByUserId(userId);

    // Single backup query reused for isOffDay, isBackup, and backupPositionName.
    // Use UTC midnight boundaries of today's WITA date to match how dates are stored (T00:00:00Z).
    const now = new Date();
    const todayWITAStr = toWITADateString(now);
    const todayUTCStart = new Date(`${todayWITAStr}T00:00:00.000Z`);
    const todayUTCEnd   = new Date(`${todayWITAStr}T23:59:59.999Z`);
    const backupToday = await prisma.backupAssignment.findFirst({
      where: { backupUserId: userId, date: { gte: todayUTCStart, lte: todayUTCEnd } },
    });

    // Resolve the position name the backup user is covering (separate query — no relation in schema)
    let backupPositionName = null;
    if (backupToday?.absentPositionId) {
      const pos = await prisma.position.findUnique({
        where: { id: backupToday.absentPositionId },
        select: { name: true },
      });
      backupPositionName = pos?.name ?? null;
    }

    // Single getTodaySchedule call — reused for both isOffDay and shift resolution
    const scheduleService = require('./scheduleService');
    const todaySchedule = await scheduleService.getTodaySchedule(userId);

    // Check ManualOffDay — fallback only when no UserSchedule row exists
    const manualOffToday = await prisma.manualOffDay.findFirst({
      where: { userId, date: { gte: todayUTCStart, lte: todayUTCEnd } },
    });

    // Check Leave APPROVED covering today — fallback only
    const leaveToday = await prisma.leave.findFirst({
      where: {
        userId,
        status: 'APPROVED',
        startDate: { lte: todayUTCEnd },
        endDate:   { gte: todayUTCStart },
      },
    });

    // Check OffDayRequest APPROVED covering today — swap-aware, fallback only
    // For swap: pemohon libur di workDate, target libur di offDate.
    // Legacy (targetUserId null): pemohon libur di offDate.
    const offReqToday = await prisma.offDayRequest.findFirst({
      where: {
        status: 'APPROVED',
        OR: [
          { userId, workDate: { gte: todayUTCStart, lte: todayUTCEnd } },
          { userId, offDate: { gte: todayUTCStart, lte: todayUTCEnd }, targetUserId: null },
          { targetUserId: userId, offDate: { gte: todayUTCStart, lte: todayUTCEnd } },
        ],
      },
    });

    const hasOffSource = !!(manualOffToday || leaveToday || offReqToday);

    // Determine off-day status — backup duty always overrides any off-day source
    let isOffDay = false;
    if (!backupToday) {
      if (todaySchedule) {
        // UserSchedule is source of truth — already reflects swap/override/regen.
        // Do NOT union with ManualOffDay/Leave/OffDayRequest: those may be stale
        // (e.g. ManualOffDay created before swap approval, OffDayRequest whose
        // offDate is the day the requester actually WORKS after swap).
        isOffDay = todaySchedule.isOffDay;
      } else if (hasOffSource) {
        // No UserSchedule row — fall back to other off-day sources
        isOffDay = true;
      }
      // If no schedule and no record → noSchedule flag handles this below
    }

    // Resolve shift for display: use schedule shift when available and not off-day.
    // When noSchedule === true, shift is null and canClockIn is false.
    const noSchedule = !backupToday && !todaySchedule && !record;
    let shift = null;
    if (!isOffDay && !noSchedule) {
      // Shift efektif WAJIB menghormati BackupAssignment.shiftNumber. Tanpa ini,
      // staff yang merangkap posisi dengan shift 2 tetap tampil Shift 1 di
      // dashboard padahal jadwal (rotationService.getMySchedule) menampilkan Shift 2.
      const resolved = await this.resolveEffectiveShift(userId, todayWITAStr);
      shift = resolved.shift ?? record?.user?.shift ?? null;
    }

    const response = {
      id: record?.id || null,
      userId,
      date: toWITADateString(now),
      clockIn: record?.clockIn || null,
      clockOut: record?.clockOut || null,
      status: record ? formatStatus(record.status) : null,
      clockInByAdmin: record?.source === 'ADMIN' || record?.createdByAdminId != null || record?.clockInLocation === 'Manual oleh admin',
      shift: shift,
      canClockIn: !record && !isOffDay && !noSchedule,
      canClockOut: !!(record && !record.clockOut),
      isOffDay,
      noSchedule,
      isBackup: !!backupToday,
      // Position name the backup user is covering, e.g. "Kasir" or "Barista"
      backupPositionName,
      schedule: shift,
    };

    return response;
  }

  /**
   * Get attendance history for user
   */
  async getHistory(userId, options) {
    const result = await attendanceRepository.getUserHistory(userId, options);

    // Format records for API response
    // PENTING: tampilkan tanggal sesuai WITA (UTC+8), bukan UTC.
    // Record lama menyimpan date sebagai UTC-midnight dari tanggal WITA
    // (mis. 2026-08-31T16:00Z = 1 Sep 00:00 WITA) — jika diformat UTC akan
    // tampil sebagai hari sebelumnya di riwayat staff.
    const formattedRecords = result.records.map((record) => {
      return {
        id: record.id,
        date: toWITADateString(record.date),
        clockIn: record.clockIn.toISOString(),
        clockOut: record.clockOut ? record.clockOut.toISOString() : null,
        status: formatStatus(record.status),
        totalHours: record.clockOut
          ? calculateTotalHours(record.clockIn, record.clockOut)
          : null,
        lateMinutes: record.lateMinutes || 0,
        notes: record.notes || null,
        // Dipakai AttendanceSourceBadge di halaman Riwayat Absensi. Rumusnya
        // sama dengan `clockInByAdmin` di getToday supaya record lama
        // (sebelum kolom `source` ada) tetap terdeteksi.
        source: record.source,
        recordedByAdmin: record.source === 'ADMIN' || record.createdByAdminId != null,
      };
    });

    return {
      records: formattedRecords,
      pagination: result.pagination,
      summary: result.summary,
    };
  }

  /**
   * Get specific attendance record
   */
  async getById(id, requestingUserId, requestingUserRole) {
    const record = await attendanceRepository.findById(id);

    if (!record) {
      throw ErrorCodes.ATTENDANCE_ERRORS.ATTENDANCE_NOT_FOUND;
    }

    // Employees can only see their own records
    if (requestingUserRole === 'EMPLOYEE' && record.userId !== requestingUserId) {
      throw ErrorCodes.AUTH_ERRORS.FORBIDDEN;
    }

    // Format for API response
    return {
      id: record.id,
      userId: record.userId,
      user: record.user,
      date: toWITADateString(record.date),
      clockIn: record.clockIn.toISOString(),
      clockOut: record.clockOut ? record.clockOut.toISOString() : null,
      clockInLocation: record.clockInLocation,
      clockOutLocation: record.clockOutLocation,
      status: formatStatus(record.status),
      notes: record.notes,
      totalHours: record.clockOut
        ? calculateTotalHours(record.clockIn, record.clockOut)
        : null,
    };
  }

  /**
   * Admin: Update attendance record
   */
  async updateAdmin(id, updates, adminId = null) {
    const record = await attendanceRepository.findById(id);

    if (!record) {
      throw ErrorCodes.ATTENDANCE_ERRORS.ATTENDANCE_NOT_FOUND;
    }

    // ── Pindah tanggal ────────────────────────────────────────────────────
    const { date: requestedDate, ...otherUpdates } = updates;
    const previousDate = toWITADateString(record.date);
    const targetDate = requestedDate || previousDate;
    const moved = targetDate !== previousDate;
    updates = otherUpdates;
    if (moved) updates = await this._prepareDateMove(record, updates, previousDate, targetDate);

    // `clockOut: null` = admin membatalkan jam pulang (pegawai salah tekan
    // pulang). Tanpa alur ini, mengosongkan input tidak mengubah apa pun dan
    // tombol "Pulang" pegawai tetap mati karena `canClockOut` = !record.clockOut.
    const clearingClockOut = updates.clockOut === null;
    if (clearingClockOut && !record.clockOut) {
      // Tidak ada jam pulang yang perlu dibatalkan — abaikan field ini.
      updates = { ...updates };
      delete updates.clockOut;
    }
    const cancelClockOut = clearingClockOut && !!record.clockOut;

    // Validate updates: ensure clockOut is always after clockIn
    const effectiveClockIn = updates.clockIn || record.clockIn;
    const effectiveClockOut = cancelClockOut ? null : (updates.clockOut || record.clockOut);

    if (effectiveClockIn && effectiveClockOut) {
      const clockInTime = new Date(effectiveClockIn);
      const clockOutTime = new Date(effectiveClockOut);

      if (clockOutTime < clockInTime) {
        const clockInDate = clockInTime.toISOString().split('T')[0];
        const clockOutDate = clockOutTime.toISOString().split('T')[0];

        // Allow cross-midnight if dates are different
        if (clockInDate === clockOutDate) {
          const error = new Error('Jam keluar harus setelah jam masuk');
          error.statusCode = 400;
          error.code = 'VALIDATION_ERROR';
          error.isOperational = true;
          throw error;
        }
      }
    }

    // Parse status to DB enum if provided
    let status = updates.status ? parseStatus(updates.status) : undefined;

    // ── Pembatalan jam pulang ─────────────────────────────────────────────
    // HALF_DAY / ABSENT umumnya hasil klasifikasi durasi saat clock-out. Bila
    // jam pulang dibatalkan dan admin tidak memilih status lain (form edit
    // selalu mengirim status lama), status dikembalikan dari jam masuk:
    // PRESENT atau LATE terhadap shift efektif hari itu.
    let cancelExtras = {};
    if (cancelClockOut) {
      const currentStatus = record.status;
      const adminKeptStatus = status === undefined || status === currentStatus;
      if (adminKeptStatus && (currentStatus === 'HALF_DAY' || currentStatus === 'ABSENT')) {
        const attConfig = await getAttendanceConfig(prisma);
        const { shift } = await this.resolveEffectiveShift(record.userId, targetDate);
        if (shift) {
          attConfig.workStartTime = shift.startTime;
          attConfig.workEndTime = shift.endTime;
        }
        status = calculateAttendanceStatus(new Date(effectiveClockIn), attConfig).status;
      }

      const baseNotes = updates.notes !== undefined ? updates.notes : record.notes;
      cancelExtras = {
        clockOut: null,
        clockOutLocation: null,
        clockOutPhoto: null,
        clockOutIp: null,
        notes: appendNote(stripClockOutClassificationNote(baseNotes), CLOCK_OUT_CANCELLED_NOTE),
      };
    }

    // Pindah tanggal: jam masuk yang sama bisa telat atau tidak, tergantung
    // shift di tanggal baru. Status yang sengaja diganti admin tetap dihormati.
    if (moved && ['PRESENT', 'LATE'].includes(record.status) && (status === undefined || status === record.status)) {
      const { shift } = await this.resolveEffectiveShift(record.userId, targetDate);
      if (shift) {
        const attConfig = await getAttendanceConfig(prisma);
        attConfig.workStartTime = shift.startTime;
        attConfig.workEndTime = shift.endTime;
        status = calculateAttendanceStatus(new Date(effectiveClockIn), attConfig).status;
      }
    }

    // ── Hitung ulang menit telat bila jam masuk / status ikut diubah ──────
    // Tanpa langkah ini, `lateMinutes` tetap menyimpan angka lama hasil
    // perhitungan shift yang salah (mis. staff shift 2 pernah dinilai terhadap
    // jam Shift 1 sehingga tercatat "telat 168 menit"), padahal statusnya sudah
    // admin betulkan jadi PRESENT. Akibatnya rekap melaporkan total telat
    // puluhan jam dari record yang sebenarnya tidak telat.
    let recomputedLateMinutes;
    if (updates.clockIn !== undefined || status !== undefined) {
      const finalStatus = status ?? record.status;
      if (finalStatus !== 'LATE') {
        // Tidak berstatus telat -> menit telat wajib nol.
        recomputedLateMinutes = 0;
      } else {
        const attConfig = await getAttendanceConfig(prisma);
        const { shift } = await this.resolveEffectiveShift(record.userId, targetDate);
        if (shift) {
          attConfig.workStartTime = shift.startTime;
          attConfig.workEndTime = shift.endTime;
        }
        recomputedLateMinutes = calculateAttendanceStatus(new Date(effectiveClockIn), attConfig).lateMinutes;
      }
    }

    const updateData = {
      ...updates,
      ...(moved && { date: new Date(`${targetDate}T00:00:00+08:00`) }),
      ...cancelExtras,
      ...(status && { status }),
      ...(recomputedLateMinutes !== undefined && { lateMinutes: recomputedLateMinutes }),
    };
    const updatedRecord = await attendanceRepository.update(id, updateData);

    // Audit trail: log admin edit. Jam pulang lama ikut tercatat di `before`,
    // jadi pembatalan jam pulang tetap bisa ditelusuri.
    // Pindah tanggal dicatat sebagai teks ringkas: kolom `details` hanya
    // VARCHAR(191), sedangkan JSON before/after dengan tanggal melebihi itu.
    const witaTime = (d) => (d ? toWITA(d).toISOString().slice(0, 16).replace('T', ' ') : '-');
    await auditService.logAttendanceUpdate(adminId, id, moved ? [
      `Pindah tanggal ${previousDate} → ${targetDate}`,
      `masuk ${witaTime(record.clockIn)} → ${witaTime(updatedRecord.clockIn)}`,
      `pulang ${witaTime(record.clockOut)} → ${witaTime(updatedRecord.clockOut)}`,
      `status ${record.status} → ${updatedRecord.status}`,
    ].join(' | ') : {
      before: { clockIn: record.clockIn, clockOut: record.clockOut, status: record.status, lateMinutes: record.lateMinutes },
      after: cancelClockOut
        ? { ...updates, clockOut: null, status: updateData.status ?? record.status, lateMinutes: updateData.lateMinutes, clockOutCancelled: true }
        : updates,
    });

    return {
      id: updatedRecord.id,
      userId: updatedRecord.userId,
      date: toWITADateString(updatedRecord.date),
      clockIn: updatedRecord.clockIn.toISOString(),
      clockOut: updatedRecord.clockOut ? updatedRecord.clockOut.toISOString() : null,
      status: formatStatus(updatedRecord.status),
      notes: updatedRecord.notes,
    };
  }

  /**
   * Validasi pindah tanggal absensi dan geser jam yang tidak dikirim pemanggil.
   * Foto, lokasi, dan IP tidak disentuh.
   */
  async _prepareDateMove(record, updates, previousDate, targetDate) {
    const target = new Date(`${targetDate}T00:00:00Z`);
    if (Number.isNaN(target.getTime()) || target.toISOString().slice(0, 10) !== targetDate) {
      throw new AppError('Tanggal absensi tidak valid', 400, 'VALIDATION_ERROR');
    }
    if (targetDate > toWITADateString(new Date())) {
      throw new AppError('Tanggal absensi tidak boleh melewati hari ini', 400, 'VALIDATION_ERROR');
    }

    const existing = await attendanceRepository.findByUserIdAndDate(record.userId, targetDate);
    if (existing && existing.id !== record.id) {
      throw new AppError(
        `Pegawai ini sudah punya absensi pada tanggal ${targetDate}. Hapus atau edit data itu dulu.`,
        409,
        'DUPLICATE_ATTENDANCE',
      );
    }

    const shiftMs = target - new Date(`${previousDate}T00:00:00Z`);
    const next = { ...updates };
    if (next.clockIn === undefined) next.clockIn = new Date(record.clockIn.getTime() + shiftMs);
    if (next.clockOut === undefined && record.clockOut) next.clockOut = new Date(record.clockOut.getTime() + shiftMs);

    if (toWITADateString(new Date(next.clockIn)) !== targetDate) {
      throw new AppError('Tanggal pada Jam Masuk harus sama dengan tanggal absensi', 400, 'VALIDATION_ERROR');
    }
    return next;
  }

  /**
   * Admin: Isi jam pulang untuk record yang lupa clock-out.
   *
   * Jam pulang = akhir shift efektif hari itu + 1 jam
   * (Shift 1 08:15-20:00 -> 21:00, Shift 2 11:00-22:30 -> 23:30).
   * Status clock-in TIDAK diubah dan jatah libur TIDAK dipotong — lupa clock-out
   * bukan bukti pulang lebih awal. Admin masih bisa mengubah status manual bila
   * pegawai memang pulang lebih awal (lewat edit absensi / pulang sakit).
   *
   * Selalu jalankan dengan dryRun: true dulu untuk melihat dampaknya.
   *
   * @param {Object} params - { from, to, userId, dryRun }
   *   from/to = tanggal WITA "YYYY-MM-DD" inklusif. Default: awal bulan s/d kemarin.
   * @param {Number} adminId
   */
  async fillMissingClockOut({ from, to, userId, dryRun = true } = {}, adminId) {
    const nowWITA = toWITA(new Date());
    const todayStr = nowWITA.toISOString().slice(0, 10);

    // Default rentang: awal bulan ini s/d kemarin (hari ini shiftnya bisa masih jalan)
    const monthStartStr = `${todayStr.slice(0, 7)}-01`;
    const yesterdayWITA = new Date(nowWITA);
    yesterdayWITA.setUTCDate(yesterdayWITA.getUTCDate() - 1);
    const defaultTo = yesterdayWITA.toISOString().slice(0, 10);

    const fromStr = from || monthStartStr;
    const toStr = to || defaultTo;

    const rangeStart = new Date(`${fromStr}T00:00:00+08:00`);
    const rangeEnd = new Date(`${toStr}T23:59:59+08:00`);

    if (rangeEnd < rangeStart) {
      const error = new Error('Tanggal akhir harus setelah tanggal awal.');
      error.statusCode = 400;
      error.isOperational = true;
      throw error;
    }

    const dangling = await prisma.attendance.findMany({
      where: {
        clockOut: null,
        date: { gte: rangeStart, lte: rangeEnd },
        ...(userId ? { userId: parseInt(userId) } : {}),
      },
      include: { user: { select: { id: true, fullName: true } } },
      orderBy: [{ date: 'asc' }, { userId: 'asc' }],
    });

    const results = [];

    for (const record of dangling) {
      const dateStr = toWITADateString(record.date);
      const { shift, source } = await this.resolveEffectiveShift(record.userId, dateStr);

      if (!shift) {
        results.push({
          id: record.id,
          userId: record.userId,
          name: record.user?.fullName || null,
          date: dateStr,
          action: 'SKIPPED',
          reason: 'tidak ada acuan shift (backup/swap/jadwal/default)',
        });
        continue;
      }

      // Jam pulang otomatis = akhir shift + 1 jam
      const shiftEnd = getShiftEndInstant(dateStr, shift.startTime, shift.endTime);
      const autoClockOut = new Date(shiftEnd.getTime() + 60 * 60 * 1000);

      if (autoClockOut <= record.clockIn) {
        results.push({
          id: record.id,
          userId: record.userId,
          name: record.user?.fullName || null,
          date: dateStr,
          action: 'SKIPPED',
          reason: 'jam pulang otomatis jatuh sebelum jam masuk — periksa manual',
        });
        continue;
      }

      const workedMinutes = Math.round((autoClockOut.getTime() - record.clockIn.getTime()) / 60000);
      const autoTimeLabel = toWITA(autoClockOut).toISOString().slice(11, 16);

      // Per des-2026: lupa clock-out TIDAK memotong jatah libur, walau durasi
      // otomatis (shift + 1 jam) terlihat kurang dari shift penuh. Status clock-in
      // dipertahankan; admin masih bisa mengubahnya manual bila pulang lebih awal.
      const note = `[Jam pulang diisi admin (lupa clock-out): shift ${shift.startTime}-${shift.endTime}${source ? `, ${source}` : ''} berakhir + 1 jam (${autoTimeLabel}) — status tidak berubah, jatah libur aman]`;

      if (!dryRun) {
        await attendanceRepository.update(record.id, {
          clockOut: autoClockOut,
          status: record.status,
          notes: appendNote(record.notes, note),
        });
        await auditService.logAutoClockout(record.id, record.userId, autoClockOut);
      }

      results.push({
        id: record.id,
        userId: record.userId,
        name: record.user?.fullName || null,
        date: dateStr,
        action: 'JAM PULANG DIISI',
        clockIn: toWITA(record.clockIn).toISOString().slice(11, 16),
        clockOut: autoTimeLabel,
        shift: `${shift.startTime}-${shift.endTime}`,
        shiftSource: source,
        workedMinutes,
        workedLabel: formatDurationMinutes(workedMinutes),
        previousStatus: record.status,
        newStatus: record.status,
        reason: 'status tidak berubah — jatah libur aman',
      });
    }

    const applied = results.filter((r) => r.action !== 'SKIPPED');

    return {
      dryRun,
      from: fromStr,
      to: toStr,
      found: dangling.length,
      updated: dryRun ? 0 : applied.length,
      filled: applied.length,
      fullDay: applied.length,
      cutDays: 0,
      skipped: results.length - applied.length,
      records: results,
      message: dryRun
        ? `Pratinjau: ${dangling.length} record tanpa jam pulang, ${applied.length} akan diisi jam pulang tanpa memotong jatah libur.`
        : `Selesai: ${applied.length} record diisi jam pulangnya, status tidak berubah (jatah libur aman).`,
    };
  }

  /**
   * Admin: Catat pegawai pulang cepat karena sakit & opsi kompensasi libur
   */
  async processSickEarlyLeave(data, adminId) {
    const { userId, date, clockOut, reason, convertOffDayDate } = data;

    // Tengah malam WITA, format kolom Attendance.date untuk record baru.
    const startDate = new Date(`${date}T00:00:00+08:00`);

    // 1. Cari record Attendance hari tersebut.
    // Hanya batas WITA. Batas `Z` (00:00Z-23:59Z) ikut menangkap record hari
    // BERIKUTNYA (disimpan `${date}T16:00Z`), sehingga pulang sakit bisa
    // menimpa absensi tanggal yang salah.
    let record = await prisma.attendance.findFirst({
      where: {
        userId: parseInt(userId),
        date: witaDayBounds(date),
      },
    });

    const clockOutDate = clockOut ? new Date(clockOut) : new Date();

    // Ambang setengah hari = setengah durasi shift efektif hari itu
    // (bukan lagi angka tetap 240 menit). Shift 1 08:15-20:00 -> 352 menit,
    // Shift 2 11:00-22:30 -> 345 menit.
    const { shift: sickShift, source: sickShiftSource } = await this.resolveEffectiveShift(parseInt(userId), date);
    const halfThresholdMinutes = sickShift
      ? getHalfDayThresholdMinutes(sickShift.startTime, sickShift.endTime)
      : 240; // fallback bila tidak ada acuan shift sama sekali

    // Hitung apakah pegawai sudah bekerja minimal setengah durasi shift
    let finalStatus = 'PRESENT';
    if (record && record.clockIn) {
      const workDurationMinutes = (clockOutDate.getTime() - new Date(record.clockIn).getTime()) / (1000 * 60);
      if (workDurationMinutes < halfThresholdMinutes) {
        finalStatus = 'HALF_DAY';
      }
    } else {
      // Belum ada clock-in sama sekali saat admin input pulang sakit
      finalStatus = 'HALF_DAY';
    }

    const shiftLabel = sickShift ? `${sickShift.startTime}-${sickShift.endTime}${sickShiftSource ? `, ${sickShiftSource}` : ''}` : 'tanpa acuan shift';
    const statusLabel = finalStatus === 'HALF_DAY'
      ? `SETENGAH HARI - kurang dari ${formatDurationMinutes(halfThresholdMinutes)} dari shift ${shiftLabel} - potong jatah libur 1 hari`
      : 'HADIR FULL';
    const noteText = `[PULANG SAKIT - ${statusLabel}] ${reason || 'Izin pulang awal karena sakit'}`;

    if (record) {
      // Update record absensi yang sudah ada
      record = await attendanceRepository.update(record.id, {
        clockOut: clockOutDate,
        status: finalStatus,
        notes: record.notes ? `${record.notes} | ${noteText}` : noteText,
      });
    } else {
      // Jika pegawai belum absen sama sekali hari ini, buat record baru setengah hari
      record = await prisma.attendance.create({
        data: {
          userId: parseInt(userId),
          date: startDate,
          clockIn: new Date(`${date}T08:00:00+08:00`),
          clockOut: clockOutDate,
          status: finalStatus,
          notes: noteText,
        },
      });
    }

    // Update atau buat UserSchedule tanggal izin pulang sakit agar ada keterangan SAKIT di jadwal
    const sickDateStart = new Date(`${date}T00:00:00.000Z`);
    const sickDateEnd = new Date(`${date}T23:59:59.999Z`);
    const todaySchedule = await prisma.userSchedule.findFirst({
      where: {
        userId: parseInt(userId),
        date: { gte: sickDateStart, lte: sickDateEnd },
      },
    });
    if (todaySchedule) {
      await prisma.userSchedule.update({
        where: { id: todaySchedule.id },
        data: {
          temporaryDepartment: `PULANG SAKIT (${statusLabel})`,
        },
      });
    } else {
      await prisma.userSchedule.create({
        data: {
          userId: parseInt(userId),
          date: sickDateStart,
          temporaryDepartment: `PULANG SAKIT (${statusLabel})`,
          isManualOverride: true,
        },
      });
    }

    let convertedSchedule = null;

    // 2. Jika admin memilih tanggal libur untuk dikompensasi (dijadikan hari kerja)
    if (convertOffDayDate) {
      const compDateStart = new Date(`${convertOffDayDate}T00:00:00.000Z`);
      const compDateEnd = new Date(`${convertOffDayDate}T23:59:59.999Z`);

      const existingSchedule = await prisma.userSchedule.findFirst({
        where: {
          userId: parseInt(userId),
          date: { gte: compDateStart, lte: compDateEnd },
        },
      });

      if (existingSchedule) {
        convertedSchedule = await prisma.userSchedule.update({
          where: { id: existingSchedule.id },
          data: {
            isOffDay: false,
            isManualOverride: true,
            temporaryDepartment: `KOMPENSASI SAKIT (${date})`,
          },
        });
      } else {
        // Tidak ada UserSchedule existing — buat baru.
        // Coba ambil shiftId dari WeeklySchedule minggu ini agar shift terisi.
        let compShiftId = null;
        try {
          const compMonday = (() => {
            const d = new Date(compDateStart);
            const day = d.getUTCDay();
            const diff = (day === 0 ? -6 : 1 - day);
            d.setUTCDate(d.getUTCDate() + diff);
            d.setUTCHours(0, 0, 0, 0);
            return d;
          })();
          const ws = await prisma.weeklySchedule.findFirst({
            where: { userId: parseInt(userId), weekStart: compMonday },
            select: { shiftNumber: true },
          });
          if (ws?.shiftNumber) {
            // Petakan lewat nama, bukan posisi array (lihat catatan di
            // resolveEffectiveShift: id shift di produksi 1, 3, 5 — tidak rapat).
            const shiftMap = await loadShiftMapByNumber();
            const entry = shiftMap.get(ws.shiftNumber);
            if (entry) compShiftId = entry.id;
          }
        } catch (_) { /* tidak kritis, lanjut tanpa shiftId */ }

        convertedSchedule = await prisma.userSchedule.create({
          data: {
            userId: parseInt(userId),
            date: compDateStart,
            isOffDay: false,
            isManualOverride: true,
            temporaryDepartment: `KOMPENSASI SAKIT (${date})`,
            ...(compShiftId ? { shiftId: compShiftId } : {}),
          },
        });
      }

      // Hapus ManualOffDay untuk tanggal kompensasi agar sumber libur union
      // (getMySchedule/syncSchedulesForUserDates) tidak lagi menandai hari
      // tersebut sebagai libur setelah dijadikan hari kerja pengganti.
      await prisma.manualOffDay.deleteMany({
        where: {
          userId: parseInt(userId),
          date: { gte: compDateStart, lte: new Date(`${convertOffDayDate}T23:59:59.999Z`) },
        },
      });

      // Kirim notifikasi ke pegawai tentang kompensasi libur
      const notificationService = require('./notificationService');
      await notificationService.create(
        parseInt(userId),
        'Penyesuaian Jadwal Libur',
        `Jadwal libur Anda pada ${convertOffDayDate} diubah menjadi HARI KERJA sebagai kompensasi izin pulang sakit (${date}).`,
        'SCHEDULE_CHANGE'
      );
    }

    // 3. Log Audit
    await auditService.log({
      userId: adminId,
      action: 'SICK_EARLY_LEAVE',
      entityType: 'ATTENDANCE',
      entityId: record.id,
      details: {
        userId,
        date,
        clockOut: clockOutDate,
        reason,
        convertOffDayDate: convertOffDayDate || null,
      },
    });

    return {
      attendance: record,
      convertedSchedule,
      isHalfDay: finalStatus === 'HALF_DAY',
      status: finalStatus,
      message: `Absensi diset Pulang Sakit (${statusLabel}).${
        convertOffDayDate
          ? ` Hari libur ${convertOffDayDate} berhasil diubah menjadi hari kerja (Kompensasi Sakit ${date}).`
          : ''
      }`,
    };
  }

  /**
   * Admin: Get all attendance records with filters
   */
  async getAll(options) {
    const result = await attendanceRepository.findAll(options);

    // Format records — replace Base64 photos with API endpoint URLs to avoid large payloads
    const apiBase = process.env.API_BASE_URL || '';
    const formattedRecords = result.records.map((record) => ({
      id: record.id,
      user: record.user,
      date: toWITADateString(record.date),
      clockIn: record.clockIn.toISOString(),
      clockOut: record.clockOut ? record.clockOut.toISOString() : null,
      clockInPhoto: record.clockInPhoto ? `${apiBase}/api/v1/attendance/photo/${record.id}/in` : null,
      clockOutPhoto: record.clockOutPhoto ? `${apiBase}/api/v1/attendance/photo/${record.id}/out` : null,
      status: formatStatus(record.status),
      totalHours: record.clockOut
        ? calculateTotalHours(record.clockIn, record.clockOut)
        : null,
    }));

    return {
      records: formattedRecords,
      pagination: result.pagination,
    };
  }

  /**
   * Admin: Get daily summary
   */
  async getDailySummary(date) {
    // Default "hari ini" WITA, bukan zona waktu server.
    const queryDate = date || toWITADateString(new Date());

    const result = await attendanceRepository.getDailySummary(queryDate);

    // Format summary
    const formattedSummary = {
      totalEmployees: result.summary.totalEmployees,
      present: result.summary.present,
      late: result.summary.late,
      absent: result.summary.absent,
      halfDay: result.summary.halfDay,
      notClockedIn: result.summary.notClockedIn,
    };

    // Format records
    const formattedRecords = result.records.map((record) => ({
      user: record.user,
      date: result.date, // Add date from summary result to each record
      clockIn: record.clockIn.toISOString(),
      clockOut: record.clockOut ? record.clockOut.toISOString() : null,
      status: formatStatus(record.status),
      totalHours: record.clockOut
        ? calculateTotalHours(record.clockIn, record.clockOut)
        : null,
    }));

    return {
      date: result.date,
      summary: formattedSummary,
      records: formattedRecords,
    };
  }

  /**
   * Admin: Get monthly report
   */
  async getMonthlyReport(options) {
    const { userId, month } = options;

    // If no userId, return monthly summary for all users (like daily report but for month)
    if (!userId) {
      const [year, monthNum] = month.split('-').map(Number);
      const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
      const startDate = `${month}-01`;
      const endDate = `${month}-${String(lastDay).padStart(2, '0')}`;

      const result = await this.getAll({
        startDate,
        endDate,
        limit: 1000,
      });

      // Transform to match report format
      return {
        month,
        summary: {
          totalWorkingDays: result.records.length,
          // Group other stats if needed
        },
        records: result.records, // Use records array which includes user info
        dailyBreakdown: [] // Empty because we use records for admin view
      };
    }

    const report = await attendanceRepository.getMonthlyReport(userId, month);

    return report;
  }

  /**
   * Export attendance data as CSV.
   *
   * Dipakai bersama oleh halaman Laporan (lama) dan Rekap Absensi (baru).
   * `startDate`/`endDate` WAJIB ikut — kalau tidak, repository memakai rentang
   * default dan CSV berisi data yang salah. Nama file diamankan dari `undefined`
   * supaya tidak menghasilkan `attendance_undefined_to_undefined.csv`.
   */
  async exportToCsv(options = {}) {
    const { startDate, endDate } = options;

    const result = await attendanceRepository.findAll({
      ...options,
      limit: 10000, // Higher limit for export
    });

    // Kolom disengaja sama persis dengan header lama (urutan & nama) supaya
    // berkas yang sudah diolah tim lain tidak rusak.
    const headers = ['Date', 'Employee ID', 'Full Name', 'Clock In', 'Clock Out', 'Status', 'Total Hours', 'Location Map', 'Photo Evidence'];

    const rows = result.records.map((record) => {
      let mapLink = '';
      if (record.clockInLocation) {
        const [lat, lng] = record.clockInLocation.split(', ');
        mapLink = `https://www.google.com/maps?q=${lat},${lng}`;
      }

      const photoLink = record.clockInPhoto || '';

      return [
        record.date.toISOString().split('T')[0],
        record.user.employeeId || '',
        record.user.fullName,
        record.clockIn ? record.clockIn.toTimeString().slice(0, 5) : '',
        record.clockOut ? record.clockOut.toTimeString().slice(0, 5) : '',
        formatStatus(record.status),
        record.clockOut ? calculateTotalHours(record.clockIn, record.clockOut) : '',
        mapLink,
        photoLink
      ];
    });

    const csvContent = [
      headers.join(','),
      ...rows.map((row) => row.map((cell) => `"${cell}"`).join(',')),
    ].join('\n');

    return {
      content: csvContent,
      filename: `attendance_${startDate || 'awal'}_to_${endDate || 'akhir'}.csv`,
    };
  }

  /**
   * Admin: Rekap absensi SELURUH pegawai untuk periode bebas (fleksibel).
   *
   * Menjawab pertanyaan: "dalam rentang tanggal ini, tiap pegawai masuk berapa
   * hari, telat berapa kali, total jam berapa, dan hari mana yang ramai/sepi?"
   *
   * Satu query rentang + satu kali agregasi di memori, jadi angka tabel
   * per-pegawai, tabel per-hari, dan kartu ringkasan MUSTAHIL berbeda satu sama
   * lain (semuanya dihitung dari `records` yang sama) — sama seperti pola
   * `getJobdeskSummary` di scheduleService.
   *
   * @param {Object} options
   * @param {String} [options.start] - "YYYY-MM-DD" (awal rentang)
   * @param {String} [options.end]   - "YYYY-MM-DD" (akhir rentang, inklusif)
   * @param {String} [options.month] - "YYYY-MM" (preset bulan penuh)
   * @param {String} [options.date]  - "YYYY-MM-DD" (preset satu hari)
   * @param {Number} [options.userId]     - batasi ke satu pegawai
   * @param {String} [options.department] - batasi ke satu departemen
   */
  async getRecap(options = {}) {
    const { userId, department } = options;
    const period = getPeriodRange(options); // melempar 400 kalau rentang ngawur

    const userIdNum = userId ? Number(userId) : null;
    const dept = department ? String(department).trim() : null;
    // Estimasi gaji hanya dihitung saat diminta — daftar pegawai 500 orang tidak
    // perlu membawa tarif per jam kalau admin hanya melihat rekap kehadiran.
    const includeSalary = options.includeSalary === true || options.includeSalary === 'true' || options.includeSalary === '1';

    const [users, records, leaves, holidays, shiftRows, graceCfg] = await Promise.all([
      prisma.user.findMany({
        // Pegawai aktif, ditambah pegawai nonaktif yang masih punya absensi di
        // rentang ini (mis. berhenti/digantikan di tengah bulan) supaya nama,
        // departemen, cuti, dan tarif gajinya tetap lengkap di rekap.
        where: {
          ...(userIdNum ? { id: userIdNum } : {
            OR: [
              { isActive: true },
              { attendances: { some: { date: { gte: period.startDate, lte: period.endDate } } } },
            ],
          }),
          ...(dept ? { department: dept } : {}),
        },
        select: {
          id: true, fullName: true, employeeId: true, department: true, isActive: true,
          // Tarif per jam hanya diambil saat estimasi gaji diminta.
          ...(includeSalary ? { hourlyRate: true } : {}),
        },
        orderBy: { fullName: 'asc' },
      }),
      prisma.attendance.findMany({
        where: {
          date: { gte: period.startDate, lte: period.endDate },
          ...(userIdNum ? { userId: userIdNum } : {}),
          ...(dept ? { user: { department: dept } } : {}),
        },
        select: { userId: true, date: true, clockIn: true, clockOut: true, status: true, lateMinutes: true },
        orderBy: { date: 'asc' },
      }),
      prisma.leave.findMany({
        where: {
          status: 'APPROVED',
          startDate: { lte: period.endDate },
          endDate: { gte: period.startDate },
          ...(userIdNum ? { userId: userIdNum } : {}),
        },
        select: { userId: true, startDate: true, endDate: true, type: true },
      }),
      prisma.publicHoliday.findMany({
        where: { date: { gte: period.startDate, lte: period.endDate } },
        select: { date: true, name: true },
        orderBy: { date: 'asc' },
      }),
      // Jam shift + toleransi telat ikut dikirim supaya UI bisa menjelaskan
      // "telat" terhadap acuan apa (mis. Shift 2 11:00 toleran sampai 11:15).
      prisma.shift.findMany({
        select: { id: true, name: true, startTime: true, endTime: true },
        orderBy: { id: 'asc' },
      }),
      prisma.systemConfig.findFirst({ where: { key: 'lateGraceMinutes' }, select: { value: true } }),
    ]);

    const STATUS_KEYS = ['PRESENT', 'LATE', 'HALF_DAY', 'ABSENT'];
    const emptyCounts = () => ({ present: 0, late: 0, halfDay: 0, absent: 0 });
    const bump = (target, status) => {
      if (status === 'PRESENT') target.present += 1;
      else if (status === 'LATE') target.late += 1;
      else if (status === 'HALF_DAY') target.halfDay += 1;
      else if (status === 'ABSENT') target.absent += 1;
      else if (status) target[status] = (target[status] || 0) + 1; // status tak dikenal tetap terhitung
    };

    // ── Siapkan baris per pegawai ─────────────────────────────────────────
    const perUser = new Map();
    for (const u of users) {
      perUser.set(u.id, {
        userId: u.id,
        fullName: u.fullName,
        employeeId: u.employeeId || '',
        department: u.department || '',
        isActive: u.isActive !== false,
        ...(includeSalary ? { hourlyRate: Number(u.hourlyRate) || 0 } : {}),
        ...emptyCounts(),
        totalRecords: 0,
        totalHours: 0,
        // `lateMinutes` = menit telat yang DIHITUNG (hanya record berstatus LATE).
        // `lateMinutesUncounted` = sisa menit telat di record yang statusnya
        // BUKAN LATE — data lama dari masa shift belum terbaca (lihat
        // resolveEffectiveShift) atau sisa edit admin yang tidak menghitung
        // ulang kolom ini. Tidak dijumlahkan ke "total telat", tapi dilaporkan
        // supaya admin tahu ada yang perlu dibersihkan.
        lateMinutes: 0,
        lateMinutesUncounted: 0,
        worstLate: null,
        daysWithoutClockOut: 0,
        onLeaveDays: 0,
        days: new Set(),
      });
    }

    // Pegawai yang punya absensi tapi tidak ikut query dasar (mis. sudah
    // dinonaktifkan) tetap dimunculkan supaya total rekap tidak "hilang".
    const ensureUser = (id) => {
      if (!perUser.has(id)) {
        perUser.set(id, {
          userId: id,
          fullName: `Pegawai #${id}`,
          employeeId: '',
          department: '',
          isActive: false,
          ...emptyCounts(),
          totalRecords: 0,
          totalHours: 0,
          lateMinutes: 0,
          lateMinutesUncounted: 0,
          worstLate: null,
          daysWithoutClockOut: 0,
          onLeaveDays: 0,
          days: new Set(),
        });
      }
      return perUser.get(id);
    };

    // ── Siapkan baris per hari (semua tanggal, termasuk yang kosong) ──────
    const daily = enumerateDateStrings(period.start, period.end).map((date) => ({
      date,
      ...emptyCounts(),
      total: 0,
      totalHours: 0,
      lateMinutes: 0,
      userIds: new Set(),
    }));
    const dailyMap = new Map(daily.map((d) => [d.date, d]));

    // Daftar record yang benar-benar telat — dipakai UI untuk rincian
    // "siapa telat kapan, jam masuk berapa, telat berapa menit".
    const lateRecords = [];

    // ── Satu kali jalan untuk semua agregat ───────────────────────────────
    for (const r of records) {
      const row = ensureUser(r.userId);
      const dayKey = toWITADateString(r.date);
      const hours = r.clockOut ? calculateTotalHours(r.clockIn, r.clockOut) : 0;
      const recLate = r.lateMinutes || 0;
      const isLateRecord = r.status === 'LATE';

      row.totalRecords += 1;
      row.totalHours += hours;
      if (isLateRecord) {
        row.lateMinutes += recLate;
        if (recLate > 0 && (!row.worstLate || recLate > row.worstLate.minutes)) {
          row.worstLate = { date: dayKey, minutes: recLate, clockIn: toWITA(r.clockIn).toISOString().slice(11, 16) };
        }
      } else if (recLate > 0) {
        row.lateMinutesUncounted += recLate;
      }
      if (recLate > 0) {
        lateRecords.push({
          userId: r.userId,
          fullName: row.fullName,
          department: row.department,
          date: dayKey,
          clockIn: toWITA(r.clockIn).toISOString().slice(11, 16),
          minutes: recLate,
          status: r.status,
          counted: isLateRecord,
        });
      }
      row.days.add(dayKey);
      if (!r.clockOut) row.daysWithoutClockOut += 1;
      bump(row, r.status);

      const day = dailyMap.get(dayKey);
      if (day) {
        day.total += 1;
        day.totalHours += hours;
        if (isLateRecord) day.lateMinutes += recLate;
        day.userIds.add(r.userId);
        bump(day, r.status);
      }
    }
    // Tanggal libur nasional -> Map untuk lookup O(1) waktu menyusun kalender.
    const holidayMap = new Map(holidays.map((h) => [toWITADateString(h.date), h.name || 'Libur Nasional']));

    // ── Baris per hari (semua tanggal, termasuk yang kosong) ──────────────
    // Dipakai untuk kalender/grafik harian; hari kosong tetap dikirim supaya
    // admin bisa lihat tanggal yang benar-benar tidak ada aktivitas.
    const dailyRows = daily.map((d) => ({
      date: d.date,
      total: d.total,
      uniqueStaff: d.userIds.size,
      present: d.present,
      late: d.late,
      halfDay: d.halfDay,
      absent: d.absent,
      totalHours: Math.round(d.totalHours * 100) / 100,
      lateMinutes: d.lateMinutes,
      isHoliday: holidayMap.has(d.date),
      holidayName: holidayMap.get(d.date) || null,
    }));

    // ── Cuti disetujui: ikut menentukan "hari kerja efektif" pegawai ──────
    for (const lv of leaves) {
      const row = perUser.get(lv.userId);
      if (!row) continue;
      if (!row._leaveDays) row._leaveDays = new Set();
      const from = Math.max(new Date(lv.startDate).getTime(), period.startDate.getTime());
      const to = Math.min(new Date(lv.endDate).getTime(), period.endDate.getTime());
      for (let d = from; d <= to; d += 86400000) {
        const key = toWITADateString(new Date(d));
        // Set, bukan counter: dua cuti yang tumpang tindih tidak dihitung dobel.
        if (!row._leaveDays.has(key)) {
          row._leaveDays.add(key);
          row.onLeaveDays += 1;
        }
      }
    }

    // ── Rapikan baris per pegawai (Set -> angka) ──────────────────────────
    const rows = [...perUser.values()].map((r) => {
      const presentDays = r.days.size;
      const effectiveWorkDays = presentDays + r.onLeaveDays;
      return {
        userId: r.userId,
        fullName: r.fullName,
        employeeId: r.employeeId,
        department: r.department,
        isActive: r.isActive,
        present: r.present,
        late: r.late,
        halfDay: r.halfDay,
        absent: r.absent,
        totalRecords: r.totalRecords,
        presentDays,
        onLeaveDays: r.onLeaveDays,
        daysWithoutClockOut: r.daysWithoutClockOut,
        totalHours: Math.round(r.totalHours * 100) / 100,
        lateMinutes: r.lateMinutes,
        lateMinutesUncounted: r.lateMinutesUncounted,
        worstLate: r.worstLate,
        avgHoursPerPresentDay: presentDays ? Math.round((r.totalHours / presentDays) * 100) / 100 : 0,
        attendanceRate: effectiveWorkDays ? Math.round((presentDays / effectiveWorkDays) * 1000) / 10 : null,
      };
    });

    // Urut paling rajin hadir; seri -> yang paling sedikit telat -> nama.
    rows.sort((a, b) => b.presentDays - a.presentDays
      || a.late - b.late
      || a.fullName.localeCompare(b.fullName));

    // Ringkasan dijumlah dari `rows` yang SAMA dengan yang dikirim ke UI.
    const totals = rows.reduce((acc, r) => {
      acc.present += r.present;
      acc.late += r.late;
      acc.halfDay += r.halfDay;
      acc.absent += r.absent;
      acc.totalRecords += r.totalRecords;
      acc.totalHours += r.totalHours;
      acc.lateMinutes += r.lateMinutes;
      acc.daysWithoutClockOut += r.daysWithoutClockOut;
      acc.onLeaveDays += r.onLeaveDays;
      return acc;
    }, { present: 0, late: 0, halfDay: 0, absent: 0, totalRecords: 0, totalHours: 0, lateMinutes: 0, daysWithoutClockOut: 0, onLeaveDays: 0 });

    // Seluruh baris ringkasan di bawah dijumlahkan dari `rows` — daftar yang
    // SAMA yang dikirim ke tabel UI. Jadi angka kartu dan tabel tidak mungkin
    // berbeda: kalau `late` (jumlah hari telat) 4, maka `totalLateMinutes`
    // adalah jumlah menit telat 4 record itu.
    const rowsLateMinutes = rows.reduce((s, r) => s + r.lateMinutes, 0);
    const rowsLateUncounted = rows.reduce((s, r) => s + r.lateMinutesUncounted, 0);
    const staffWithRecord = rows.filter((r) => r.totalRecords > 0).length;
    const staffWithoutRecord = rows.filter((r) => r.totalRecords === 0);
    const topLate = [...rows].sort((a, b) => b.late - a.late)[0] || null;
    const topHours = [...rows].sort((a, b) => b.totalHours - a.totalHours)[0] || null;

    // Nama terpanjang untuk `lateRecords` tidak dikirim lengkap — UI hanya
    // butuh daftar yang punya angka, bukan seluruh riwayat periode.

    const summary = {
      totalEmployees: rows.length,
      activeEmployees: rows.filter((r) => r.isActive).length,
      staffWithRecord,
      staffWithoutRecord: staffWithoutRecord.length,
      totalRecords: totals.totalRecords,
      present: totals.present,
      late: totals.late,
      halfDay: totals.halfDay,
      absent: totals.absent,
      onLeaveDays: totals.onLeaveDays,
      totalHours: Math.round(totals.totalHours * 100) / 100,
      // `lateMinutes` = menit telat yang dihitung; `lateCount` = jumlah
      // kejadiannya. Dikirim berpasangan supaya UI tidak lagi menampilkan
      // "telat 9,5 jam" tanpa konteks "dari berapa hari".
      totalLateMinutes: rowsLateMinutes,
      lateCount: totals.late,
      lateMinutesUncounted: rowsLateUncounted,
      avgLateMinutesPerLateDay: totals.late ? Math.round(rowsLateMinutes / totals.late) : 0,
      daysWithoutClockOut: totals.daysWithoutClockOut,
      avgHoursPerPresentDay: totals.present ? Math.round((totals.totalHours / totals.present) * 100) / 100 : 0,
      avgPresentDaysPerStaff: staffWithRecord ? Math.round((totals.present / staffWithRecord) * 10) / 10 : 0,
      activeDays: dailyRows.filter((d) => d.total > 0).length,
      emptyDays: dailyRows.filter((d) => d.total === 0).length,
      holidayCount: holidays.length,
      topLate: topLate && topLate.late > 0
        ? { userId: topLate.userId, fullName: topLate.fullName, count: topLate.late, minutes: topLate.lateMinutes }
        : null,
      topHours: topHours && topHours.totalHours > 0
        ? { userId: topHours.userId, fullName: topHours.fullName, hours: topHours.totalHours }
        : null,
      neverClockedIn: staffWithoutRecord.slice(0, 10).map((r) => ({ userId: r.userId, fullName: r.fullName })),
    };

    // ── Estimasi gaji (opt-in via `includeSalary`) ────────────────────────
    // Rumusnya SENGAJA sama dengan `/admin/reports/monthly`:
    //   estimatedSalary = total jam ber-clockOut × hourlyRate
    // dengan pembulatan ke rupiah penuh. Angka dari kedua halaman karena itu
    // harus identik — kalau tidak, salah satunya yang salah.
    if (includeSalary) {
      let totalPayroll = 0;
      let staffWithRate = 0;
      for (const r of rows) {
        const rate = Number(r.hourlyRate) || 0;
        r.estimatedSalary = Math.round(r.totalHours * rate);
        totalPayroll += r.estimatedSalary;
        if (rate > 0) staffWithRate += 1;
      }
      summary.totalEstimatedSalary = totalPayroll;
      summary.staffWithRate = staffWithRate;
      summary.payrollNote = 'Estimasi = total jam kerja (hanya record yang punya clock-out) × tarif per jam pegawai. Bukan slip gaji final.';
    }

    // Rincian telat: paling lama dulu, maksimal 50 baris. `counted: false`
    // berarti record itu berstatus bukan LATE sehingga menitnya TIDAK ikut
    // dijumlahkan ke kartu "Total telat" — data lama yang perlu dibersihkan,
    // bukan keterlambatan baru.
    const lateDetail = lateRecords
      .sort((a, b) => b.minutes - a.minutes || a.date.localeCompare(b.date))
      .slice(0, 50);

    return {
      period: {
        start: period.start,
        end: period.end,
        days: period.days,
        startDate: period.startDate,
        endDate: period.endDate,
      },
      filters: { userId: userIdNum, department: dept },
      // Acuan penilaian telat — supaya UI bisa menuliskan "Shift 2 (11:00–22:30),
      // toleran 15 menit" alih-alih hanya menampilkan angka menit tanpa konteks.
      shifts: shiftRows.map((s) => ({
        id: s.id,
        name: s.name,
        startTime: s.startTime,
        endTime: s.endTime,
      })),
      lateGraceMinutes: Number(graceCfg?.value ?? 15) || 15,
      summary,
      // Nilai mentah per pegawai. `hourlyRate` & `estimatedSalary` hanya ada
      // kalau `includeSalary=true` diminta pemanggil.
      employees: rows,
      daily: dailyRows,
      lateDetail,
      holidays: holidays.map((h) => ({ date: toWITADateString(h.date), name: h.name || 'Libur Nasional' })),
      departments: [...new Set(rows.map((r) => r.department).filter(Boolean))].sort(),
      staffOptions: users.map((u) => ({ userId: u.id, fullName: u.fullName, department: u.department || '' })),
    };
  }

  /**
   * Admin: Create attendance record manual untuk tanggal lampau
   * Input: userId, date (YYYY-MM-DD), clockIn (HH:mm), clockOut (HH:mm opsional), status, notes
   */
  async createManual(data, adminId = null) {
    const { userId, date, clockIn, clockOut, status, notes } = data;

    // Pastikan user ada
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      const error = new Error('Karyawan tidak ditemukan');
      error.statusCode = 404;
      error.code = 'USER_NOT_FOUND';
      error.isOperational = true;
      throw error;
    }

    // Bangun DateTime WITA dari date + waktu (simpan sebagai UTC di DB)
    // date = "2026-09-01", clockIn = "08:00" → 2026-09-01T08:00:00+08:00
    const clockInISO = new Date(`${date}T${clockIn}:00+08:00`);
    if (isNaN(clockInISO.getTime())) {
      const error = new Error('Format jam masuk tidak valid');
      error.statusCode = 400;
      error.code = 'VALIDATION_ERROR';
      error.isOperational = true;
      throw error;
    }

    let clockOutISO = null;
    if (clockOut && clockOut.trim() !== '') {
      clockOutISO = new Date(`${date}T${clockOut}:00+08:00`);
      if (isNaN(clockOutISO.getTime())) {
        const error = new Error('Format jam keluar tidak valid');
        error.statusCode = 400;
        error.code = 'VALIDATION_ERROR';
        error.isOperational = true;
        throw error;
      }
      // Izinkan lintas tengah malam (mis. shift malam), tapi cegah kalau hari sama dan keluar < masuk
      if (clockOutISO <= clockInISO) {
        // Coba anggap clock-out hari berikutnya
        clockOutISO = new Date(`${date}T${clockOut}:00+08:00`);
        clockOutISO.setDate(clockOutISO.getDate() + 1);
      }
    }

    // date kolom = WITA midnight disimpan sebagai UTC instant
    const dateUTC = new Date(`${date}T00:00:00+08:00`);

    // Cek duplikat: sudah ada record untuk userId + date ini?
    const existing = await prisma.attendance.findFirst({
      where: {
        userId,
        date: { gte: new Date(`${date}T00:00:00+08:00`), lte: new Date(`${date}T23:59:59+08:00`) },
      },
    });
    if (existing) {
      const error = new Error(`Absensi untuk karyawan ini pada tanggal ${date} sudah ada (ID: ${existing.id}). Edit data yang sudah ada.`);
      error.statusCode = 409;
      error.code = 'DUPLICATE_ATTENDANCE';
      error.isOperational = true;
      throw error;
    }

    // Status DB: sekaligus penentu apakah menit telat perlu dihitung.
    const dbStatus = status ? parseStatus(status) : 'PRESENT';

    // Menit telat dihitung terhadap shift EFEKTIF hari itu (backup/swap/jadwal/
    // default user), bukan terhadap jam default 08:00. Bila tidak ada acuan
    // shift sama sekali, biarkan 0 — lebih baik kosong daripada melaporkan
    // telat fiktif 3 jam untuk staff shift 2 yang masuk 11:00.
    let lateMinutes = 0;
    if (dbStatus === 'LATE') {
      const { shift } = await this.resolveEffectiveShift(userId, date);
      if (shift) {
        const attConfig = await getAttendanceConfig(prisma);
        attConfig.workStartTime = shift.startTime;
        attConfig.workEndTime = shift.endTime;
        lateMinutes = calculateAttendanceStatus(clockInISO, attConfig).lateMinutes;
      }
    }

    const record = await prisma.attendance.create({
      data: {
        userId,
        date: dateUTC,
        clockIn: clockInISO,
        clockOut: clockOutISO,
        status: dbStatus,
        lateMinutes,
        notes: notes || `Ditambahkan manual oleh admin (ID: ${adminId})`,
        clockInLocation: 'Manual oleh admin',
        clockOutLocation: clockOutISO ? 'Manual oleh admin' : null,
        source: 'ADMIN',
        createdByAdminId: adminId,
      },
    });

    // Audit trail
    await auditService.logAttendanceUpdate(adminId, record.id, {
      before: null,
      after: { userId, date, clockIn, clockOut, status: dbStatus },
      action: 'MANUAL_CREATE',
    });

    return {
      id: record.id,
      userId: record.userId,
      date: toWITADateString(record.date),
      clockIn: record.clockIn.toISOString(),
      clockOut: record.clockOut ? record.clockOut.toISOString() : null,
      status: formatStatus(record.status),
      notes: record.notes,
    };
  }

  /**
   * Admin: Delete attendance record
   */
  async deleteAttendance(id, adminId = null) {
    const record = await attendanceRepository.findById(id);

    if (!record) {
      throw ErrorCodes.ATTENDANCE_ERRORS.ATTENDANCE_NOT_FOUND;
    }

    await attendanceRepository.delete(id);

    // Audit trail: log admin delete
    await auditService.logAttendanceDelete(adminId, id, {
      userId: record.userId,
      date: record.date,
      clockIn: record.clockIn,
      clockOut: record.clockOut,
      status: record.status,
    });

    return true;
  }

  /**
   * Admin: Delete ALL attendance records (for testing/reset)
   */
  async deleteAllAttendance() {
    const result = await attendanceRepository.deleteAll();
    return { deleted: result.count };
  }
}


module.exports = new AttendanceService();
