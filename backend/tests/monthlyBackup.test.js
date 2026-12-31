jest.mock('../src/utils/database', () => ({
  position: { findUnique: jest.fn() },
  weeklySchedule: { findMany: jest.fn(), findUnique: jest.fn(), deleteMany: jest.fn() },
  employeeReplacement: { findMany: jest.fn() },
  publicHoliday: { findMany: jest.fn() },
  backupAssignment: { findMany: jest.fn(), findUnique: jest.fn(), create: jest.fn() },
  user: { findMany: jest.fn(), findUnique: jest.fn() },
  userSchedule: { upsert: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
  positionRoster: { findMany: jest.fn() },
  positionJobdesk: { findMany: jest.fn() },
}));
const prisma = require('../src/utils/database');
const rotationService = require('../src/services/rotationService');
const { planMonth, validateAssignments, assignBackups } = require('../src/services/monthlyBackupService');
const backupController = require('../src/controllers/backupController');

const d = (iso) => new Date(`${iso}T00:00:00Z`);
const GIO = 1, BASO = 2, WULAN = 3, JULI = 4;
const TODAY = '2026-12-20';
let off;

beforeEach(() => {
  jest.resetAllMocks();
  off = { [GIO]: ['2027-01-05', '2027-01-12'], [BASO]: ['2027-01-07'], [WULAN]: ['2027-01-12'] };
  prisma.position.findUnique.mockResolvedValue({ id: 1, name: 'Bar' });
  prisma.weeklySchedule.findMany.mockResolvedValue(
    ['2026-12-28', '2027-01-04', '2027-01-11', '2027-01-18'].flatMap((m) => [
      { userId: GIO, weekStart: d(m), shiftNumber: 1 },
      { userId: BASO, weekStart: d(m), shiftNumber: 2 },
    ]),
  );
  prisma.employeeReplacement.findMany.mockResolvedValue([]);
  prisma.publicHoliday.findMany.mockResolvedValue([]);
  prisma.backupAssignment.findMany.mockResolvedValue([]);
  prisma.user.findMany.mockResolvedValue(
    [[GIO, 'Gio'], [BASO, 'Baso'], [WULAN, 'Wulan'], [JULI, 'Juli']]
      .map(([id, fullName]) => ({ id, fullName, isActive: true, role: 'EMPLOYEE' })),
  );
  jest.spyOn(rotationService, 'getOffDayUserIds').mockImplementation(
    async () => new Map(Object.entries(off).map(([id, days]) => [Number(id), new Set(days)])),
  );
});

const picks = (plan) => plan.slots.map((s) => [s.date, s.absentUserId, s.shiftNumber, s.backupUserId]);

test('mengisi hari libur, melewati hari pegawai backup sendiri libur, dan memberi tahu minggu kosong', async () => {
  const plan = await planMonth(1, '2027-01', ['3'], TODAY);
  expect(picks(plan)).toEqual([
    ['2027-01-05', GIO, 1, WULAN],
    ['2027-01-07', BASO, 2, WULAN],
    ['2027-01-12', GIO, 1, null],
  ]);
  expect(plan.missingWeeks).toEqual(['2027-01-25']);
});

test('hari yang sudah lewat dan libur nasional tidak ikut', async () => {
  prisma.publicHoliday.findMany.mockResolvedValue([{ date: d('2027-01-07') }]);
  expect(picks(await planMonth(1, '2027-01', [JULI], '2027-01-06'))).toEqual([['2027-01-12', GIO, 1, JULI]]);
  await expect(planMonth(1, '2027-01', [], '2027-02-01')).rejects.toThrow('sudah lewat');
});

test('backup yang sudah ada dipertahankan', async () => {
  prisma.backupAssignment.findMany.mockResolvedValue([
    { id: 9, date: d('2027-01-05'), absentUserId: GIO, backupUserId: JULI },
  ]);
  const [first] = (await planMonth(1, '2027-01', [WULAN], TODAY)).slots;
  expect(first).toMatchObject({ backupUserId: null, existing: { id: 9, backupName: 'Juli' } });
});

test('menolak anggota posisi itu sendiri dan jadwal yang belum dibuat', async () => {
  await expect(planMonth(1, '2027-01', [GIO], TODAY)).rejects.toThrow('dari luar jadwal Bar');
  prisma.weeklySchedule.findMany.mockResolvedValue([]);
  await expect(planMonth(1, '2027-01', [], TODAY)).rejects.toThrow('belum dibuat');
});

test('dibagi rata dan satu orang tidak dobel di hari yang sama', () => {
  const slot = (date, absentUserId) => ({ date, absentUserId, existing: null });
  const out = assignBackups([slot('a', 1), slot('a', 2), slot('a', 5), slot('b', 1), slot('c', 1)], [3, 4], () => false);
  expect(out.map((s) => s.backupUserId)).toEqual([3, 4, null, 3, 4]);
});

test('simpan: shift diambil dari server, pilihan yang tidak sah ditolak', async () => {
  const ok = { date: '2027-01-07', absentUserId: BASO, backupUserId: WULAN, shiftNumber: 1 };
  expect(await validateAssignments(1, '2027-01', [ok], TODAY)).toEqual([{ ...ok, shiftNumber: 2 }]);
  for (const bad of [
    [{ ...ok, date: '2027-01-08' }],
    [{ date: '2027-01-12', absentUserId: GIO, backupUserId: WULAN }],
    [ok, ok],
  ]) await expect(validateAssignments(1, '2027-01', bad, TODAY)).rejects.toThrow('sudah berubah');
  await expect(validateAssignments(1, '2027-01', Array(9).fill(ok), TODAY)).rejects.toThrow('Maksimal 8');
});

test('backup dari Dapur hanya off di hari itu, jadwal mingguannya tidak dihapus', async () => {
  prisma.user.findUnique.mockResolvedValue({ id: WULAN, isActive: true, department: 'KITCHEN' });
  prisma.positionRoster.findMany.mockResolvedValue([]);
  prisma.positionJobdesk.findMany.mockResolvedValue([]);
  prisma.userSchedule.findMany.mockResolvedValue([]);
  await backupController._saveBackup({ date: '2027-01-05', absentUserId: GIO, backupUserId: WULAN, absentPositionId: 1, shiftNumber: 1 });
  expect(prisma.backupAssignment.create).toHaveBeenCalledTimes(1);
  expect(prisma.weeklySchedule.deleteMany).not.toHaveBeenCalled();
  expect(prisma.userSchedule.upsert.mock.calls[0][0].where.userId_date).toEqual({ userId: WULAN, date: d('2027-01-05') });
});

test('pegawai dapur ditandai libur di dapur hanya bila membackup posisi lain', async () => {
  prisma.user.findUnique.mockImplementation(async ({ where }) => ({ id: where.id, fullName: 'X', department: 'KITCHEN', isActive: true }));
  prisma.backupAssignment.findUnique.mockResolvedValue(null);
  prisma.backupAssignment.create.mockImplementation(async ({ data }) => data);
  prisma.positionRoster.findMany.mockResolvedValue([]);
  prisma.positionJobdesk.findMany.mockResolvedValue([]);
  prisma.userSchedule.findMany.mockResolvedValue([]);
  const save = () => backupController._saveBackup({
    date: '2027-01-10', absentUserId: BASO, backupUserId: WULAN, absentPositionId: 1, shiftNumber: 2,
  });

  prisma.weeklySchedule.findUnique.mockResolvedValue({ shiftNumber: 1 }); // posisinya sendiri
  await save();
  expect(prisma.userSchedule.upsert).not.toHaveBeenCalled();

  prisma.weeklySchedule.findUnique.mockResolvedValue(null);
  await save();
  expect(prisma.userSchedule.upsert.mock.calls[0][0].update).toEqual({ isOffDay: true, isManualOverride: true });
});

test('backup harian menyimpan shift yang dikirim, atau shift pegawai yang absen minggu itu', async () => {
  prisma.user.findUnique.mockImplementation(async ({ where }) => ({ id: where.id, fullName: 'X', department: 'BAR', isActive: true }));
  prisma.backupAssignment.findUnique.mockResolvedValue(null);
  prisma.backupAssignment.create.mockImplementation(async ({ data }) => data);
  prisma.positionRoster.findMany.mockResolvedValue([]);
  prisma.positionJobdesk.findMany.mockResolvedValue([]);
  prisma.userSchedule.findMany.mockResolvedValue([]);
  const save = (extra) => backupController._saveBackup({
    date: '2027-01-10', absentUserId: BASO, backupUserId: WULAN, absentPositionId: 1, ...extra,
  });

  expect((await save({ shiftNumber: 2 })).shiftNumber).toBe(2);
  expect(prisma.weeklySchedule.findUnique).not.toHaveBeenCalled();

  prisma.weeklySchedule.findUnique.mockResolvedValue({ shiftNumber: 2 });
  expect((await save()).shiftNumber).toBe(2);
  // Minggu 10 Januari masih milik minggu yang mulai Senin 4 Januari.
  expect(prisma.weeklySchedule.findUnique.mock.calls[0][0].where.positionId_weekStart_userId)
    .toEqual({ positionId: 1, weekStart: d('2027-01-04'), userId: BASO });

  prisma.weeklySchedule.findUnique.mockResolvedValue(null);
  expect((await save()).shiftNumber).toBe(1);
});
