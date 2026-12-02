// Repository, audit, dan prisma di-mock: test fokus ke alur keputusan
// updateAdmin saat admin membatalkan jam pulang, tanpa menyentuh database.
jest.mock('../src/repositories/attendanceRepository', () => ({
  findById: jest.fn(),
  update: jest.fn(),
}));

jest.mock('../src/services/auditService', () => ({
  logAttendanceUpdate: jest.fn().mockResolvedValue(undefined),
}));

// attendanceService men-destructure getAttendanceConfig saat require, jadi
// harus di-mock lewat jest.mock (spyOn tidak berpengaruh). Objek baru tiap
// panggilan karena service menimpa workStartTime/workEndTime.
jest.mock('../src/utils/attendanceHelpers', () => ({
  ...jest.requireActual('../src/utils/attendanceHelpers'),
  getAttendanceConfig: jest.fn(async () => ({
    workStartTime: '08:15',
    workEndTime: '20:00',
    lateGraceMinutes: 15,
  })),
}));

const attendanceService = require('../src/services/attendanceService');
const attendanceRepository = require('../src/repositories/attendanceRepository');
const auditService = require('../src/services/auditService');
const { updateAttendanceSchema } = require('../src/utils/validator');

/**
 * Bug: pegawai salah tekan "Pulang", admin mengosongkan Jam Keluar di halaman
 * Data Absensi, tetapi tombol "Pulang (Selfie)" pegawai tetap mati.
 *
 * Penyebab: form tidak mengirim field kosong, validator menolak `null`, dan
 * updateAdmin tidak punya alur pembatalan. `getToday` menghitung
 * `canClockOut = !record.clockOut`, jadi tombol hanya hidup bila clockOut
 * benar-benar null di database.
 */
describe('updateAdmin — batalkan jam pulang', () => {
  // Shift 2: 11:00-22:30 WITA, toleransi 15 menit.
  const SHIFT_2 = { startTime: '11:00', endTime: '22:30' };
  const dateWITA = new Date('2026-12-01T16:00:00.000Z'); // 2 Des 00:00 WITA
  const at = (hhmm) => new Date(`2026-12-02T${hhmm}:00+08:00`);

  const baseRecord = (overrides = {}) => ({
    id: 42,
    userId: 7,
    date: dateWITA,
    clockIn: at('10:55'),
    clockOut: at('14:00'),
    clockOutLocation: '-8.6,115.2',
    clockOutPhoto: 'photo-out',
    clockOutIp: '10.0.0.1',
    status: 'HALF_DAY',
    lateMinutes: 0,
    notes: '[Setengah Hari: kerja 3j 5m | shift 11:00-22:30, schedule | potong jatah libur 1 hari]',
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(attendanceService, 'resolveEffectiveShift').mockResolvedValue({ shift: SHIFT_2, source: 'schedule' });
    attendanceRepository.update.mockImplementation(async (id, data) => ({ ...baseRecord(), ...data, id }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('validator menerima clockOut: null', () => {
    const { error, value } = updateAttendanceSchema.validate({ clockOut: null, status: 'HALF_DAY' });
    expect(error).toBeUndefined();
    expect(value.clockOut).toBeNull();
  });

  it('mengosongkan clockOut + data pulang, status HALF_DAY kembali PRESENT', async () => {
    attendanceRepository.findById.mockResolvedValue(baseRecord());
    // Form edit selalu mengirim status lama (HALF_DAY) dan notes lama.
    const result = await attendanceService.updateAdmin(42, {
      clockOut: null,
      status: 'HALF_DAY',
      notes: baseRecord().notes,
    }, 1);

    const data = attendanceRepository.update.mock.calls[0][1];
    expect(data).toMatchObject({
      clockOut: null,
      clockOutLocation: null,
      clockOutPhoto: null,
      clockOutIp: null,
      status: 'PRESENT',
      lateMinutes: 0,
    });
    expect(data.notes).toBe('[Jam pulang dibatalkan oleh admin]');
    expect(result.clockOut).toBeNull();

    const audit = auditService.logAttendanceUpdate.mock.calls[0][2];
    expect(audit.before.clockOut).toEqual(at('14:00'));
    expect(audit.after).toMatchObject({ clockOut: null, clockOutCancelled: true, status: 'PRESENT' });
  });

  it('masuk telat: status dikembalikan ke LATE dengan menit telat dari toleransi', async () => {
    attendanceRepository.findById.mockResolvedValue(baseRecord({ clockIn: at('11:40'), status: 'ABSENT' }));
    await attendanceService.updateAdmin(42, { clockOut: null, status: 'ABSENT' }, 1);

    const data = attendanceRepository.update.mock.calls[0][1];
    expect(data.status).toBe('LATE');
    expect(data.lateMinutes).toBe(25); // 11:40 - (11:00 + 15)
    expect(data.clockOut).toBeNull();
  });

  it('status pilihan admin yang berbeda tetap dihormati', async () => {
    attendanceRepository.findById.mockResolvedValue(baseRecord());
    await attendanceService.updateAdmin(42, { clockOut: null, status: 'LATE' }, 1);
    expect(attendanceRepository.update.mock.calls[0][1].status).toBe('LATE');
  });

  it('status PRESENT/LATE tidak diubah, hanya jam pulang yang dibatalkan', async () => {
    attendanceRepository.findById.mockResolvedValue(baseRecord({ status: 'PRESENT', notes: 'catatan lama' }));
    await attendanceService.updateAdmin(42, { clockOut: null, status: 'PRESENT', notes: 'catatan lama' }, 1);

    const data = attendanceRepository.update.mock.calls[0][1];
    expect(data.status).toBe('PRESENT');
    expect(data.notes).toBe('catatan lama | [Jam pulang dibatalkan oleh admin]');
  });

  it('record tanpa jam pulang: clockOut null diabaikan, tidak ada catatan pembatalan', async () => {
    attendanceRepository.findById.mockResolvedValue(baseRecord({ clockOut: null, status: 'PRESENT', notes: null }));
    await attendanceService.updateAdmin(42, { clockOut: null, status: 'PRESENT' }, 1);

    const data = attendanceRepository.update.mock.calls[0][1];
    expect(data).not.toHaveProperty('clockOut');
    expect(data).not.toHaveProperty('clockOutPhoto');
    expect(data.notes).toBeUndefined();
  });
});
