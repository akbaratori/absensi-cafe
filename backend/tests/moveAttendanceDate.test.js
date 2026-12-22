// Pindah tanggal absensi lewat edit admin. Repository & audit di-mock.
jest.mock('../src/repositories/attendanceRepository', () => ({
  findById: jest.fn(), update: jest.fn(), findByUserIdAndDate: jest.fn(),
}));
jest.mock('../src/services/auditService', () => ({ logAttendanceUpdate: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../src/utils/attendanceHelpers', () => ({
  ...jest.requireActual('../src/utils/attendanceHelpers'),
  getAttendanceConfig: jest.fn(async () => ({ workStartTime: '08:15', workEndTime: '20:00', lateGraceMinutes: 15 })),
}));

const service = require('../src/services/attendanceService');
const repo = require('../src/repositories/attendanceRepository');
const audit = require('../src/services/auditService');
const { updateAttendanceSchema } = require('../src/utils/validator');

const SHIFT_1 = { startTime: '08:15', endTime: '20:00' };
const SHIFT_2 = { startTime: '11:00', endTime: '22:30' };
const at = (day, hhmm) => new Date(`2026-12-${day}T${hhmm}:00+08:00`);

describe('updateAdmin — pindah tanggal absensi', () => {
  const record = (extra = {}) => ({
    id: 42, userId: 7, date: at('02', '00:00'), clockIn: at('02', '10:55'), clockOut: at('02', '22:30'),
    status: 'PRESENT', lateMinutes: 0, notes: null, clockInPhoto: 'foto', ...extra,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    repo.findById.mockResolvedValue(record());
    repo.findByUserIdAndDate.mockResolvedValue(null);
    repo.update.mockImplementation(async (id, data) => ({ ...record(), ...data }));
    jest.spyOn(service, 'resolveEffectiveShift').mockResolvedValue({ shift: SHIFT_2 });
  });
  afterEach(() => jest.restoreAllMocks());

  it('menggeser jam, menyimpan tanggal WITA, tidak menyentuh foto, dan tercatat di audit', async () => {
    const result = await service.updateAdmin(42, { date: '2026-12-03' }, 1);
    const data = repo.update.mock.calls[0][1];
    expect(data).toMatchObject({ date: at('03', '00:00'), clockIn: at('03', '10:55'), clockOut: at('03', '22:30'), status: 'PRESENT' });
    expect(data).not.toHaveProperty('clockInPhoto');
    expect(result.date).toBe('2026-12-03');
    expect(service.resolveEffectiveShift).toHaveBeenCalledWith(7, '2026-12-03');
    const log = audit.logAttendanceUpdate.mock.calls[0][2];
    expect(log).toBe('Pindah tanggal 2026-12-02 → 2026-12-03 | masuk 2026-12-02 10:55 → 2026-12-03 10:55'
      + ' | pulang 2026-12-02 22:30 → 2026-12-03 22:30 | status PRESENT → PRESENT');
    expect(log.length).toBeLessThanOrEqual(191); // audit_logs.details = VARCHAR(191)
  });

  it('menghitung telat terhadap shift di tanggal baru', async () => {
    service.resolveEffectiveShift.mockResolvedValue({ shift: SHIFT_1 });
    await service.updateAdmin(42, { date: '2026-12-03', status: 'PRESENT' }, 1);
    const data = repo.update.mock.calls[0][1];
    expect(data.status).toBe('LATE');
    expect(data.lateMinutes).toBeGreaterThan(0);
  });

  it('menghormati status yang sengaja diganti admin', async () => {
    service.resolveEffectiveShift.mockResolvedValue({ shift: SHIFT_1 });
    await service.updateAdmin(42, { date: '2026-12-03', status: 'HALF_DAY' }, 1);
    expect(repo.update.mock.calls[0][1]).toMatchObject({ status: 'HALF_DAY', lateMinutes: 0 });
  });

  it.each([
    ['tanggal tujuan sudah terisi', { date: '2026-12-03' }, 409, { id: 99 }],
    ['tanggal masa depan', { date: '2999-01-01' }, 400, null],
    ['tanggal tidak nyata', { date: '2026-02-30' }, 400, null],
    ['jam masuk beda tanggal', { date: '2026-12-03', clockIn: at('05', '10:55') }, 400, null],
  ])('menolak %s', async (_, updates, statusCode, existing) => {
    repo.findByUserIdAndDate.mockResolvedValue(existing);
    await expect(service.updateAdmin(42, updates, 1)).rejects.toMatchObject({ statusCode });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('tanggal yang sama tidak dianggap pindah', async () => {
    await service.updateAdmin(42, { date: '2026-12-02', notes: 'x' }, 1);
    expect(repo.update.mock.calls[0][1]).toEqual({ notes: 'x' });
  });

  it('validator menerima date YYYY-MM-DD saja', () => {
    expect(updateAttendanceSchema.validate({ date: '2026-12-03' }).error).toBeUndefined();
    expect(updateAttendanceSchema.validate({ date: '03/12/2026' }).error).toBeDefined();
  });
});
