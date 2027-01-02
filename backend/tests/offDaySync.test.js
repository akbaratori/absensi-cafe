/** Libur yang diatur admin harus sampai ke "Jadwal Saya" pegawai (tanpa DB). */
jest.mock('../src/utils/database', () => {
  const none = () => ({ findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn().mockResolvedValue(null) });
  return {
    $disconnect: jest.fn(),
    $transaction: jest.fn().mockResolvedValue([]),
    weeklySchedule: none(), employeeReplacement: none(), leave: none(), offDayRequest: none(), publicHoliday: none(),
    backupAssignment: none(), shiftSwap: none(), shift: none(), position: none(),
    user: none(),
    manualOffDay: { ...none(), deleteMany: jest.fn(), createMany: jest.fn() },
    userSchedule: { ...none(), upsert: jest.fn().mockResolvedValue({}) },
  };
});
const prisma = require('../src/utils/database');
const rotationService = require('../src/services/rotationService');
const rotationController = require('../src/controllers/rotationController');

const RASYAH = 2;
const DAY = '2027-01-14';
const d = (iso) => new Date(`${iso}T00:00:00Z`);
const row = (extra = {}) => ({ date: d(DAY), kitchenStation: 'Main Cook', shiftId: 1, isOffDay: false, isManualOverride: false, temporaryDepartment: 'KITCHEN', ...extra });
const myDay = async () => (await rotationService.getMySchedule(RASYAH, DAY, DAY))[0];

beforeEach(() => {
  prisma.shift.findMany.mockResolvedValue([{ id: 1, name: 'Shift 1' }, { id: 3, name: 'Shift 2' }]);
  prisma.manualOffDay.findMany.mockResolvedValue([{ userId: RASYAH, date: d(DAY) }]);
  prisma.manualOffDay.findUnique.mockResolvedValue(null);
  prisma.userSchedule.findMany.mockResolvedValue([row()]);
  prisma.shiftSwap.findMany.mockResolvedValue([]);
  prisma.backupAssignment.findMany.mockResolvedValue([]);
  prisma.offDayRequest.findMany.mockResolvedValue([]);
  prisma.userSchedule.upsert.mockReset().mockResolvedValue({});
});

describe('getMySchedule', () => {
  test('baris jadwal lama masih "masuk" tapi admin sudah mengatur libur: tampil LIBUR', async () => {
    expect(await myDay()).toMatchObject({ isOffDay: true });
  });

  test('keputusan admin "masuk", tukar shift, dan tugas backup tetap mengalahkan tanda libur', async () => {
    prisma.userSchedule.findMany.mockResolvedValue([row({ isManualOverride: true })]);
    expect((await myDay()).isOffDay).toBe(false);

    prisma.userSchedule.findMany.mockResolvedValue([row()]);
    prisma.shiftSwap.findMany.mockResolvedValue([{ date: d(DAY), requesterId: RASYAH, targetUserId: 1 }]);
    expect((await myDay()).isOffDay).toBe(false);

    prisma.shiftSwap.findMany.mockResolvedValue([]);
    prisma.backupAssignment.findMany.mockResolvedValue([{ date: d(DAY), absentPositionId: null, shiftNumber: 1 }]);
    expect((await myDay()).isOffDay).toBe(false);
  });

  test('tanpa tanda libur tetap masuk; baris libur tetap libur', async () => {
    prisma.manualOffDay.findMany.mockResolvedValue([]);
    expect((await myDay()).isOffDay).toBe(false);
    prisma.userSchedule.findMany.mockResolvedValue([row({ isOffDay: true, shiftId: null })]);
    expect((await myDay()).isOffDay).toBe(true);
  });
});

test('simpan libur menunggu semua baris jadwal selesai diperbarui sebelum membalas', async () => {
  prisma.manualOffDay.findUnique.mockResolvedValue({ id: 1 });
  prisma.manualOffDay.findMany.mockResolvedValue([]);
  prisma.user.findMany.mockResolvedValue([{ id: RASYAH, fullName: 'Rasyah' }]);
  let finished = 0;
  prisma.userSchedule.upsert.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    finished += 1;
  });
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn(() => { res.finishedAtReply = finished; }) };
  const offDays = ['2027-01-07', '2027-01-14', '2027-01-21', '2027-01-28'].map((date) => ({ userId: RASYAH, date }));
  const next = jest.fn();
  await rotationController.saveManualOffDays({ body: { month: '2027-01', offDays } }, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.finishedAtReply).toBe(4);
  expect(prisma.userSchedule.upsert.mock.calls[0][0].update).toMatchObject({ isOffDay: true, shiftId: null, kitchenStation: null });
});

describe('syncSchedulesForUserDates', () => {
  test('pasangan ganda diproses sekali dan kegagalan dilaporkan', async () => {
    prisma.manualOffDay.findUnique.mockResolvedValue({ id: 1 });
    prisma.userSchedule.upsert.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('putus'));
    const result = await rotationService.syncSchedulesForUserDates([
      { userId: RASYAH, date: d(DAY) }, { userId: String(RASYAH), date: DAY }, { userId: 3, date: DAY },
    ]);
    expect(result).toEqual({ synced: 1, failed: 1 });
  });

  test('pindah libur sendiri (SOLO): libur di workDate, masuk di offDate', async () => {
    prisma.offDayRequest.findMany.mockResolvedValue([
      { userId: RASYAH, targetUserId: null, offDate: d(DAY), workDate: d('2027-01-15'), mode: 'SOLO' },
    ]);
    await rotationService.syncSchedulesForUserDates([{ userId: RASYAH, date: DAY }, { userId: RASYAH, date: '2027-01-15' }]);
    const off = Object.fromEntries(prisma.userSchedule.upsert.mock.calls.map(([a]) => [a.create.date.toISOString().slice(0, 10), a.update.isOffDay]));
    expect(off).toEqual({ [DAY]: false, '2027-01-15': true });
  });
});
