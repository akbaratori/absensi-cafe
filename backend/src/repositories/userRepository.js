const prisma = require('../utils/database');

const EMPLOYMENT_SELECT = {
  employmentType: true,
  monthlySalary: true,
  latePenaltyFlat: true,
  excessOffPenalty: true,
  contractStart: true,
  contractEnd: true,
};

/** Kolom kepegawaian dari input admin; hanya field yang dikirim yang ditulis. */
const employmentData = (data) => {
  const out = {};
  if (data.employmentType !== undefined) out.employmentType = data.employmentType;
  for (const key of ['monthlySalary', 'latePenaltyFlat', 'excessOffPenalty']) {
    if (data[key] !== undefined) out[key] = parseInt(data[key], 10) || 0;
  }
  for (const key of ['contractStart', 'contractEnd']) {
    if (data[key] !== undefined) out[key] = data[key] ? new Date(`${data[key]}T00:00:00.000Z`) : null;
  }
  return out;
};

class UserRepository {
  /**
   * Find user by ID
   */
  async findById(id) {
    return await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        role: true,
        shiftId: true,
        shift: {
          select: { id: true, name: true, startTime: true, endTime: true },
        },
        employeeId: true,
        isActive: true,
        createdAt: true,
        updatedAt: true,
        lastLoginAt: true,
        hourlyRate: true,
        ...EMPLOYMENT_SELECT,
        offDay: true,
        department: true,
      },
    });
  }

  /**
   * Find user by ID with password hash
   */
  async findByIdWithPassword(id) {
    return await prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        username: true,
        passwordHash: true,
        fullName: true,
        email: true,
        role: true,
        shiftId: true,
        employeeId: true,
        isActive: true,
      },
    });
  }

  /**
   * Find user by username
   */
  async findByUsername(username) {
    return await prisma.user.findUnique({
      where: { username },
    });
  }

  /**
   * Find user with password hash (for authentication)
   */
  async findByUsernameWithPassword(username) {
    return await prisma.user.findUnique({
      where: { username },
      select: {
        id: true,
        username: true,
        passwordHash: true,
        fullName: true,
        email: true,
        role: true,
        shiftId: true,
        employeeId: true,
        isActive: true,
      },
    });
  }

  /**
   * Create new user
   */
  async create(data) {
    return await prisma.user.create({
      data: {
        username: data.username,
        passwordHash: data.passwordHash,
        fullName: data.fullName,
        email: data.email,
        role: data.role || 'EMPLOYEE',
        // shift: data.shift || 'SHIFT_1', // Deprecated
        shiftId: data.shiftId ? parseInt(data.shiftId) : null,
        hourlyRate: data.hourlyRate ? parseInt(data.hourlyRate) : 0,
        employeeId: data.employeeId,
        offDay: data.offDay === null ? null : data.offDay !== undefined ? parseInt(data.offDay) : 0,
        department: data.department || 'BAR',
        ...employmentData(data),
      },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        role: true,
        employeeId: true,
        isActive: true,
        createdAt: true,
        hourlyRate: true,
        ...EMPLOYMENT_SELECT,
        offDay: true,
      },
    });
  }

  /**
   * Update user
   */
  async update(id, data) {
    return await prisma.user.update({
      where: { id },
      data: {
        ...(data.username && { username: data.username }),
        ...(data.passwordHash && { passwordHash: data.passwordHash }),
        ...(data.fullName && { fullName: data.fullName }),
        ...(data.email !== undefined && { email: data.email }),
        ...(data.role !== undefined && { role: data.role }),
        ...(data.shiftId !== undefined && { shiftId: data.shiftId === null || data.shiftId === '' ? null : !isNaN(parseInt(data.shiftId)) ? parseInt(data.shiftId) : null }),
        ...(data.hourlyRate !== undefined && !isNaN(parseInt(data.hourlyRate)) && { hourlyRate: parseInt(data.hourlyRate) }),
        ...(data.offDay !== undefined && !isNaN(parseInt(data.offDay)) && { offDay: parseInt(data.offDay) }),
        ...(data.offDay === null && { offDay: null }),
        ...employmentData(data),
        ...(data.department && { department: data.department }),

        ...(data.employeeId !== undefined && { employeeId: data.employeeId }),
        ...(data.isActive !== undefined && { isActive: data.isActive }),
      },
      select: {
        id: true,
        username: true,
        fullName: true,
        email: true,
        role: true,
        employeeId: true,
        isActive: true,
        updatedAt: true,
        hourlyRate: true,
        ...EMPLOYMENT_SELECT,
        offDay: true,
        department: true,
      },
    });
  }

  /**
   * Query pembersih data milik user yang MENAHAN penghapusan user.
   *
   * - `ShiftSwap.requester/target` dan `OffDayRequest.user` adalah relasi wajib
   *   tanpa `onDelete`, jadi default-nya Restrict: Prisma (relationMode
   *   "prisma") menolak `user.delete()` dengan P2014 dan FK DB-nya juga
   *   `ON DELETE RESTRICT`. Barisnya harus dihapus lebih dulu.
   * - `BackupAssignment`, `ManualOffDay`, `WeeklySchedule` menyimpan userId
   *   tanpa relasi Prisma, jadi tidak ikut terhapus; tanpa dibersihkan barisnya
   *   tertinggal tanpa pemilik dan tetap terbaca di jadwal/rotasi.
   *
   * Relasi opsional (approver, target tukar libur, approver lembur) tidak perlu
   * disentuh: default-nya SetNull. Relasi `onDelete: Cascade` (absensi, cuti,
   * lembur, jadwal harian, notifikasi, roster) dibersihkan oleh Prisma.
   */
  _relatedCleanupOps(ids) {
    return [
      prisma.shiftSwap.deleteMany({
        where: { OR: [{ requesterId: { in: ids } }, { targetUserId: { in: ids } }] },
      }),
      prisma.offDayRequest.deleteMany({ where: { userId: { in: ids } } }),
      prisma.backupAssignment.deleteMany({
        where: { OR: [{ absentUserId: { in: ids } }, { backupUserId: { in: ids } }] },
      }),
      prisma.manualOffDay.deleteMany({ where: { userId: { in: ids } } }),
      prisma.weeklySchedule.deleteMany({ where: { userId: { in: ids } } }),
    ];
  }

  _relatedCounts(results) {
    const [shiftSwaps, offDayRequests, backupAssignments, manualOffDays, weeklySchedules] =
      results.map((r) => r?.count ?? 0);
    return { shiftSwaps, offDayRequests, backupAssignments, manualOffDays, weeklySchedules };
  }

  /**
   * Delete user (HARD DELETE) beserta data yang menahannya, dalam SATU transaksi:
   * kalau penghapusan user gagal, data terkait tidak ikut hilang.
   *
   * @returns {{ user: object, related: object }} user terhapus + jumlah baris terkait
   */
  async delete(id) {
    const results = await prisma.$transaction([
      ...this._relatedCleanupOps([id]),
      prisma.user.delete({ where: { id } }),
    ]);
    const user = results[results.length - 1];
    return { user, related: this._relatedCounts(results.slice(0, -1)) };
  }

  /**
   * Soft delete user (deactivate)
   */
  async deactivate(id) {
    return await prisma.user.update({
      where: { id },
      data: { isActive: false },
      select: {
        id: true,
        username: true,
        isActive: true,
      },
    });
  }

  /**
   * Ambil banyak user dalam SATU query (dipakai aksi massal).
   *
   * Dipisah dari `list()` karena aksi massal butuh lookup berdasarkan daftar id
   * tanpa pagination — kalau memakai `findById()` berulang, 100 pengguna berarti
   * 100 query ke DB remote dan request-nya bisa menyentuh batas waktu function.
   */
  async findManyByIds(ids) {
    if (!ids || ids.length === 0) return [];

    return await prisma.user.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        username: true,
        fullName: true,
        role: true,
        department: true,
        isActive: true,
      },
    });
  }

  /**
   * Hapus banyak user sekaligus dalam SATU transaksi (fast path).
   *
   * Data penahan (tukar shift/libur, backup, libur manual, jadwal mingguan)
   * dibersihkan dulu lewat `_relatedCleanupOps`. Kalau tetap ada yang gagal,
   * seluruh transaksi di-rollback dan service mencoba per user.
   *
   * @returns {{ count: number, related: object }}
   */
  async deleteManyByIds(ids) {
    if (!ids || ids.length === 0) return { count: 0, related: this._relatedCounts([]) };

    const results = await prisma.$transaction([
      ...this._relatedCleanupOps(ids),
      prisma.user.deleteMany({ where: { id: { in: ids } } }),
    ]);
    return {
      count: results[results.length - 1].count,
      related: this._relatedCounts(results.slice(0, -1)),
    };
  }

  /**
   * Hitung user aktif per role — dipakai untuk menjaga minimal satu ADMIN.
   */
  async countByRole(role) {
    return await prisma.user.count({ where: { role } });
  }

  /**
   * List users with pagination and filters
   */
  async list(options = {}) {
    const { page, limit, role, status, search } = options;
    const pageNum = parseInt(page) || 1;
    const limitNum = parseInt(limit) || 20;
    const skip = (pageNum - 1) * limitNum;

    const where = {
      ...(role && { role }),
      ...(status === 'active' ? { isActive: true } : status === 'inactive' ? { isActive: false } : {}),
      ...(search && {
        OR: [
          { username: { contains: search } },
          { fullName: { contains: search } },
          { email: { contains: search } },
        ],
      }),
    };

    const [users, total] = await Promise.all([
      prisma.user.findMany({
        where,
        skip,
        take: limitNum,
        select: {
          id: true,
          username: true,
          fullName: true,
          email: true,
          role: true,
          employeeId: true,
          shiftId: true,
          shift: {
            select: { id: true, name: true, startTime: true, endTime: true },
          },
          isActive: true,
          hourlyRate: true,
          ...EMPLOYMENT_SELECT,
          createdAt: true,
          lastLoginAt: true,
          offDay: true,
          department: true,
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.user.count({ where }),
    ]);

    return {
      users,
      pagination: {
        page: pageNum,
        limit: limitNum,
        totalRecords: total,
        totalPages: Math.ceil(total / limitNum),
      },
    };
  }

  /**
   * Update last login timestamp
   */
  async updateLastLogin(id) {
    await prisma.user.update({
      where: { id },
      data: { lastLoginAt: new Date() },
    });
  }
}

module.exports = new UserRepository();
