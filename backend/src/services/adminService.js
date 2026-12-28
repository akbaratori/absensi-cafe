const { ErrorCodes } = require('../utils/AppError');
const userRepository = require('../repositories/userRepository');
const configRepository = require('../repositories/configRepository');
const authService = require('./authService');
const prisma = require('../utils/database');
const { configCache } = require('../utils/cache');
const auditService = require('./auditService');
const { isPartTime } = require('../utils/partTime');

class AdminService {
  /**
   * Create new user
   */
  async createUser(data) {
    // Check if username already exists
    const existingUser = await userRepository.findByUsername(data.username);

    if (existingUser) {
      throw ErrorCodes.USER_ERRORS.DUPLICATE_USERNAME;
    }

    // Sanitize optional fields
    const email = data.email === '' ? null : data.email;
    const employeeId = data.employeeId === '' ? null : data.employeeId;

    // Check if email already exists (if provided)
    if (email) {
      const userWithEmail = await prisma.user.findFirst({
        where: { email },
      });

      if (userWithEmail) {
        throw ErrorCodes.USER_ERRORS.DUPLICATE_EMAIL;
      }
    }

    // Hash password
    const passwordHash = await authService.hashPassword(data.password);

    // Create user
    const user = await userRepository.create({
      username: data.username,
      passwordHash,
      fullName: data.fullName,
      email,
      role: data.role || 'EMPLOYEE',
      shiftId: data.shiftId,
      hourlyRate: data.hourlyRate,
      employeeId,
      department: data.department,
      ...(isPartTime(data) && {
        employmentType: data.employmentType,
        monthlySalary: data.monthlySalary,
        latePenaltyFlat: data.latePenaltyFlat,
        excessOffPenalty: data.excessOffPenalty,
        contractStart: data.contractStart,
        contractEnd: data.contractEnd,
        // Libur part time diatur per tanggal, bukan hari tetap mingguan.
        offDay: null,
      }),
    });

    // Audit trail
    await auditService.logUserChange(null, 'CREATE', user.id, { username: data.username, fullName: data.fullName, role: data.role });

    return user;
  }

  /**
   * Update user
   */
  async updateUser(id, data, adminId = null) {
    // Check if user exists
    const user = await userRepository.findById(id);

    if (!user) {
      throw ErrorCodes.USER_ERRORS.USER_NOT_FOUND;
    }

    // Prevent deactivating an ADMIN account (keeps at least one active admin).
    if (
      data.isActive === false &&
      (user.role === 'ADMIN' || (data.role && typeof data.role === 'string' && data.role.toUpperCase() === 'ADMIN'))
    ) {
      throw new Error('Akun admin tidak dapat dinonaktifkan. Gunakan akun admin lain atau hubungi developer.');
    }

    // Prevent changing an ADMIN user's role to a non-admin role (keeps at least one admin).
    if (
      user.role === 'ADMIN' &&
      data.role &&
      typeof data.role === 'string' &&
      data.role.toUpperCase() !== 'ADMIN'
    ) {
      throw new Error('Role akun admin tidak dapat diubah menjadi non-admin.');
    }

    // Check if username is taken by ANOTHER user (exclude current user)
    if (data.username) {
      const existingUser = await prisma.user.findFirst({
        where: {
          username: data.username,
          id: { not: id }, // Exclude current user being edited
        },
      });
      if (existingUser) {
        throw ErrorCodes.USER_ERRORS.DUPLICATE_USERNAME;
      }
    }

    // Sanitize email
    const email = data.email === '' ? null : data.email;

    // Check if email is taken by ANOTHER user (exclude current user)
    if (email) {
      const userWithEmail = await prisma.user.findFirst({
        where: {
          email,
          id: { not: id }, // Exclude current user being edited
        },
      });
      if (userWithEmail) {
        throw ErrorCodes.USER_ERRORS.DUPLICATE_EMAIL;
      }
    }

    // Sanitize employeeId
    const employeeId = data.employeeId === '' ? null : data.employeeId;
    const updateData = { ...data };
    if (data.employeeId !== undefined) {
      updateData.employeeId = employeeId;
    }
    if (email !== undefined) {
      updateData.email = email;
    }

    if (isPartTime(data)) updateData.offDay = null;

    // Handle password update if provided
    if (data.password) {
      updateData.passwordHash = await authService.hashPassword(data.password);
      delete updateData.password;
    }

    // Update user
    try {
      const updatedUser = await userRepository.update(id, updateData);

      // Audit trail
      await auditService.logUserChange(adminId, 'UPDATE', id, {
        before: { fullName: user.fullName, role: user.role, shiftId: user.shiftId, isActive: user.isActive },
        after: updateData,
      });

      return updatedUser;
    } catch (error) {
      if (error.code === 'P2002') {
        const target = error.meta?.target;
        if (target?.includes('username')) throw ErrorCodes.USER_ERRORS.DUPLICATE_USERNAME;
        if (target?.includes('email')) throw ErrorCodes.USER_ERRORS.DUPLICATE_EMAIL;
        if (target?.includes('employeeId') || target === 'users_employee_id_key') throw ErrorCodes.USER_ERRORS.DUPLICATE_EMPLOYEE_ID;
      }
      throw error;
    }
  }

  /**
   * Delete user (Hard Delete)
   */
  async deleteUser(id, adminId = null) {
    const user = await userRepository.findById(id);

    if (!user) {
      throw ErrorCodes.USER_ERRORS.USER_NOT_FOUND;
    }

    // Prevent deleting the main admin/yourself if needed?
    // For now, let's implement hard delete
    let result;
    try {
      result = await userRepository.delete(id);
    } catch (err) {
      if (err.code === 'P2003' || err.code === 'P2014') {
        throw ErrorCodes.USER_ERRORS.USER_IN_USE;
      }
      throw err;
    }

    // Audit trail
    await auditService.logUserChange(adminId, 'DELETE', id, {
      deletedUser: { username: user.username, fullName: user.fullName, role: user.role },
      relatedDeleted: result?.related,
    });

    return true;
  }

  /**
   * Hapus BANYAK pengguna sekaligus (hard delete).
   *
   * Dipakai tombol "Hapus terpilih" di halaman Users. Aturan pengamanannya
   * sama dengan hapus satuan, ditambah penjagaan khusus aksi massal:
   *  - akun sendiri tidak boleh ikut terhapus (admin bisa mengunci dirinya);
   *  - sisa minimal satu akun ADMIN wajib ada, dihitung setelah dikurangi
   *    daftar yang akan dihapus (bukan sekadar "ada admin lain di daftar");
   *  - id yang sudah tidak ada di DB dilewati tanpa error (bukan kegagalan).
   *
   * Eksekusinya dua tahap: coba SATU transaksi dulu (repository membersihkan
   * tukar shift/libur, backup, libur manual, jadwal mingguan milik user, lalu
   * menghapus user). Kalau masih ada yang gagal, seluruh transaksi di-rollback;
   * pada percobaan kedua tiap user dihapus sendiri-sendiri supaya sisanya tetap
   * terhapus dan yang gagal dilaporkan per user ke UI.
   */
  async bulkDeleteUsers(ids = [], adminId = null) {
    const uniqueIds = [...new Set(ids.map((id) => parseInt(id, 10)).filter(Number.isInteger))];

    if (uniqueIds.length === 0) {
      throw ErrorCodes.USER_ERRORS.NO_USERS_SELECTED;
    }

    if (adminId && uniqueIds.includes(parseInt(adminId, 10))) {
      throw ErrorCodes.USER_ERRORS.CANNOT_DELETE_SELF;
    }

    const users = await userRepository.findManyByIds(uniqueIds);

    // Yang benar-benar dihapus = id yang masih ada di DB. Id yang tidak ketemu
    // (mis. sudah dihapus di tab lain) dilaporkan sebagai skipped, bukan error —
    // admin tidak perlu memikirkan data yang sudah hilang.
    const foundIds = users.map((u) => u.id);
    const targets = uniqueIds.filter((id) => foundIds.includes(id));
    const skippedIds = uniqueIds.filter((id) => !foundIds.includes(id));

    const adminTargets = targets.filter((id) => users.find((u) => u.id === id)?.role === 'ADMIN');

    if (adminTargets.length > 0) {
      const totalAdmins = await userRepository.countByRole('ADMIN');
      if (totalAdmins - adminTargets.length < 1) {
        throw ErrorCodes.USER_ERRORS.CANNOT_DELETE_LAST_ADMIN;
      }
    }

    const deleted = [];
    const failed = [];

    // Jumlah baris terkait (tukar shift/libur, backup, dst.) yang ikut terhapus.
    let relatedDeleted = {};

    // Tahap 1: satu transaksi untuk semua (pembersih data terkait + hapus user).
    // Dilewati kalau tidak ada target nyata (semua id sudah hilang) supaya tidak
    // mengirim DELETE kosong ke DB.
    if (targets.length > 0) {
      try {
        const result = await userRepository.deleteManyByIds(targets);
        relatedDeleted = result?.related || {};
        targets.forEach((id) => {
          const user = users.find((u) => u.id === id);
          deleted.push({ id, username: user?.username, fullName: user?.fullName });
        });
      } catch (bulkError) {
        // Tahap 2: ada yang masih ditahan — hapus satu per satu supaya sisanya jalan.
        relatedDeleted = {};
        for (const id of targets) {
          const user = users.find((u) => u.id === id);
          try {
            const result = await userRepository.delete(id);
            deleted.push({ id, username: user?.username, fullName: user?.fullName });
            if (result?.related) {
              for (const [k, v] of Object.entries(result.related)) {
                relatedDeleted[k] = (relatedDeleted[k] || 0) + v;
              }
            }
          } catch (err) {
            failed.push({
              id,
              username: user?.username,
              fullName: user?.fullName,
              reason: err.code === 'P2003' || err.code === 'P2014'
                ? ErrorCodes.USER_ERRORS.USER_IN_USE.message
                : err.message,
            });
          }
        }

        if (deleted.length === 0) {
          // Semua gagal: jangan menelan errornya, admin harus tahu penyebabnya.
          if (bulkError.code === 'P2003' || bulkError.code === 'P2014') {
            throw ErrorCodes.USER_ERRORS.USER_IN_USE;
          }
          throw bulkError;
        }
      }
    }

    if (deleted.length > 0) {
      await auditService.logUserChange(adminId, 'BULK_DELETE', deleted.map((u) => u.id).join(','), {
        deletedCount: deleted.length,
        deletedUsers: deleted,
        requestedCount: uniqueIds.length,
        relatedDeleted,
      });
    }

    return {
      requestedCount: uniqueIds.length,
      deletedCount: deleted.length,
      deleted,
      skippedIds,
      failed,
    };
  }

  /**
   * Get system configuration
   */
  async getConfig() {
    // Try cache first
    const cacheKey = 'system:config';
    const cached = configCache.get(cacheKey);

    if (cached) {
      return cached;
    }

    const configs = await configRepository.getAll();

    // Return with defaults for missing keys
    const result = {
      workStartTime: configs.workStartTime || '08:00',
      workEndTime: configs.workEndTime || '17:00',
      lateGraceMinutes: parseInt(configs.lateGraceMinutes || '15', 10),
      autoClockoutHours: parseInt(configs.autoClockoutHours || '10', 10),
      cafeLatitude: configs.cafeLatitude || '-5.1687398658898145',
      cafeLongitude: configs.cafeLongitude || '119.4584722877303',
      radiusMeters: parseInt(configs.radiusMeters || '100', 10),
    };

    // Cache the result
    configCache.set(cacheKey, result);

    return result;
  }

  /**
   * Update system configuration
   */
  async updateConfig(updates, adminId = null) {
    // Get current config before update for audit
    const beforeConfig = await this.getConfig();

    const configMap = {};

    if (updates.workStartTime) configMap.workStartTime = updates.workStartTime;
    if (updates.workEndTime) configMap.workEndTime = updates.workEndTime;
    if (updates.lateGraceMinutes !== undefined) configMap.lateGraceMinutes = updates.lateGraceMinutes.toString();
    if (updates.autoClockoutHours !== undefined) configMap.autoClockoutHours = updates.autoClockoutHours.toString();

    // Location settings
    if (updates.cafeLatitude !== undefined) configMap.cafeLatitude = updates.cafeLatitude.toString();
    if (updates.cafeLongitude !== undefined) configMap.cafeLongitude = updates.cafeLongitude.toString();
    if (updates.radiusMeters !== undefined) configMap.radiusMeters = updates.radiusMeters.toString();

    await configRepository.setMany(configMap);

    // Invalidate cache
    configCache.delete('system:config');

    const afterConfig = await this.getConfig();

    // Audit trail
    await auditService.logConfigChange(adminId, { before: beforeConfig, after: afterConfig });

    return afterConfig;
  }
}

module.exports = new AdminService();
