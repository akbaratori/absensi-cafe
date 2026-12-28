const Joi = require('joi');

// Auth Validators
const loginSchema = Joi.object({
  username: Joi.string().pattern(/^[a-zA-Z0-9._-]+$/).min(3).max(50).required().messages({
    'string.pattern.base': 'Username can only contain letters, numbers, dots, underscores, and hyphens',
  }),
  password: Joi.string().min(6).required(),
});

const refreshTokenSchema = Joi.object({
  refreshToken: Joi.string().required(),
});

// Attendance Validators
// `accuracy` = radius ketidakpastian GPS (meter) dari coords.accuracy browser.
const locationSchema = Joi.object({
  latitude: Joi.number().min(-90).max(90),
  longitude: Joi.number().min(-180).max(180),
  accuracy: Joi.number().min(0).optional(),
});

const clockInSchema = Joi.object({
  location: locationSchema.optional(),
  notes: Joi.string().max(500).optional(),
});

const clockOutSchema = Joi.object({
  location: locationSchema.optional(),
});

const attendanceHistorySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  startDate: Joi.date().iso(),
  endDate: Joi.date().iso().greater(Joi.ref('startDate')),
  status: Joi.string().valid('PRESENT', 'LATE', 'ABSENT', 'HALF_DAY'),
});

// User Validators
const contractDate = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional().allow('', null);
// Kontrak selesai tidak boleh sebelum mulai (perbandingan string YYYY-MM-DD aman).
const contractOrder = (value, helpers) => (
  value.contractStart && value.contractEnd && value.contractEnd < value.contractStart
    ? helpers.message('Tanggal kontrak selesai tidak boleh sebelum tanggal mulai')
    : value
);

const createUserSchema = Joi.object({
  username: Joi.string().pattern(/^[a-zA-Z0-9._-]+$/).min(3).max(50).required().messages({
    'string.pattern.base': 'Username can only contain letters, numbers, dots, underscores, and hyphens',
  }),
  password: Joi.string().min(6).required(),
  fullName: Joi.string().min(2).max(100).required(),
  email: Joi.string().email().optional().allow('', null),
  role: Joi.string().valid('ADMIN', 'EMPLOYEE').default('EMPLOYEE'),
  // shift: Joi.string().valid('SHIFT_1', 'SHIFT_2').optional().allow(null), // Deprecated
  shiftId: Joi.number().integer().optional().allow(null),
  employeeId: Joi.string().max(20).optional().allow('', null),
  hourlyRate: Joi.number().min(0).default(0),
  employmentType: Joi.string().valid('FULL_TIME', 'PART_TIME').default('FULL_TIME'),
  monthlySalary: Joi.number().integer().min(0).when('employmentType', { is: 'PART_TIME', then: Joi.number().min(1).required() }),
  latePenaltyFlat: Joi.number().integer().min(0).optional(),
  excessOffPenalty: Joi.number().integer().min(0).optional(),
  contractStart: contractDate.when('employmentType', { is: 'PART_TIME', then: Joi.string().disallow('', null).required() }),
  contractEnd: contractDate,
  department: Joi.string().valid('BAR', 'KITCHEN').default('BAR'),
  offDay: Joi.number().integer().min(0).max(6).optional().allow(null),
}).custom(contractOrder);

const updateUserSchema = Joi.object({
  username: Joi.string().pattern(/^[a-zA-Z0-9._-]+$/).min(3).max(50).optional().messages({
    'string.pattern.base': 'Username can only contain letters, numbers, dots, underscores, and hyphens',
  }),
  password: Joi.string().min(6).optional(),
  fullName: Joi.string().min(2).max(100).optional(),
  email: Joi.string().email().optional().allow('', null),
  role: Joi.string().valid('ADMIN', 'EMPLOYEE').optional(),
  // shift: Joi.string().valid('SHIFT_1', 'SHIFT_2').optional().allow(null),
  shiftId: Joi.number().integer().optional().allow(null),
  isActive: Joi.boolean().optional(),
  employeeId: Joi.string().max(20).optional().allow('', null),
  hourlyRate: Joi.number().min(0).optional(),
  employmentType: Joi.string().valid('FULL_TIME', 'PART_TIME').optional(),
  monthlySalary: Joi.number().integer().min(0).when('employmentType', { is: 'PART_TIME', then: Joi.number().min(1) }),
  latePenaltyFlat: Joi.number().integer().min(0).optional(),
  excessOffPenalty: Joi.number().integer().min(0).optional(),
  contractStart: contractDate,
  contractEnd: contractDate,
  department: Joi.string().valid('BAR', 'KITCHEN').optional(),
  offDay: Joi.number().integer().min(0).max(6).optional().allow(null),
}).custom(contractOrder);

// Admin Validators
const adminAttendanceQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(50),
  date: Joi.date().iso(),
  userId: Joi.number().integer().positive(),
  status: Joi.string().valid('PRESENT', 'LATE', 'ABSENT', 'HALF_DAY'),
  startDate: Joi.date().iso(),
  endDate: Joi.date().iso().greater(Joi.ref('startDate')),
});

const updateAttendanceSchema = Joi.object({
  // Pindah tanggal absensi (tanggal kalender WITA).
  date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),
  clockIn: Joi.date().iso().optional(),
  // `null` = admin membatalkan jam pulang (mis. pegawai salah tekan pulang),
  // supaya pegawai bisa absen pulang lagi. Lihat attendanceService.updateAdmin.
  clockOut: Joi.date().iso().allow(null).optional(),
  status: Joi.string().valid('PRESENT', 'LATE', 'ABSENT', 'HALF_DAY').optional(),
  notes: Joi.string().max(500).optional().allow('', null),
});

const createAttendanceSchema = Joi.object({
  userId: Joi.number().integer().positive().required(),
  date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  clockIn: Joi.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/).required(),
  clockOut: Joi.string().pattern(/^([01]\d|2[0-3]):[0-5]\d$/).optional().allow('', null),
  status: Joi.string().valid('PRESENT', 'LATE', 'ABSENT', 'HALF_DAY').optional().default('PRESENT'),
  notes: Joi.string().max(500).optional().allow('', null),
});
const sickEarlyLeaveSchema = Joi.object({
  userId: Joi.number().integer().positive().required(),
  date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  clockOut: Joi.date().iso().optional().allow(null, ''),
  reason: Joi.string().max(500).optional().allow('', null),
  convertOffDayDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional().allow('', null),
});

/**
 * Admin: isi jam pulang otomatis untuk record yang lupa clock-out.
 * dryRun default true supaya admin selalu melihat pratinjau lebih dulu.
 */
const fillMissingClockOutSchema = Joi.object({
  from: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional().allow(null, ''),
  to: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional().allow(null, ''),
  userId: Joi.number().integer().positive().optional().allow(null, ''),
  dryRun: Joi.boolean().optional().default(true),
});


const updateConfigSchema = Joi.object({
  workStartTime: Joi.string().pattern(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/).optional(),
  workEndTime: Joi.string().pattern(/^([0-1]?[0-9]|2[0-3]):[0-5][0-9]$/).optional(),
  lateGraceMinutes: Joi.number().integer().min(0).max(60).optional(),
  autoClockoutHours: Joi.number().integer().min(1).max(24).optional(),
  cafeLatitude: Joi.string().optional().allow(''),
  cafeLongitude: Joi.string().optional().allow(''),
  radiusMeters: Joi.number().integer().min(10).max(1000).optional(),
});

const usersQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(500).default(20),
  role: Joi.string().valid('ADMIN', 'EMPLOYEE').optional().allow('', null),
  status: Joi.string().valid('active', 'inactive').optional().allow('', null),
  search: Joi.string().max(100).optional().allow('', null),
});

/**
 * Hapus pengguna sekaligus (bulk delete).
 *
 * `ids` dibatasi 100 per request: tiap id = 1 delete + 1 audit log, dan admin
 * memilihnya dari UI yang hanya menampilkan satu halaman berisi. Pemanggil
 * (admin) TIDAK dikirim dari body — diambil dari token di controller — supaya
 * tidak ada cara menipu "siapa yang menghapus".
 */
const bulkDeleteUsersSchema = Joi.object({
  ids: Joi.array()
    .items(Joi.number().integer().positive())
    .min(1)
    .max(100)
    .unique()
    .required()
    .messages({
      'array.base': 'ids harus berupa daftar id pengguna',
      'array.min': 'Pilih minimal satu pengguna',
      'array.max': 'Maksimal 100 pengguna sekali hapus',
      'array.unique': 'Ada id pengguna yang terduplikat',
    }),
});

const reportQuerySchema = Joi.object({
  date: Joi.date().iso(),
  month: Joi.string().pattern(/^\d{4}-\d{2}$/).optional(),
  userId: Joi.number().integer().positive().optional(),
});

/**
 * Rekap absensi periode fleksibel (admin).
 *
 * `start`/`end` = rentang bebas inklusif, `month` = preset bulan penuh,
 * `date` = preset satu hari. Kalau semuanya kosong, service default ke
 * "awal bulan ini s/d hari ini (WITA)". Pola tanggal divalidasi di sini supaya
 * input ngawur ketolak lebih awal dengan pesan yang jelas (bukan error 500).
 */
const attendanceRecapQuerySchema = Joi.object({
  start: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),
  end: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),
  month: Joi.string().pattern(/^\d{4}-\d{2}$/).optional(),
  date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),
  userId: Joi.number().integer().positive().optional(),
  department: Joi.string().trim().max(50).optional().allow('', null),
  // Opt-in: baru saat ini `hourlyRate`/`estimatedSalary` per pegawai dihitung
  // dan dikirim. Pola `month` + `userId` sengaja sama dengan
  // `/admin/reports/monthly`, supaya hasil kedua halaman bisa dibandingkan
  // angka-per-angka saat migrasi dari halaman Laporan.
  includeSalary: Joi.boolean().truthy('1', 'true').falsy('0', 'false').optional(),
});

/**
 * Export CSV absensi (server-side) untuk rentang tanggal bebas.
 *
 * Dipakai tombol export di halaman Rekap Absensi. Nama parameternya
 * (`startDate`/`endDate`/`userId`) sengaja dipertahankan persis seperti
 * `/admin/reports/export` supaya pemanggil lama tidak berubah arti.
 *
 * CATATAN BUG YANG DIPERBAIKI: route lama memakai `reportQuerySchema`, yang
 * hanya mengenal `date`/`month`/`userId` dan `stripUnknown: true` — jadi
 * `startDate`/`endDate` yang dikirim halaman Laporan DIBUANG sebelum sampai ke
 * `exportToCsv`, dan CSV-nya berisi rentang default, bukan rentang yang dipilih
 * admin. Skema ini menerima keduanya.
 */
const attendanceExportQuerySchema = Joi.object({
  startDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),
  endDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),
  userId: Joi.number().integer().positive().optional(),
  department: Joi.string().trim().max(50).optional().allow('', null),
});

// Tanya AI (admin). Konteks percakapan dibaca server dari database, bukan
// dikirim klien, supaya tidak bisa disisipi pesan palsu.
const attendanceChatSchema = Joi.object({
  message: Joi.string().trim().min(1).max(1000).required(),
  conversationId: Joi.number().integer().positive().allow(null).optional(),
});

// Validation Middleware Factory
const validate = (schema) => {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.body, {
      abortEarly: false,
      stripUnknown: true,
      convert: true,
    });

    if (error) {
      const errors = {};
      error.details.forEach((detail) => {
        const key = detail.path.join('.');
        errors[key] = detail.message;
      });

      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Request validation failed',
          details: errors,
        },
      });
    }

    req.body = value;
    next();
  };
};

const validateQuery = (schema) => {
  return (req, res, next) => {
    const { error, value } = schema.validate(req.query, {
      abortEarly: false,
      stripUnknown: true,
      convert: true,
    });

    if (error) {
      const errors = {};
      error.details.forEach((detail) => {
        const key = detail.path.join('.');
        errors[key] = detail.message;
      });

      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Query validation failed',
          details: errors,
        },
      });
    }

    req.query = value;
    next();
  };
};

module.exports = {
  loginSchema,
  refreshTokenSchema,
  clockInSchema,
  clockOutSchema,
  attendanceHistorySchema,
  createUserSchema,
  updateUserSchema,
  adminAttendanceQuerySchema,
  updateAttendanceSchema,
  createAttendanceSchema,
  sickEarlyLeaveSchema,
  fillMissingClockOutSchema,
  updateConfigSchema,
  usersQuerySchema,
  bulkDeleteUsersSchema,
  reportQuerySchema,
  attendanceRecapQuerySchema,
  attendanceChatSchema,
  attendanceExportQuerySchema,
  validate,
  validateQuery,
};
