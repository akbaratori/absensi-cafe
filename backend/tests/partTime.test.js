const prisma = require('../src/utils/database');
const { computePartTimePay, warningLevelOf, warningFromRecords, dailyRateOf } = require('../src/utils/partTime');
const { createUserSchema, updateUserSchema } = require('../src/utils/validator');
const latePenaltyService = require('../src/services/latePenaltyService');
const payrollService = require('../src/services/payrollService');
const scheduleService = require('../src/services/scheduleService');

/** Aturan pegawai part time. Tanpa DB: query Prisma dipalsukan. */
const user = {
  monthlySalary: 1000000, excessOffPenalty: 10000,
  contractStart: new Date('2027-01-01T00:00:00Z'), contractEnd: new Date('2027-01-31T00:00:00Z'),
};
const key = (d) => `2027-01-${String(d).padStart(2, '0')}`;
const present = (n, from = 1) => Object.fromEntries(
  Array.from({ length: n }, (_, i) => [key(from + i), 'PRESENT']),
);
const pay = (over = {}) => computePartTimePay({
  user, statusByDate: {}, start: '2027-01-01', end: '2027-01-31', today: '2027-02-02', ...over,
});

afterEach(() => jest.restoreAllMocks());

describe('gaji part time', () => {
  it('gaji harian sesuai surat: 1.000.000 / 26 -> 38.500', () => {
    expect(dailyRateOf(1000000)).toBe(38500);
  });

  it('sebulan penuh: 27 hari kerja tetap gaji bulanan, tanpa potongan', () => {
    expect(pay({ statusByDate: present(27) })).toMatchObject({
      baseSalary: 1000000, offDays: 4, excessOffDays: 0, excessOffDeduction: 0, isProrated: false,
    });
  });

  it('tidak masuk 6 kali: hanya dipotong 2 x Rp10.000', () => {
    expect(pay({ statusByDate: present(25) })).toMatchObject({
      baseSalary: 1000000, excessOffDays: 2, excessOffDeduction: 20000,
    });
  });

  it('bulan berjalan: dihitung per hari masuk, hari ini belum dianggap tidak masuk', () => {
    expect(pay({ statusByDate: present(9), today: '2027-01-10' })).toMatchObject({
      baseSalary: 9 * 38500, offDays: 0, isProrated: true,
    });
  });

  it('kontrak berhenti di tengah bulan: dibayar sesuai hari kerja', () => {
    const r = pay({ user: { ...user, contractEnd: '2027-01-10' }, statusByDate: present(10) });
    expect(r).toMatchObject({ baseSalary: 385000, offDays: 0 });
  });

  it('hari di luar kontrak dan bulan tanpa kehadiran tidak menghasilkan gaji/potongan', () => {
    expect(pay({ start: '2027-02-01', end: '2027-02-28', today: '2027-03-01' })).toMatchObject({ baseSalary: 0, offDays: 0 });
    expect(pay()).toMatchObject({ baseSalary: 0, excessOffDeduction: 0 });
  });

  it('setengah hari dihitung masuk tetapi memotong jatah libur', () => {
    const r = pay({ statusByDate: { ...present(27), [key(1)]: 'HALF_DAY' } });
    expect(r).toMatchObject({ workedDays: 27, offDays: 5, excessOffDays: 1 });
  });
});

describe('Surat Peringatan', () => {
  it.each([[2, false, 0], [3, false, 1], [4, false, 2], [5, false, 3], [1, true, 3]])(
    'telat %i kali, >60 menit=%s -> SP %i', (n, severe, sp) => expect(warningLevelOf(n, severe)).toBe(sp),
  );

  it('dihitung per bulan, bukan digabung antar bulan', () => {
    const rec = (date) => ({ date, minutesLate: 5, graceMinutes: 15, withinTolerance: false });
    expect(warningFromRecords(['2027-01-02', '2027-01-03', '2027-02-01', '2027-02-02'].map(rec))).toBe(0);
  });

  it('batas 60 menit diukur dari jam mulai shift', () => {
    const rec = (minutesLate) => [{ date: '2027-01-02', minutesLate, graceMinutes: 15, withinTolerance: false }];
    expect(warningFromRecords(rec(45))).toBe(0);
    expect(warningFromRecords(rec(46))).toBe(3);
  });
});

describe('denda telat', () => {
  const config = { penaltyLow: 7500, penaltyHigh: 15000, penaltySevere: 25000, graceMinutes: 15, defaultWorkStart: '08:00' };
  const row = (id, day, time) => ({
    id, date: new Date(`${key(day)}T00:00:00+08:00`), clockIn: new Date(`${key(day)}T${time}:00+08:00`),
    user: { shiftId: 9, shift: { startTime: '08:00' } },
  });
  const run = (owner) => {
    jest.spyOn(prisma.user, 'findUnique').mockResolvedValue(owner);
    const find = jest.spyOn(prisma.attendance, 'findMany')
      .mockResolvedValue([row(1, 4, '08:16'), row(2, 5, '09:05'), row(3, 6, '08:15')]);
    jest.spyOn(prisma.userSchedule, 'findMany').mockResolvedValue([]);
    return latePenaltyService.computeUserLatePenalties({
      userId: 1, startDate: new Date('2027-01-01'), endDate: new Date('2027-01-31'), config,
    }).then((r) => ({ r, where: find.mock.calls[0][0].where }));
  };

  it('part time flat Rp5.000, toleransi tetap berlaku, HALF_DAY yang telat ikut dibaca', async () => {
    const { r, where } = await run({ employmentType: 'PART_TIME', latePenaltyFlat: 5000 });
    expect(r).toMatchObject({ lateCount: 2, totalDeduction: 10000, flatPenalty: 5000 });
    expect(warningFromRecords(r.records)).toBe(3);
    expect(where.OR).toHaveLength(2);
  });

  it('full time tetap denda bertingkat', async () => {
    const { r, where } = await run({ employmentType: 'FULL_TIME', latePenaltyFlat: 5000 });
    expect(r).toMatchObject({ totalDeduction: 32500, flatPenalty: null });
    expect(where.status).toBe('LATE');
  });
});

describe('payroll & jadwal', () => {
  it('gaji bersih = gaji bulanan - telat - lebih libur', async () => {
    const pt = { ...user, id: 1, fullName: 'PT', employmentType: 'PART_TIME', shift: null };
    jest.spyOn(require('../src/repositories/userRepository'), 'findById').mockResolvedValue(pt);
    jest.spyOn(require('../src/repositories/attendanceRepository'), 'getUserHistory').mockResolvedValue({ records: [] });
    jest.spyOn(latePenaltyService, 'computeUserLatePenalties')
      .mockResolvedValue({ lateCount: 1, totalDeduction: 5000, tierCounts: {}, records: [] });
    jest.spyOn(payrollService, '_partTimePay').mockResolvedValue(pay({ statusByDate: present(26) }));
    expect(await payrollService.calculatePayroll(1, '2027-01-01', '2027-01-31')).toMatchObject({
      baseSalary: 1000000, lateDeduction: 5000, excessOffDeduction: 10000, netSalary: 985000,
    });
  });

  it.each([['PART_TIME', { id: 7 }], ['FULL_TIME', null]])(
    'tanpa roster, jadwal hari ini untuk %s', async (employmentType, expected) => {
      jest.spyOn(prisma.positionRoster, 'findFirst').mockResolvedValue(null);
      jest.spyOn(prisma.user, 'findUnique').mockResolvedValue({ employmentType });
      jest.spyOn(prisma.userSchedule, 'findFirst').mockResolvedValue({ id: 7 });
      expect(await scheduleService.getTodaySchedule(1)).toEqual(expected);
    },
  );
});

describe('validasi input', () => {
  const base = { username: 'budi', password: 'rahasia', fullName: 'Budi' };
  const pt = { ...base, employmentType: 'PART_TIME', monthlySalary: 1000000, contractStart: '2027-01-01', contractEnd: '2027-01-31', offDay: null };
  it('part time wajib gaji & kontrak mulai; full time tidak', () => {
    expect(createUserSchema.validate(pt).error).toBeUndefined();
    expect(createUserSchema.validate({ ...pt, contractEnd: '' }).error).toBeUndefined();
    expect(createUserSchema.validate(base).error).toBeUndefined();
    expect(createUserSchema.validate({ ...pt, monthlySalary: 0 }).error).toBeDefined();
    expect(createUserSchema.validate({ ...pt, contractStart: '' }).error).toBeDefined();
    expect(createUserSchema.validate({ ...pt, contractEnd: '2026-12-31' }).error).toBeDefined();
  });
  it('update sebagian (mis. nonaktifkan) tidak mengubah data kepegawaian', () => {
    expect(updateUserSchema.validate({ isActive: false }).value).toEqual({ isActive: false });
  });
});
