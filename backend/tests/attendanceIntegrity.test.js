// Repository, audit, schedule, dan prisma di-mock: test fokus ke aturan
// integritas absensi tanpa menyentuh database.
jest.mock('../src/repositories/attendanceRepository', () => ({
  findTodayByUserId: jest.fn(),
  findUserById: jest.fn(),
  create: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../src/services/auditService', () => ({
  logAutoClockout: jest.fn().mockResolvedValue(undefined),
  logAttendanceUpdate: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../src/services/scheduleService', () => ({
  getTodaySchedule: jest.fn(),
}));

jest.mock('../src/utils/database', () => ({
  attendance: { findMany: jest.fn() },
  backupAssignment: { findFirst: jest.fn() },
  manualOffDay: { findFirst: jest.fn() },
  leave: { findFirst: jest.fn() },
  offDayRequest: { findFirst: jest.fn() },
  userSchedule: { findFirst: jest.fn() },
  systemConfig: { findMany: jest.fn() },
  $disconnect: jest.fn(),
}));

// Titik cafe uji + radius 100 m. Objek baru tiap panggilan karena service
// menimpa workStartTime/workEndTime.
jest.mock('../src/utils/attendanceHelpers', () => ({
  ...jest.requireActual('../src/utils/attendanceHelpers'),
  getAttendanceConfig: jest.fn(async () => ({
    workStartTime: '11:00',
    workEndTime: '22:30',
    lateGraceMinutes: 15,
    cafeLatitude: -5.1687398658898145,
    cafeLongitude: 119.4584722877303,
    radiusMeters: 100,
    gpsMaxAccuracyMeters: null,
  })),
}));

const attendanceService = require('../src/services/attendanceService');
const attendanceRepository = require('../src/repositories/attendanceRepository');
const auditService = require('../src/services/auditService');
const scheduleService = require('../src/services/scheduleService');
const prisma = require('../src/utils/database');
const { clockInSchema, clockOutSchema } = require('../src/utils/validator');

const CAFE = { latitude: -5.1687398658898145, longitude: 119.4584722877303 };
const SHIFT_2 = { startTime: '11:00', endTime: '22:30' };
// ~1 km di utara cafe
const FAR = { latitude: CAFE.latitude + 0.009, longitude: CAFE.longitude };

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(attendanceService, 'resolveEffectiveShift').mockResolvedValue({ shift: SHIFT_2, source: 'jadwal' });
  prisma.backupAssignment.findFirst.mockResolvedValue(null);
  prisma.manualOffDay.findFirst.mockResolvedValue(null);
  prisma.leave.findFirst.mockResolvedValue(null);
  prisma.offDayRequest.findFirst.mockResolvedValue(null);
  scheduleService.getTodaySchedule.mockResolvedValue({ isOffDay: false });
  attendanceRepository.findTodayByUserId.mockResolvedValue(null);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('fillMissingClockOut — lupa clock-out tidak memotong jatah libur', () => {
  const dateWITA = new Date('2026-11-30T16:00:00.000Z'); // 1 Des 00:00 WITA
  const at = (hhmm) => new Date(`2026-12-01T${hhmm}:00+08:00`);

  const danglingRecord = (overrides = {}) => ({
    id: 99,
    userId: 7,
    date: dateWITA,
    // Masuk 14:00 untuk shift 11:00-22:30: jam pulang otomatis 23:30 = 9j30m.
    // Aturan lama mencatat ini HALF_DAY dan memotong jatah libur.
    clockIn: at('14:00'),
    clockOut: null,
    status: 'LATE',
    lateMinutes: 165,
    notes: '[Shift: 11:00-22:30, jadwal] [Terlambat 165 menit — tetap dihitung hadir penuh]',
    user: { id: 7, fullName: 'Pegawai Uji' },
    ...overrides,
  });

  it('dryRun: pratinjau tanpa potong jatah, tanpa menulis DB', async () => {
    prisma.attendance.findMany.mockResolvedValue([danglingRecord()]);
    const classifySpy = jest.spyOn(attendanceService, 'classifyByDuration');

    const res = await attendanceService.fillMissingClockOut({ from: '2026-12-01', to: '2026-12-01', dryRun: true }, 1);

    expect(classifySpy).not.toHaveBeenCalled();
    expect(attendanceRepository.update).not.toHaveBeenCalled();
    expect(res.cutDays).toBe(0);
    expect(res.filled).toBe(1);
    expect(res.records[0]).toMatchObject({
      action: 'JAM PULANG DIISI',
      clockOut: '23:30',
      previousStatus: 'LATE',
      newStatus: 'LATE',
    });
    expect(res.message).not.toMatch(/potong jatah libur 1 hari/);
  });

  it('terapkan: status clock-in dipertahankan, catatan menyatakan jatah libur aman', async () => {
    prisma.attendance.findMany.mockResolvedValue([danglingRecord()]);

    await attendanceService.fillMissingClockOut({ from: '2026-12-01', to: '2026-12-01', dryRun: false }, 1);

    expect(attendanceRepository.update).toHaveBeenCalledTimes(1);
    const [id, data] = attendanceRepository.update.mock.calls[0];
    expect(id).toBe(99);
    expect(data.status).toBe('LATE');
    expect(data.clockOut.toISOString()).toBe(at('23:30').toISOString());
    expect(data.notes).toMatch(/jatah libur aman/);
    expect(data.notes).not.toMatch(/potong jatah libur/);
    expect(data.notes).not.toMatch(/Setengah Hari|Tidak Hadir/);
    expect(auditService.logAutoClockout).toHaveBeenCalledWith(99, 7, data.clockOut);
  });

  it('record PRESENT tetap PRESENT', async () => {
    prisma.attendance.findMany.mockResolvedValue([danglingRecord({ clockIn: at('10:55'), status: 'PRESENT', lateMinutes: 0 })]);

    await attendanceService.fillMissingClockOut({ from: '2026-12-01', to: '2026-12-01', dryRun: false }, 1);

    expect(attendanceRepository.update.mock.calls[0][1].status).toBe('PRESENT');
  });
});

describe('clockIn — klik ganda / race', () => {
  it('P2002 dari unique (userId, date) menjadi 409 ALREADY_CLOCKED_IN', async () => {
    const dup = Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['user_id', 'date'] } });
    attendanceRepository.create.mockRejectedValue(dup);

    await expect(attendanceService.clockIn(7, { ...CAFE, accuracy: 15 }, null, null, '10.0.0.1'))
      .rejects.toMatchObject({ statusCode: 409, code: 'ALREADY_CLOCKED_IN', isOperational: true });
  });

  it('error DB lain tidak ditelan', async () => {
    attendanceRepository.create.mockRejectedValue(Object.assign(new Error('boom'), { code: 'P1001' }));

    await expect(attendanceService.clockIn(7, { ...CAFE, accuracy: 15 }, null, null, '10.0.0.1'))
      .rejects.toMatchObject({ code: 'P1001' });
  });
});

describe('geofence + akurasi GPS', () => {
  it('clock-in ditolak bila akurasi lebih buruk dari radius', async () => {
    await expect(attendanceService.clockIn(7, { ...CAFE, accuracy: 350 }, null, null, '10.0.0.1'))
      .rejects.toMatchObject({ statusCode: 400, code: 'LOCATION_INACCURATE' });
    expect(attendanceRepository.create).not.toHaveBeenCalled();
  });

  it('clock-in diterima bila akurasi tidak dikirim (klien lama)', async () => {
    attendanceRepository.create.mockResolvedValue({ id: 1 });
    await expect(attendanceService.clockIn(7, { ...CAFE }, null, null, '10.0.0.1')).resolves.toEqual({ id: 1 });
  });

  it('pesan jarak tidak membocorkan koordinat cafe/pegawai', async () => {
    const err = await attendanceService.clockIn(7, { ...FAR, accuracy: 10 }, null, null, '10.0.0.1').catch((e) => e);
    expect(err).toMatchObject({ statusCode: 400, code: 'INVALID_LOCATION' });
    expect(err.message).not.toContain(String(CAFE.latitude));
    expect(err.message).not.toContain(String(CAFE.longitude));
    expect(err.message).not.toContain(String(FAR.latitude));
    expect(err.message).not.toMatch(/-?\d+\.\d{4,}/);
  });

  it('clock-in tanpa lokasi -> LOCATION_REQUIRED', async () => {
    await expect(attendanceService.clockIn(7, undefined, null, null, '10.0.0.1'))
      .rejects.toMatchObject({ statusCode: 400, code: 'LOCATION_REQUIRED' });
  });

  it('clock-out di luar radius ditolak dan record tidak diubah', async () => {
    attendanceRepository.findTodayByUserId.mockResolvedValue({
      id: 5, userId: 7, date: new Date('2026-12-01T16:00:00.000Z'), clockIn: new Date(Date.now() - 4 * 3600000), clockOut: null, notes: null,
    });

    await expect(attendanceService.clockOut(7, { ...FAR, accuracy: 10 }, null, '10.0.0.1'))
      .rejects.toMatchObject({ statusCode: 400, code: 'INVALID_LOCATION' });
    expect(attendanceRepository.update).not.toHaveBeenCalled();
  });

  it('clock-out dengan akurasi buruk ditolak', async () => {
    attendanceRepository.findTodayByUserId.mockResolvedValue({
      id: 5, userId: 7, date: new Date('2026-12-01T16:00:00.000Z'), clockIn: new Date(Date.now() - 4 * 3600000), clockOut: null, notes: null,
    });

    await expect(attendanceService.clockOut(7, { ...CAFE, accuracy: 500 }, null, '10.0.0.1'))
      .rejects.toMatchObject({ statusCode: 400, code: 'LOCATION_INACCURATE' });
    expect(attendanceRepository.update).not.toHaveBeenCalled();
  });

  it('validator menerima location[accuracy] dari FormData (string)', () => {
    const body = { location: { latitude: String(CAFE.latitude), longitude: String(CAFE.longitude), accuracy: '12.5' } };
    const opts = { stripUnknown: true, convert: true };
    expect(clockInSchema.validate(body, opts).value.location.accuracy).toBe(12.5);
    expect(clockOutSchema.validate(body, opts).value.location.accuracy).toBe(12.5);
    expect(clockInSchema.validate({ location: { ...CAFE, accuracy: -1 } }, opts).error).toBeTruthy();
  });
});
