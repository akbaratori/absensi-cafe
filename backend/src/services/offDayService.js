const prisma = require('../utils/database');
const { AppError, ErrorCodes } = require('../utils/AppError');
const notificationService = require('./notificationService');
const rotationService = require('./rotationService');
const { canTransition } = require('../utils/swapStateMachine');
const { checkEmployeeScheduleConflict } = require('../utils/conflictValidator');

class OffDayService {
  /**
   * Create an off-day swap request (Step 1: Requester submits)
   */
  async createRequest(requesterId, data) {
    const { targetUserId, offDate, workDate, reason } = data;
    // 'SOLO' = pindah hari libur mandiri tanpa rekan tujuan; lainnya (default) = 'PAIR'.
    const mode = data.mode === 'SOLO' ? 'SOLO' : 'PAIR';

    if (!offDate || !workDate) throw new Error('Tanggal libur dan tanggal kerja wajib diisi.');

    const offDateObj = new Date(offDate);
    offDateObj.setUTCHours(0, 0, 0, 0);
    const workDateObj = new Date(workDate);
    workDateObj.setUTCHours(0, 0, 0, 0);

    if (isNaN(offDateObj.getTime()) || isNaN(workDateObj.getTime())) {
      throw new Error('Format tanggal tidak valid.');
    }

    // Validate future dates
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    if (offDateObj < today || workDateObj < today) {
      throw new Error('Tidak dapat mengajukan tukar libur untuk tanggal yang sudah lewat.');
    }

    let targetId = null;
    let target = null;

    if (mode === 'SOLO') {
      // SOLO: tanpa rekan tujuan — pemohon memindahkan hari liburnya sendiri
      // (masuk kerja di offDate, libur di workDate). Hanya Admin yang menyetujui.
      if (targetUserId !== undefined && targetUserId !== null && targetUserId !== '') {
        throw new Error('Mode pindah libur mandiri tidak boleh memiliki rekan tujuan.');
      }
    } else {
      targetId = parseInt(targetUserId);
      if (isNaN(targetId)) throw new Error('ID karyawan tujuan tidak valid.');

      if (requesterId === targetId) {
        throw new Error('Tidak dapat bertukar dengan diri sendiri.');
      }

      // Verify target exists and is active
      target = await prisma.user.findUnique({
        where: { id: targetId },
        select: { id: true, fullName: true, isActive: true },
      });
      if (!target || !target.isActive) {
        throw new Error('Karyawan tujuan tidak tersedia.');
      }
    }

    // Dynamic fallback checking: try UserSchedule table first, if missing fallback to rotationService
    const isUserOffDayOnDate = async (userId, dateObj) => {
      const dbSched = await prisma.userSchedule.findUnique({
        where: { userId_date: { userId, date: dateObj } },
      });
      if (dbSched) return dbSched.isOffDay;

      // Fallback: Check generated rotation
      const isoStr = dateObj.toISOString().slice(0, 10);
      const offEntries = await rotationService.getAllOffDayEntries(dateObj, dateObj);
      return offEntries.some(o => o.userId === userId && o.date === isoStr);
    };

    await this._assertNoBackup([requesterId, targetId], [offDateObj, workDateObj]);

    const requesterIsOff = await isUserOffDayOnDate(requesterId, offDateObj);
    if (!requesterIsOff) {
      throw new Error(`Anda tidak memiliki jadwal libur pada ${offDateObj.toLocaleDateString('id-ID')}.`);
    }

    if (mode === 'SOLO') {
      // SOLO: workDate harus hari kerja pemohon — tidak ada validasi target sama sekali.
      const requesterIsOffOnWorkDate = await isUserOffDayOnDate(requesterId, workDateObj);
      if (requesterIsOffOnWorkDate) {
        throw new Error(`Anda tidak memiliki jadwal kerja pada ${workDateObj.toLocaleDateString('id-ID')}.`);
      }
    } else {
      const targetIsOffOnWorkDate = await isUserOffDayOnDate(targetId, workDateObj);
      if (!targetIsOffOnWorkDate) {
        throw new Error(`${target.fullName} tidak memiliki jadwal libur pada ${workDateObj.toLocaleDateString('id-ID')}.`);
      }

      const requesterIsOffOnWorkDate = await isUserOffDayOnDate(requesterId, workDateObj);
      if (requesterIsOffOnWorkDate) {
        throw new Error(`Anda tidak memiliki jadwal kerja pada ${workDateObj.toLocaleDateString('id-ID')}.`);
      }

      const targetIsOffOnOffDate = await isUserOffDayOnDate(targetId, offDateObj);
      if (targetIsOffOnOffDate) {
        throw new Error(`${target.fullName} tidak memiliki jadwal kerja pada ${offDateObj.toLocaleDateString('id-ID')}.`);
      }
    }

    // Run conflict validators (sebelum record dibuat)
    // Konteks 'OFF_DAY' — hanya pertukaran tukar LIBUR yang dianggap mengunci
    // tanggal. Tukar shift pada tanggal yang sama tidak lagi memblokir (dulu
    // memakai konteks default 'ALL', sehingga tanggal bekas tukar shift jadi
    // mustahil ditukar liburnya).
    const requesterOffConflict = await checkEmployeeScheduleConflict(requesterId, workDateObj, null, null, 'OFF_DAY');
    const requesterWorkConflict = await checkEmployeeScheduleConflict(requesterId, offDateObj, null, null, 'OFF_DAY');
    const targetOffConflict = mode === 'SOLO' ? { hasConflict: false, reason: null } : await checkEmployeeScheduleConflict(targetId, workDateObj, null, null, 'OFF_DAY');
    const targetWorkConflict = mode === 'SOLO' ? { hasConflict: false, reason: null } : await checkEmployeeScheduleConflict(targetId, offDateObj, null, null, 'OFF_DAY');

    const conflicts = [];
    if (requesterOffConflict.hasConflict) conflicts.push(`Pemohon (tanggal ${workDateObj.toLocaleDateString('id-ID')}): ${requesterOffConflict.reason}`);
    if (requesterWorkConflict.hasConflict) conflicts.push(`Pemohon (tanggal ${offDateObj.toLocaleDateString('id-ID')}): ${requesterWorkConflict.reason}`);
    if (targetOffConflict.hasConflict) conflicts.push(`Karyawan tujuan (tanggal ${workDateObj.toLocaleDateString('id-ID')}): ${targetOffConflict.reason}`);
    if (targetWorkConflict.hasConflict) conflicts.push(`Karyawan tujuan (tanggal ${offDateObj.toLocaleDateString('id-ID')}): ${targetWorkConflict.reason}`);

    if (conflicts.length > 0) {
      throw new Error(conflicts.join(' | '));
    }

    // Create with initial validation status
    const request = await prisma.offDayRequest.create({
      data: {
        userId: requesterId,
        targetUserId: targetId,
        offDate: offDateObj,
        workDate: workDateObj,
        reason: reason || null,
        mode,
        status: 'PENDING_VALIDATION',
      },
      include: {
        user: { select: { fullName: true } },
        target: { select: { fullName: true } },
      },
    });

    // System auto-validate — passing ID request agar tidak memicu self-conflict dengan record yang baru dibuat
    const validation = await this.systemValidate(request.id);

    const updated = await prisma.offDayRequest.findUnique({
      where: { id: request.id },
      include: {
        user: { select: { fullName: true } },
        target: { select: { fullName: true } },
      },
    });

    // Propagate rejection info ke caller agar controller bisa return 422
    if (validation?.rejected) {
      const err = new Error(validation.reason);
      err.requestData = updated;
      err.isBusinessRejection = true;
      throw err;
    }

    // Notify WA Group Laporan Absen on new request
    try {
      const axios = require('axios');
      const fmtOff = offDateObj.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
      const fmtWork = workDateObj.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
      let waMsg = mode === 'SOLO'
        ? `📆 *PENGAJUAN PINDAH LIBUR*\n\n`
        : `🔄 *PENGAJUAN TUKAR LIBUR*\n\n`;
      waMsg += `👤 *Pemohon:* ${updated.user.fullName}\n`;
      // SOLO tidak punya rekan tujuan — jangan dereference `updated.target` (null).
      if (mode === 'SOLO') {
        waMsg += `👤 *Tanpa Rekan:* Pindah hari libur mandiri\n`;
      } else {
        waMsg += `👥 *Ditukar Dengan:* ${updated.target.fullName}\n`;
      }
      waMsg += `🏖️ *Tanggal Libur Ditolak/Ditukar:* ${fmtOff}\n`;
      waMsg += `💼 *Tanggal Ganti Kerja:* ${fmtWork}\n`;
      if (reason) waMsg += `💬 *Alasan:* ${reason}\n`;
      waMsg += mode === 'SOLO'
        ? `\n⏳ *Status:* Menunggu persetujuan admin`
        : `\n⏳ *Status:* Menunggu tanggapan karyawan tujuan`;
      
      axios.post('http://127.0.0.1:3000/send', {
        chatId: '120363411684764754@g.us',
        message: waMsg
      }, { timeout: 5000 }).catch(() => {});
    } catch (e) {
      console.error('[OffDayService] Failed to send WA notification:', e.message);
    }

    return updated;
  }

  /**
   * System auto-validation (after creation)
   */
  async systemValidate(requestId) {
    const req = await prisma.offDayRequest.findUnique({
      where: { id: requestId },
      include: {
        user: { select: { fullName: true, id: true } },
        target: { select: { fullName: true, id: true, isActive: true } },
      },
    });

    if (!req) throw ErrorCodes.RESOURCE_NOT_FOUND;

    // SOLO: tanpa rekan — validasi langsung mengirim ke persetujuan Admin,
    // bukan ke tanggapan rekan. Lewati validasi konflik target (targetUserId null).
    const solo = req.mode === 'SOLO';
    const stateAction = solo ? 'SYSTEM_VALIDATE_SOLO' : 'SYSTEM_VALIDATE';
    const transition = canTransition(req.status, stateAction);
    if (!transition.valid) {
      throw new Error(transition.error);
    }

    // Revalidate conflicts fresh from DB with excludeOffDayId = requestId agar tidak self-conflict
    // Konteks 'OFF_DAY' — konsisten dengan createRequest, supaya state validasi
    // request yang sama tidak berubah jawaban hanya karena konteksnya beda.
    const requesterOffConflict = await checkEmployeeScheduleConflict(req.userId, req.workDate, null, requestId, 'OFF_DAY');
    const requesterWorkConflict = await checkEmployeeScheduleConflict(req.userId, req.offDate, null, requestId, 'OFF_DAY');
    const targetOffConflict = solo ? { hasConflict: false, reason: null } : await checkEmployeeScheduleConflict(req.targetUserId, req.workDate, null, requestId, 'OFF_DAY');
    const targetWorkConflict = solo ? { hasConflict: false, reason: null } : await checkEmployeeScheduleConflict(req.targetUserId, req.offDate, null, requestId, 'OFF_DAY');

    const conflicts = [];
    if (requesterOffConflict.hasConflict) conflicts.push(requesterOffConflict.reason);
    if (requesterWorkConflict.hasConflict) conflicts.push(requesterWorkConflict.reason);
    if (targetOffConflict.hasConflict) conflicts.push(targetOffConflict.reason);
    if (targetWorkConflict.hasConflict) conflicts.push(targetWorkConflict.reason);

    if (conflicts.length > 0) {
      await prisma.offDayRequest.update({
        where: { id: requestId },
        data: {
          status: 'REJECTED_BY_SYSTEM',
          // NOTE: kolom rejection_note di DB terbatas VARCHAR(191), potong agar tidak error 500
          rejectionNote: conflicts.join(' | ').slice(0, 191),
        },
      });

      await notificationService.create(
        req.userId,
        'Tukar Libur Ditolak Otomatis',
        `Pengajuan tukar libur Anda ditolak sistem: ${conflicts.join(' | ')}`,
        'OFFDAY_REJECTED'
      );

      // Jangan throw — return info rejection agar createRequest bisa return normally
      return { rejected: true, reason: conflicts.join(' | ') };
    }

    // System passes. PAIR → masuk antrean tanggapan target; SOLO → langsung ke Admin.
    await prisma.offDayRequest.update({
      where: { id: requestId },
      data: { status: transition.nextStatus },
    });

    if (solo) {
      // Tidak ada rekan yang perlu diberi tahu. Kabari pemohon + Admin/Manager
      // agar pengajuan langsung masuk antrean persetujuan.
      await notificationService.create(
        req.userId,
        'Pindah Libur Menunggu Persetujuan Admin',
        `Pengajuan pindah libur Anda lolos validasi sistem dan sedang menunggu persetujuan admin.`,
        'OFFDAY'
      );

      const admins = await prisma.user.findMany({
        where: { role: { in: ['ADMIN', 'MANAGER'] }, isActive: true },
        select: { id: true },
      });
      for (const admin of admins) {
        await notificationService.create(
          admin.id,
          'Persetujuan Pindah Libur Diperlukan',
          `${req.user.fullName} mengajukan pindah hari libur mandiri. Silakan tinjau.`,
          'OFFDAY_ADMIN_APPROVAL'
        );
      }
      return;
    }

    await notificationService.create(
      req.targetUserId,
      'Permintaan Tukar Libur Baru',
      `${req.user.fullName} ingin bertukar libur dengan Anda. Silakan respons.`,
      'OFFDAY'
    );
  }

  /**
   * Target employee responds (accept/reject) - Step 2
   */
  async respondToRequest(requestId, targetUserId, action) {
    const req = await prisma.offDayRequest.findUnique({
      where: { id: parseInt(requestId) },
      include: {
        user: { select: { id: true, fullName: true } },
        target: { select: { id: true, fullName: true } },
      },
    });

    if (!req) throw ErrorCodes.RESOURCE_NOT_FOUND;
    if (req.targetUserId !== targetUserId) {
      throw new Error('Anda bukan karyawan yang dituju dalam pengajuan ini.');
    }

    const stateAction = action === 'ACCEPT' ? 'TARGET_ACCEPT' : 'TARGET_REJECT';
    const transition = canTransition(req.status, stateAction);

    if (!transition.valid) {
      throw new Error(transition.error);
    }

    const now = new Date();

    if (action === 'REJECT') {
      await prisma.offDayRequest.update({
        where: { id: parseInt(requestId) },
        data: {
          status: transition.nextStatus,
          rejectionNote: 'Ditolak oleh karyawan tujuan.',
          respondedAt: now,
        },
      });

      await notificationService.create(
        req.userId,
        'Tukar Libur Ditolak',
        `${req.target.fullName} menolak permintaan tukar libur Anda.`,
        'OFFDAY_REJECTED'
      );

      return { status: transition.nextStatus, message: 'Permintaan tukar libur berhasil ditolak.' };
    }

    // Target ACCEPT -> update status & timestamp, then notify requester & admin
    await prisma.offDayRequest.update({
      where: { id: parseInt(requestId) },
      data: {
        status: transition.nextStatus,
        respondedAt: now,
      },
    });

    await notificationService.create(
      req.userId,
      'Tukar Libur Disetujui Rekan',
      `${req.target.fullName} menyetujui permintaan tukar libur Anda. Menunggu persetujuan Admin/Manager.`,
      'OFFDAY'
    );

    // Notify all active Admin/Manager
    const admins = await prisma.user.findMany({
      where: { role: { in: ['ADMIN', 'MANAGER'] }, isActive: true },
      select: { id: true },
    });
    for (const admin of admins) {
      await notificationService.create(
        admin.id,
        'Persetujuan Tukar Libur Diperlukan',
        `${req.user.fullName} dan ${req.target.fullName} mengajukan tukar libur. Silakan tinjau.`,
        'OFFDAY_ADMIN_APPROVAL'
      );
    }

    return { status: transition.nextStatus, message: 'Permintaan berhasil disetujui, menunggu persetujuan Admin/Manager.' };
  }

  /**
   * Admin approves or rejects - Step 3
   */
  async approveByAdmin(requestId, adminUserId, action) {
    const req = await prisma.offDayRequest.findUnique({
      where: { id: parseInt(requestId) },
      include: {
        user: { select: { id: true, fullName: true } },
        target: { select: { id: true, fullName: true } },
      },
    });

    if (!req) throw ErrorCodes.RESOURCE_NOT_FOUND;

    const stateAction = action === 'APPROVE' ? 'ADMIN_APPROVE' : 'ADMIN_REJECT';
    const transition = canTransition(req.status, stateAction);

    if (!transition.valid) {
      throw new Error(transition.error);
    }

    const now = new Date();

    if (action === 'REJECT') {
      await prisma.offDayRequest.update({
        where: { id: parseInt(requestId) },
        data: {
          status: transition.nextStatus,
          rejectionNote: 'Ditolak oleh Admin/Manager.',
          approverId: adminUserId,
          approvedAt: now,
        },
      });

      await notificationService.create(
        req.userId,
        'Tukar Libur Ditolak Admin',
        'Permintaan tukar libur Anda ditolak oleh Admin/Manager.',
        'OFFDAY_REJECTED'
      );

      // SOLO tidak punya rekan tujuan yang perlu diberi tahu.
      if (req.targetUserId) {
        await notificationService.create(
          req.targetUserId,
          'Tukar Libur Ditolak Admin',
          'Permintaan tukar libur yang Anda setujui ditolak oleh Admin/Manager.',
          'OFFDAY_REJECTED'
        );
      }

      return { status: transition.nextStatus, message: 'Permintaan tukar libur ditolak.' };
    }

    await this._assertNoBackup([req.userId, req.targetUserId], [req.offDate, req.workDate]);

    // Apply schedule changes using transaction with upsert for safety
    const solo = req.mode === 'SOLO';
    // Terisi bila jobdesk dipindahkan langsung ke penggantinya (lihat PAIR di bawah).
    let movedCells = null;
    await prisma.$transaction(async (tx) => {
      if (solo) {
        // ── Mode SOLO: pemohon memindahkan hari liburnya sendiri ──
        // offDate: semula LIBUR → kini MASUK KERJA (shift default pemohon).
        // workDate: semula kerja → kini LIBUR. Tidak menyentuh rekan lain,
        // cukup 2 baris UserSchedule milik pemohon.
        const requesterUser = await tx.user.findUnique({ where: { id: req.userId }, select: { shiftId: true } });
        const requesterDefaultShift = requesterUser?.shiftId || 1;

        // Requester pada offDate: isOffDay = false (masuk kerja)
        await tx.userSchedule.upsert({
          where: { userId_date: { userId: req.userId, date: req.offDate } },
          update: { isOffDay: false, shiftId: requesterDefaultShift, isManualOverride: true },
          create: { userId: req.userId, date: req.offDate, isOffDay: false, shiftId: requesterDefaultShift, isManualOverride: true },
        });

        // Requester pada workDate: isOffDay = true (pindah libur ke sini)
        await tx.userSchedule.upsert({
          where: { userId_date: { userId: req.userId, date: req.workDate } },
          update: { isOffDay: true, isManualOverride: true },
          create: { userId: req.userId, date: req.workDate, isOffDay: true, isManualOverride: true },
        });
      } else {
      // ── Mode PAIR: tukar libur dengan rekan (4 baris UserSchedule) ──
      // 1. Get shift IDs for requester and target (from User.shiftId or default)
      const requesterUser = await tx.user.findUnique({ where: { id: req.userId }, select: { shiftId: true } });
      const targetUser = await tx.user.findUnique({ where: { id: req.targetUserId }, select: { shiftId: true } });

      const requesterDefaultShift = requesterUser?.shiftId || 1;
      const targetDefaultShift = targetUser?.shiftId || 1;

      // Fetch existing schedules if any
      const [reqOffDateSched, reqWorkDateSched, targetOffDateSched, targetWorkDateSched] = await Promise.all([
        tx.userSchedule.findUnique({ where: { userId_date: { userId: req.userId, date: req.offDate } } }),
        tx.userSchedule.findUnique({ where: { userId_date: { userId: req.userId, date: req.workDate } } }),
        tx.userSchedule.findUnique({ where: { userId_date: { userId: req.targetUserId, date: req.offDate } } }),
        tx.userSchedule.findUnique({ where: { userId_date: { userId: req.targetUserId, date: req.workDate } } }),
      ]);

      // Determine shifts when swapping off-days:
      // offDate: Requester originally OFF, Target originally WORK.
      // After swap: Requester WORKS on offDate (taking Target's shift), Target is OFF on offDate.
      // workDate: Target originally OFF, Requester originally WORK.
      // After swap: Target WORKS on workDate (taking Requester's shift), Requester is OFF on workDate.
      const shiftForRequesterOnOffDate = targetOffDateSched?.shiftId || requesterDefaultShift;
      const shiftForTargetOnWorkDate = reqWorkDateSched?.shiftId || targetDefaultShift;

      // Satu posisi: jobdesk yang libur pindah ke penggantinya. Beda posisi, atau
      // jobdesknya belum ada: biarkan dibagi ulang otomatis seperti biasa.
      const stationOnOffDate = targetOffDateSched?.kitchenStation || null;
      const stationOnWorkDate = reqWorkDateSched?.kitchenStation || null;
      const moveJobdesk = Boolean(stationOnOffDate && stationOnWorkDate)
        && await this._sharePosition(tx, req.userId, req.targetUserId, [req.offDate, req.workDate]);
      const station = (value) => (moveJobdesk ? { kitchenStation: value } : {});
      if (moveJobdesk) {
        const cell = (userId, date, kitchenStation) => ({
          userId, date: new Date(date).toISOString().slice(0, 10), isOffDay: !kitchenStation, kitchenStation,
        });
        movedCells = [
          cell(req.userId, req.offDate, stationOnOffDate),
          cell(req.targetUserId, req.offDate, null),
          cell(req.targetUserId, req.workDate, stationOnWorkDate),
          cell(req.userId, req.workDate, null),
        ];
      }

      // 1. Requester on offDate: isOffDay = false (Requester works replacing Target)
      await tx.userSchedule.upsert({
        where: { userId_date: { userId: req.userId, date: req.offDate } },
        update: { isOffDay: false, shiftId: shiftForRequesterOnOffDate, isManualOverride: true, ...station(stationOnOffDate) },
        create: { userId: req.userId, date: req.offDate, isOffDay: false, shiftId: shiftForRequesterOnOffDate, isManualOverride: true, ...station(stationOnOffDate) },
      });

      // 2. Target on offDate: isOffDay = true (Target gets Requester's off-day)
      await tx.userSchedule.upsert({
        where: { userId_date: { userId: req.targetUserId, date: req.offDate } },
        update: { isOffDay: true, isManualOverride: true, ...station(null) },
        create: { userId: req.targetUserId, date: req.offDate, isOffDay: true, isManualOverride: true },
      });

      // 3. Requester on workDate: isOffDay = true (Requester gets Target's off-day)
      await tx.userSchedule.upsert({
        where: { userId_date: { userId: req.userId, date: req.workDate } },
        update: { isOffDay: true, isManualOverride: true, ...station(null) },
        create: { userId: req.userId, date: req.workDate, isOffDay: true, isManualOverride: true },
      });

      // 4. Target on workDate: isOffDay = false (Target works replacing Requester)
      await tx.userSchedule.upsert({
        where: { userId_date: { userId: req.targetUserId, date: req.workDate } },
        update: { isOffDay: false, shiftId: shiftForTargetOnWorkDate, isManualOverride: true, ...station(stationOnWorkDate) },
        create: { userId: req.targetUserId, date: req.workDate, isOffDay: false, shiftId: shiftForTargetOnWorkDate, isManualOverride: true, ...station(stationOnWorkDate) },
      });
      } // end PAIR

      // Update OffDayRequest status
      await tx.offDayRequest.update({
        where: { id: parseInt(requestId) },
        data: {
          status: transition.nextStatus,
          approverId: adminUserId,
          approvedAt: now,
        },
      });

      // Hapus ManualOffDay stale agar fallback offDaySet tidak salah baca libur
      await tx.manualOffDay.deleteMany({
        where: {
          OR: [
            { userId: req.userId, date: req.offDate },
            { userId: req.userId, date: req.workDate },
            // SOLO tidak punya target — klausa target harus diabaikan agar tidak
            // menghasilkan filter userId: null yang bisa ikut mencabut baris lain.
            ...(req.targetUserId
              ? [
                  { userId: req.targetUserId, date: req.offDate },
                  { userId: req.targetUserId, date: req.workDate },
                ]
              : []),
          ],
        },
      });
    }, { maxWait: 10000, timeout: 30000 });

    if (movedCells) {
      // Jobdesk sudah pindah: baris tetap dikunci supaya tidak dibagi ulang.
      await rotationService.syncKitchenJobdeskLogs(movedCells);
    } else {
    // Lepas flag override harian kedua pihak pada kedua tanggal swap.
    // Nilai harian UserSchedule tetap berlaku untuk minggu berjalan, tapi
    // regenerasi mingguan berikutnya tidak lagi membekukan override basi —
    // jadwal kedua pihak dibangun ulang normal dari sumber libur terkini
    // (getOffDayUserIds kini memahami arah swap).
    try {
      await this._revertWeeklyScheduleForOverride(req.userId, req.offDate);
      await this._revertWeeklyScheduleForOverride(req.userId, req.workDate);
      if (!solo) {
        await this._revertWeeklyScheduleForOverride(req.targetUserId, req.offDate);
        await this._revertWeeklyScheduleForOverride(req.targetUserId, req.workDate);
      }
    } catch (revertErr) {
      console.warn('[offday] Gagal revert WeeklySchedule:', revertErr?.message);
    }

    // Auto-distribusi jobdesk Kitchen untuk memastikan seluruh staff yang masuk kerja dapat jobdesk rata
    try {
      await rotationService.distributeKitchenJobdesksForDates([req.offDate, req.workDate]);
    } catch (distErr) {
      console.warn('[offday] Gagal distribute kitchen jobdesk:', distErr?.message);
    }
    } // end tanpa pindah jobdesk

    await notificationService.create(
      req.userId,
      solo ? 'Pindah Libur Disetujui' : 'Tukar Libur Disetujui',
      solo
        ? 'Permintaan pindah hari libur Anda telah DISETUJUI. Jadwal telah diperbarui.'
        : 'Permintaan tukar libur Anda telah DISETUJUI. Jadwal telah diperbarui.',
      'OFFDAY_APPROVED'
    );

    // SOLO tidak punya rekan tujuan yang perlu diberi tahu.
    if (req.targetUserId) {
      await notificationService.create(
        req.targetUserId,
        'Tukar Libur Disetujui',
        'Tukar libur telah DISETUJUI. Jadwal Anda telah diperbarui.',
        'OFFDAY_APPROVED'
      );
    }

    return { status: transition.nextStatus, message: solo ? 'Pindah libur berhasil disetujui dan jadwal telah diupdate.' : 'Tukar libur berhasil disetujui dan jadwal telah diupdate.' };
  }

  /**
   * Hari yang sudah diatur backup-nya tidak bisa ditukar: pegawai dapur yang
   * bertugas backup ditandai libur di dapur padahal ia bekerja di posisi lain.
   */
  async _assertNoBackup(userIds, dates) {
    const users = { in: userIds.filter(Boolean) };
    const backup = await prisma.backupAssignment.findFirst({
      where: { date: { in: dates }, OR: [{ backupUserId: users }, { absentUserId: users }] },
      select: { date: true },
    });
    if (!backup) return;
    const label = new Date(backup.date).toLocaleDateString('id-ID', {
      weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
    });
    throw new AppError(`Sudah ada tugas backup pada ${label}. Minta admin menghapus backup itu dulu, lalu tukar liburnya`, 409, 'CONFLICT');
  }

  /** Apakah kedua pegawai dijadwalkan di posisi yang sama pada semua minggu `dates`. */
  async _sharePosition(tx, userAId, userBId, dates) {
    const mondays = [...new Set(dates.map((value) => {
      const d = new Date(value);
      d.setUTCHours(0, 0, 0, 0);
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
      return d.getTime();
    }))];
    const rows = await tx.weeklySchedule.findMany({
      where: { userId: { in: [userAId, userBId] }, weekStart: { in: mondays.map((t) => new Date(t)) } },
      select: { userId: true, positionId: true, weekStart: true },
    });
    const has = (positionId, userId, monday) => rows.some((r) => r.positionId === positionId
      && r.userId === userId && new Date(r.weekStart).getTime() === monday);
    return rows.some(({ positionId }) => mondays.every((monday) =>
      has(positionId, userAId, monday) && has(positionId, userBId, monday)));
  }

  /**
   * Unflag snapshot UserSchedule override (isManualOverride) milik user pada
   * `dateObj`. Dipanggil saat tukar libur disetujui: nilai harian swap tetap
   * berlaku (isOffDay/shiftId sudah benar), tapi flag override dilepas supaya
   * regenerasi mingguan berikutnya TIDAK membekukan override basi — regen akan
   * me-rebuild jadwal normal dari sumber libur terkini (getOffDayUserIds kini
   * swap-aware).
   */
  async _revertWeeklyScheduleForOverride(userId, dateObj) {
    if (!userId || !dateObj) return;

    const target = new Date(dateObj);
    if (isNaN(target.getTime())) return;
    target.setUTCHours(0, 0, 0, 0);

    await prisma.userSchedule.updateMany({
      where: { userId, date: target, isManualOverride: true },
      data: { isManualOverride: false },
    });
  }

  /**
   * Requester cancels
   */
  async cancelRequest(requestId, requesterId) {
    const req = await prisma.offDayRequest.findUnique({
      where: { id: parseInt(requestId) },
      include: {
        user: { select: { fullName: true } },
        target: { select: { fullName: true } },
      },
    });

    if (!req) throw ErrorCodes.RESOURCE_NOT_FOUND;
    if (req.userId !== requesterId) {
      throw new Error('Hanya pemohon yang dapat membatalkan pengajuan.');
    }

    const transition = canTransition(req.status, 'REQUESTER_CANCEL');
    if (!transition.valid) {
      throw new Error(transition.error);
    }

    await prisma.offDayRequest.update({
      where: { id: parseInt(requestId) },
      data: { status: transition.nextStatus },
    });

    // SOLO tidak punya target — notifikasi batal hanya relevan untuk mode PAIR.
    if (req.targetUserId) {
      await notificationService.create(
        req.targetUserId,
        'Permintaan Tukar Libur Dibatalkan',
        `${req.user.fullName} membatalkan permintaan tukar libur.`,
        'OFFDAY_CANCELLED'
      );
    }

    return { status: transition.nextStatus, message: 'Pengajuan dibatalkan.' };
  }

  async getUserRequests(userId, filters = {}) {
    const where = {
      OR: [
        { userId: userId },
        { targetUserId: userId },
      ],
    };
    if (filters.status) where.status = filters.status;

    return await prisma.offDayRequest.findMany({
      where,
      include: {
        user: { select: { id: true, fullName: true, employeeId: true } },
        target: { select: { id: true, fullName: true, employeeId: true } },
        approver: { select: { id: true, fullName: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getAllRequests(filters = {}) {
    const where = {};
    if (filters.status) where.status = filters.status;

    return await prisma.offDayRequest.findMany({
      where,
      include: {
        user: { select: { id: true, fullName: true, employeeId: true } },
        target: { select: { id: true, fullName: true, employeeId: true } },
        approver: { select: { id: true, fullName: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getPendingTargetResponse(userId) {
    return await prisma.offDayRequest.findMany({
      where: { targetUserId: userId, status: 'PENDING_TARGET_RESPONSE' },
      include: {
        user: { select: { id: true, fullName: true, employeeId: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async getPendingAdminApproval() {
    return await prisma.offDayRequest.findMany({
      where: { status: 'PENDING_APPROVAL' },
      include: {
        user: { select: { id: true, fullName: true, employeeId: true } },
        target: { select: { id: true, fullName: true, employeeId: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }
}

module.exports = new OffDayService();
