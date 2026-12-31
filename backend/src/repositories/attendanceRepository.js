const prisma = require('../utils/database');
const { hasWeeklyOffDay } = require('../utils/weeklyOffDay');
const { witaStartOf, witaEndOf, witaDayBounds } = require('../utils/attendanceHelpers');

// Joi.date().iso() mengubah "YYYY-MM-DD" jadi UTC midnight; slice(0,10) = tanggal kalender.
const dayKey = (v) => new Date(v).toISOString().slice(0, 10);

class AttendanceRepository {
  /**
   * Create attendance record
   */
  async create(data) {
    return await prisma.attendance.create({
      data: {
        userId: data.userId,
        date: data.date,
        clockIn: data.clockIn,
        clockOut: data.clockOut || null,
        clockInLocation: data.clockInLocation || null,
        clockOutLocation: data.clockOutLocation || null,
        clockInPhoto: data.clockInPhoto || null,
        clockInIp: data.clockInIp || null,
        status: data.status,
        lateMinutes: data.lateMinutes || 0,
        notes: data.notes || null,
        // Sumber record ditulis eksplisit supaya record buatan admin
        // (`createManual`) tidak pernah tercatat sebagai absen mandiri.
        source: data.source || 'SELF',
        createdByAdminId: data.createdByAdminId ?? null,
      },
    });
  }

  /**
   * Find user by ID
   */
  async findUserById(id) {
    return await prisma.user.findUnique({
      where: { id },
      include: {
        shift: true
      }
    });
  }

  /**
   * Find attendance by ID
   */
  async findById(id) {
    return await prisma.attendance.findUnique({
      where: { id },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            fullName: true,
            employeeId: true,
          },
        },
      },
    });
  }

  /**
   * Find today's attendance for user (using WITA UTC+8 timezone)
   */
  async findTodayByUserId(userId) {
    // Hitung "hari ini" berdasarkan WITA (UTC+8), bukan UTC lokal server
    const WITA_OFFSET_MS = 8 * 60 * 60 * 1000;
    const nowWITA = new Date(Date.now() + WITA_OFFSET_MS);
    const dateStr = nowWITA.toISOString().slice(0, 10); // "YYYY-MM-DD" in WITA

    const todayStartUTC = new Date(`${dateStr}T00:00:00+08:00`);
    const todayEndUTC   = new Date(`${dateStr}T23:59:59+08:00`);

    return await prisma.attendance.findFirst({
      where: {
        userId,
        date: {
          gte: todayStartUTC,
          lte: todayEndUTC,
        },
      },
      include: {
        user: true,
      },
    });
  }

  /**
   * Find attendance by user and date
   */
  async findByUserIdAndDate(userId, date) {
    // Tanggal kalender WITA; jangan pakai setHours karena bergantung TZ server.
    const day = dayKey(date);

    return await prisma.attendance.findFirst({
      where: { userId, date: witaDayBounds(day) },
    });
  }

  /**
   * Update attendance record
   */
  async update(id, data) {
    return await prisma.attendance.update({
      where: { id },
      data: {
        ...(data.date !== undefined && { date: data.date }),
        ...(data.clockIn !== undefined && { clockIn: data.clockIn }),
        ...(data.clockOut !== undefined && { clockOut: data.clockOut }),
        ...(data.clockInLocation !== undefined && { clockInLocation: data.clockInLocation }),
        ...(data.clockOutLocation !== undefined && { clockOutLocation: data.clockOutLocation }),
        ...(data.clockInPhoto !== undefined && { clockInPhoto: data.clockInPhoto }),
        ...(data.clockOutPhoto !== undefined && { clockOutPhoto: data.clockOutPhoto }),
        ...(data.clockInIp !== undefined && { clockInIp: data.clockInIp }),
        ...(data.clockOutIp !== undefined && { clockOutIp: data.clockOutIp }),
        ...(data.status && { status: data.status }),
        // Menit telat ikut ditulis ulang saat admin membetulkan record —
        // tanpa ini, angka telat lama (hasil shift yang salah dibaca) akan
        // terus terhitung di rekap walau statusnya sudah PRESENT.
        ...(data.lateMinutes !== undefined && { lateMinutes: data.lateMinutes }),
        ...(data.notes !== undefined && { notes: data.notes }),
        // `source` hanya ditulis bila pemanggil mengirimnya. `updateAdmin`
        // TIDAK boleh mengubah record SELF menjadi ADMIN hanya karena diedit
        // admin — penanda ini menjawab "siapa yang mengabsenkan".
        ...(data.source !== undefined && { source: data.source }),
        ...(data.createdByAdminId !== undefined && { createdByAdminId: data.createdByAdminId }),
      },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            fullName: true,
            employeeId: true,
          },
        },
      },
    });
  }

  /**
   * Delete attendance record
   */
  async delete(id) {
    return await prisma.attendance.delete({
      where: { id },
    });
  }

  /**
   * Delete ALL attendance records (for testing/reset)
   */
  async deleteAll() {
    return await prisma.attendance.deleteMany({});
  }

  /**
   * Get user attendance history with pagination
   */
  async getUserHistory(userId, options = {}) {
    const { page = 1, limit = 20, startDate, endDate, status } = options;

    const skip = (page - 1) * limit;

    // Satu objek `date` berbatas WITA. Dua spread `date` terpisah saling
    // menimpa, sehingga startDate hilang begitu endDate ikut dikirim.
    const dateRange = (startDate || endDate) ? {
      date: {
        ...(startDate && { gte: witaStartOf(dayKey(startDate)) }),
        ...(endDate && { lte: witaEndOf(dayKey(endDate)) }),
      },
    } : {};

    const where = {
      userId,
      ...dateRange,
      ...(status && { status }),
    };

    const [records, total] = await Promise.all([
      prisma.attendance.findMany({
        where,
        skip,
        take: limit,
        orderBy: { date: 'desc' },
        select: {
          id: true,
          date: true,
          clockIn: true,
          clockOut: true,
          status: true,
          lateMinutes: true,
          notes: true,
          // Dibutuhkan halaman Riwayat Absensi untuk badge "dicatat admin".
          source: true,
          createdByAdminId: true,
        },
      }),
      prisma.attendance.count({ where }),
    ]);

    // Calculate summary
    const summary = await prisma.attendance.groupBy({
      by: ['status'],
      where: {
        userId,
        ...dateRange,
      },
      _count: true,
    });

    const summaryMap = {
      totalDays: total,
      presentDays: 0,
      lateDays: 0,
      absentDays: 0,
      halfDays: 0,
    };

    summary.forEach((s) => {
      const key = s.status === 'PRESENT' ? 'presentDays'
        : s.status === 'LATE' ? 'lateDays'
          : s.status === 'ABSENT' ? 'absentDays'
            : 'halfDays';
      summaryMap[key] = s._count;
    });

    return {
      records,
      pagination: {
        page,
        limit,
        totalRecords: total,
        totalPages: Math.ceil(total / limit),
      },
      summary: summaryMap,
    };
  }

  /**
   * Get all attendance records (admin) with filters
   */
  async findAll(options = {}) {
    const { page = 1, limit = 50, date, userId, status, startDate, endDate, department } = options;

    const skip = (page - 1) * limit;

    const where = {
      ...(userId && { userId }),
      ...(date && !startDate && !endDate && { date: witaDayBounds(dayKey(date)) }),
      ...(startDate && !endDate && { date: { gte: witaStartOf(dayKey(startDate)) } }),
      ...(endDate && !startDate && { date: { lte: witaEndOf(dayKey(endDate)) } }),
      ...(startDate && endDate && {
        date: { gte: witaStartOf(dayKey(startDate)), lte: witaEndOf(dayKey(endDate)) },
      }),
      ...(status && { status }),
      // `department` datang sebagai filter yang sudah tervalidasi (bukan
      // masukan bebas), jadi aman diteruskan langsung ke relasi user.
      ...(department && { user: { department } }),
    };

    const [records, total] = await Promise.all([
      prisma.attendance.findMany({
        where,
        skip,
        take: limit,
        orderBy: { date: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              username: true,
              fullName: true,
              employeeId: true,
            },
          },
        },
      }),
      prisma.attendance.count({ where }),
    ]);

    return {
      records,
      pagination: {
        page,
        limit,
        totalRecords: total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * Get daily attendance summary for all users
   */
  async getDailySummary(date) {
    // `date` = tanggal kalender WITA. Jangan pakai setHours (bergantung TZ server).
    // Attendance.date = tengah malam WITA (16:00Z hari sebelumnya), sedangkan
    // UserSchedule/PublicHoliday = tengah malam UTC, jadi rentangnya dipisah.
    const day = dayKey(date);
    const targetDate = new Date(`${day}T00:00:00.000Z`);
    const nextDate = new Date(targetDate.getTime() + 24 * 60 * 60 * 1000);

    // Get all attendance records for the date
    const records = await prisma.attendance.findMany({
      where: {
        date: witaDayBounds(day),
      },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            employeeId: true,
          },
        },
      },
      orderBy: { clockIn: 'asc' },
    });

    // Get total active employees
    const totalEmployees = await prisma.user.count({
      where: { isActive: true },
    });

    // Get employees on scheduled off-day today
    const offDaySchedules = await prisma.userSchedule.count({
      where: {
        date: { gte: targetDate, lt: nextDate },
        isOffDay: true,
        user: { isActive: true }
      }
    });

    // Get employees on approved leave today
    const onLeaveCount = await prisma.leave.count({
      where: {
        status: 'APPROVED',
        startDate: { lte: nextDate },
        endDate: { gte: targetDate }
      }
    });

    // Count employees whose static offDay matches today's day of week
    const dayOfWeek = targetDate.getUTCDay(); // 0=Sun ... 6=Sat
    const staticOffDayCount = hasWeeklyOffDay(dayOfWeek)
      ? await prisma.user.count({ where: { isActive: true, offDay: dayOfWeek } })
      : 0;

    // Check if today is a public holiday
    const isPublicHoliday = await prisma.publicHoliday.findFirst({
      where: { date: { gte: targetDate, lt: nextDate } }
    });

    // If public holiday, no one is expected to work
    if (isPublicHoliday) {
      const summary = {
        totalEmployees,
        expectedToWork: 0,
        present: 0,
        late: 0,
        absent: 0,
        halfDay: 0,
        notClockedIn: 0,
        onLeave: onLeaveCount,
        onOffDay: totalEmployees,
        isPublicHoliday: isPublicHoliday.name,
      };

      records.forEach((record) => {
        if (record.status === 'PRESENT') summary.present++;
        else if (record.status === 'LATE') summary.late++;
        else if (record.status === 'ABSENT') summary.absent++;
        else if (record.status === 'HALF_DAY') summary.halfDay++;
      });

      return { date: targetDate.toISOString().split('T')[0], summary, records };
    }

    // Effective employees expected to work today (avoid double-counting with scheduled off-days)
    const totalExcluded = offDaySchedules + onLeaveCount + staticOffDayCount;
    const expectedToWork = Math.max(0, totalEmployees - totalExcluded);

    // Calculate summary
    const summary = {
      totalEmployees,
      expectedToWork,
      present: 0,
      late: 0,
      absent: 0,
      halfDay: 0,
      notClockedIn: 0,
      onLeave: onLeaveCount,
      onOffDay: offDaySchedules + staticOffDayCount,
    };

    records.forEach((record) => {
      if (record.status === 'PRESENT') summary.present++;
      else if (record.status === 'LATE') summary.late++;
      else if (record.status === 'ABSENT') summary.absent++;
      else if (record.status === 'HALF_DAY') summary.halfDay++;
    });

    // notClockedIn = expected workers minus those who have any attendance record
    summary.notClockedIn = Math.max(0, expectedToWork - records.length);

    return {
      date: targetDate.toISOString().split('T')[0],
      summary,
      records,
    };
  }

  /**
   * Get monthly attendance report for user
   */
  async getMonthlyReport(userId, month) {
    const [year, monthNum] = month.split('-').map(Number);

    // Gunakan WITA (UTC+8) agar range bulan konsisten dengan data yang disimpan sebagai DATETIME
    const lastDay = new Date(year, monthNum, 0).getDate();
    const startDate = new Date(`${year}-${String(monthNum).padStart(2, '0')}-01T00:00:00+08:00`);
    const endDate = new Date(`${year}-${String(monthNum).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59:59+08:00`);

    const records = await prisma.attendance.findMany({
      where: {
        userId,
        date: {
          gte: startDate,
          lte: endDate,
        },
      },
      orderBy: { date: 'asc' },
    });

    // Get user info
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        fullName: true,
        employeeId: true,
        hourlyRate: true,
      },
    });

    // Calculate summary
    let totalHours = 0;
    const summary = {
      totalWorkingDays: 0, // Would need business days config
      presentDays: 0,
      lateDays: 0,
      absentDays: 0,
      halfDays: 0,
      validDays: 0,
      totalHoursWorked: 0,
      averageHoursPerDay: 0,
      estimatedSalary: 0,
    };

    const dailyBreakdown = records.map((record) => {
      if (record.status === 'PRESENT') summary.presentDays++;
      else if (record.status === 'LATE') summary.lateDays++;
      else if (record.status === 'ABSENT') summary.absentDays++;
      else if (record.status === 'HALF_DAY') summary.halfDays++;

      let hours = 0;
      if (record.clockOut) {
        summary.validDays++;
        hours = (record.clockOut - record.clockIn) / (1000 * 60 * 60);
        totalHours += hours;
      }

      return {
        date: record.date.toISOString().split('T')[0],
        status: record.status.toLowerCase(),
        clockIn: record.clockIn.toTimeString().slice(0, 5),
        clockOut: record.clockOut ? record.clockOut.toTimeString().slice(0, 5) : null,
        totalHours: Math.round(hours * 100) / 100,
      };
    });

    const workedDays = records.filter((r) => r.clockOut).length || 1;
    summary.totalHoursWorked = Math.round(totalHours * 100) / 100;
    summary.averageHoursPerDay = Math.round((totalHours / workedDays) * 100) / 100;
    summary.totalWorkingDays = records.length;
    summary.estimatedSalary = Math.round(summary.totalHoursWorked * (user.hourlyRate || 0));

    return {
      userId,
      user,
      month,
      summary,
      dailyBreakdown,
    };
  }
}

module.exports = new AttendanceRepository();
