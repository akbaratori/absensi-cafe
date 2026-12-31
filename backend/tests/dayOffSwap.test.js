/** Tukar libur dari Jadwal Lengkap. Prisma di-mock (tanpa DB). */
jest.mock('../src/utils/database', () => {
  const many = () => ({ findMany: jest.fn() });
  return {
    user: many(), weeklySchedule: many(), userSchedule: { findMany: jest.fn(), upsert: jest.fn() }, leave: many(),
    publicHoliday: many(), backupAssignment: many(), offDayRequest: many(), shiftSwap: many(), attendance: many(),
    shift: many(), positionRoster: many(), employeeReplacement: many(),
    manualOffDay: { findMany: jest.fn(), deleteMany: jest.fn(), createMany: jest.fn() },
    notification: { createMany: jest.fn() },
    $transaction: jest.fn(),
    $disconnect: jest.fn(),
  };
});
const prisma = require('../src/utils/database');
const rotationService = require('../src/services/rotationService');
const dayOffSwapService = require('../src/services/dayOffSwapService');
const { offDaysOfRequest } = require('../src/utils/approvedOffDays');

const d = (iso) => new Date(`${iso}T00:00:00.000Z`);
const HASNI = 1, NURUL = 2;
const TODAY = '2027-01-01';
const INPUT = { userAId: HASNI, dateA: '2027-01-05', userBId: NURUL, dateB: '2027-01-13' };
const row = (userId, date, shiftId, kitchenStation) => ({
  userId, date: d(date), shiftId, isOffDay: !shiftId, isManualOverride: false, kitchenStation, temporaryDepartment: null,
  shift: shiftId ? { name: shiftId === 3 ? 'Shift 2' : 'Shift 1' } : null,
});
const week = (userId, positionId = 2) => ['2027-01-04', '2027-01-11'].map((m) => (
  { userId, positionId, weekStart: d(m), shiftNumber: 1 }));

beforeEach(() => {
  jest.resetAllMocks();
  Object.values(prisma).forEach((model) => model.findMany?.mockResolvedValue([]));
  prisma.user.findMany.mockResolvedValue([
    { id: HASNI, fullName: 'Hasni', isActive: true, offDay: null }, { id: NURUL, fullName: 'Nurul', isActive: true, offDay: null },
  ]);
  prisma.shift.findMany.mockResolvedValue([{ id: 1, name: 'Shift 1' }, { id: 3, name: 'Shift 2' }]);
  prisma.weeklySchedule.findMany.mockResolvedValue([...week(HASNI), ...week(NURUL)]);
  prisma.userSchedule.findMany.mockResolvedValue([
    row(HASNI, '2027-01-05', null, null), row(NURUL, '2027-01-05', 3, 'Main Cook'),
    row(HASNI, '2027-01-13', 1, 'Runner + Helper'), row(NURUL, '2027-01-13', null, null),
  ]);
  prisma.manualOffDay.deleteMany.mockResolvedValue({ count: 1 });
  prisma.notification.createMany.mockResolvedValue({ count: 2 });
  prisma.$transaction.mockImplementation((fn) => fn(prisma));
  jest.spyOn(rotationService, 'syncKitchenJobdeskLogs').mockResolvedValue();
});

test('shift dan jobdesk yang libur pindah ke penggantinya di kedua tanggal', async () => {
  await dayOffSwapService.apply(INPUT, TODAY);
  const saved = prisma.userSchedule.upsert.mock.calls.map(([{ where, update, create }]) => {
    expect(create).toMatchObject(update);
    const { userId, date } = where.userId_date;
    return [userId, date.toISOString().slice(0, 10), update.isOffDay, update.shiftId, update.kitchenStation, update.isManualOverride];
  });
  expect(saved).toEqual([
    [HASNI, '2027-01-05', false, 3, 'Main Cook', true],
    [NURUL, '2027-01-05', true, null, null, true],
    [NURUL, '2027-01-13', false, 1, 'Runner + Helper', true],
    [HASNI, '2027-01-13', true, null, null, true],
  ]);
  expect(prisma.manualOffDay.createMany.mock.calls.map(([a]) => a.data[0])).toEqual([
    { userId: NURUL, date: d('2027-01-05'), weekStart: d('2027-01-04') },
    { userId: HASNI, date: d('2027-01-13'), weekStart: d('2027-01-11') },
  ]);
  expect(rotationService.syncKitchenJobdeskLogs.mock.calls[0][0]).toHaveLength(4);
  expect(prisma.notification.createMany.mock.calls[0][0].data.map((n) => n.userId).sort()).toEqual([HASNI, NURUL]);
});

test('pratinjau tidak menyimpan, dan urutan tanggal boleh terbalik', async () => {
  const plan = await dayOffSwapService.preview(
    { userAId: NURUL, dateA: '2027-01-13', userBId: HASNI, dateB: '2027-01-05' }, TODAY);
  expect(plan.days.map((x) => [x.date, x.offUserName, x.workUserName, x.jobdesk])).toEqual([
    ['2027-01-05', 'Nurul', 'Hasni', 'Main Cook'], ['2027-01-13', 'Hasni', 'Nurul', 'Runner + Helper'],
  ]);
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

test.each([
  ['beda posisi', () => prisma.weeklySchedule.findMany.mockResolvedValue([...week(HASNI), ...week(NURUL, 9)]), 'posisi yang sama'],
  ['ada backup', () => prisma.backupAssignment.findMany.mockResolvedValue([{ date: d('2027-01-05') }]), 'Hapus backup'],
  ['cuti', () => prisma.leave.findMany.mockResolvedValue([{ userId: HASNI, startDate: d('2027-01-05'), endDate: d('2027-01-06') }]), 'cuti'],
  ['libur nasional', () => prisma.publicHoliday.findMany.mockResolvedValue([{ date: d('2027-01-13') }]), 'libur nasional'],
  ['pengajuan menunggu', () => prisma.offDayRequest.findMany.mockResolvedValue([{ id: 1, userId: 1, targetUserId: 2, offDate: d('2027-01-05'), workDate: d('2027-01-13') }]), 'menunggu'],
  ['tukar shift', () => prisma.shiftSwap.findMany.mockResolvedValue([{ date: d('2027-01-05') }]), 'tukar shift'],
  ['sudah absen', () => prisma.attendance.findMany.mockResolvedValue([{ userId: NURUL }]), 'sudah absen'],
])('ditolak: %s', async (_, arrange, message) => {
  arrange();
  await expect(dayOffSwapService.apply(INPUT, TODAY)).rejects.toThrow(message);
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

test('ditolak bila tanggalnya bukan hari libur, sudah lewat, atau isian salah', async () => {
  await expect(dayOffSwapService.preview({ ...INPUT, dateA: '2027-01-13', dateB: '2027-01-05' }, TODAY)).rejects.toThrow('tidak libur');
  await expect(dayOffSwapService.preview(INPUT, '2027-01-06')).rejects.toThrow('sudah lewat');
  await expect(dayOffSwapService.preview({ ...INPUT, userBId: HASNI }, TODAY)).rejects.toThrow('berbeda');
  await expect(dayOffSwapService.preview({ ...INPUT, dateB: '2027-02-30' }, TODAY)).rejects.toThrow('tidak valid');
});

test('tukar libur yang disetujui: pemohon libur di workDate, rekan di offDate', async () => {
  const r = { userId: HASNI, targetUserId: NURUL, offDate: d('2027-01-05'), workDate: d('2027-01-13'), mode: 'PAIR' };
  const swapped = [{ userId: HASNI, date: '2027-01-13' }, { userId: NURUL, date: '2027-01-05' }];
  expect(offDaysOfRequest(r)).toEqual(swapped);
  expect(offDaysOfRequest({ ...r, targetUserId: null })).toEqual([{ userId: HASNI, date: '2027-01-05' }]);
  expect(offDaysOfRequest({ ...r, targetUserId: null, mode: 'SOLO' })).toEqual([{ userId: HASNI, date: '2027-01-13' }]);

  prisma.offDayRequest.findMany.mockResolvedValue([r]);
  prisma.positionRoster.findMany.mockResolvedValue([{ userId: HASNI }, { userId: NURUL }]);
  prisma.userSchedule.findMany.mockResolvedValue([]);
  expect(await rotationService.getAllOffDayEntries(d('2027-01-01'), d('2027-01-31'))).toEqual(swapped);
});
