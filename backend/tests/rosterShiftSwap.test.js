/** Tukar Shift 1 <-> 2: roster dibalik, rolling tiap Senin tetap jalan. */
jest.mock('../src/utils/database', () => {
  const write = (table, op) => jest.fn((args) => ({ table, op, ...args }));
  return {
    $disconnect: jest.fn(),
    $transaction: jest.fn().mockResolvedValue([]),
    position: { findUnique: jest.fn() },
    positionRoster: { findMany: jest.fn(), update: write('live', 'update') },
    positionRosterMonth: { findMany: jest.fn(), create: write('month', 'create'), update: write('month', 'update') },
    positionJobdesk: { findMany: jest.fn().mockResolvedValue([]) },
    rotationState: { findFirst: jest.fn().mockResolvedValue(null) },
    userSchedule: { findMany: jest.fn() },
    backupAssignment: { findMany: jest.fn() },
    shift: { findMany: jest.fn().mockResolvedValue([{ id: 1, name: 'Shift 1' }, { id: 3, name: 'Shift 2' }]) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
  };
});
const prisma = require('../src/utils/database');
const rotationService = require('../src/services/rotationService');
const { planSwap, applySwap } = require('../src/services/rosterShiftSwapService');

const [NURUL, RASYA, HASNI, KASMA, PT] = [1, 2, 3, 4, 5];
const TODAY = '2027-01-02'; // Sabtu; minggu berjalan mulai Senin 28 Des
const rows = (shifts) => shifts.map((rosterShift, i) => ({ id: 100 + i, userId: i + 1, orderIndex: i, rosterShift }));
const written = () => prisma.$transaction.mock.calls[0][0];
const shiftsWritten = (table, op) => written().filter((w) => w.table === table && w.op === op).map((w) => w.data.rosterShift);

let snapshots;
beforeEach(() => {
  prisma.$transaction.mockClear();
  snapshots = {};
  prisma.position.findUnique.mockResolvedValue({ id: 1, name: 'Dapur', scheduleAllWorking: true });
  prisma.positionRoster.findMany.mockResolvedValue(rows([1, 1, 2, 2, 3]));
  prisma.positionRosterMonth.findMany.mockImplementation(async ({ where }) => snapshots[where.month] || []);
  prisma.userSchedule.findMany.mockResolvedValue([]);
  prisma.backupAssignment.findMany.mockResolvedValue([]);
});

test('4 Januari Kasma & Hasni Shift 1, lalu tetap bertukar tiap Senin; part time tetap', async () => {
  const plan = await planSwap(1, '2027-01', TODAY);
  expect(plan.scope).toBe('LIVE');
  expect(plan.weeks.map((w) => [w.weekStart, w.shift1UserIds, w.shift2UserIds, w.shift3UserIds])).toEqual([
    ['2027-01-04', [HASNI, KASMA], [NURUL, RASYA], [PT]],
    ['2027-01-11', [NURUL, RASYA], [HASNI, KASMA], [PT]],
    ['2027-01-18', [HASNI, KASMA], [NURUL, RASYA], [PT]],
    ['2027-01-25', [NURUL, RASYA], [HASNI, KASMA], [PT]],
  ]);
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

test('terapkan: roster berjalan dibalik dan minggu 28 Des dibekukan di roster Desember', async () => {
  const before = (await rotationService.getPosition(1, '2026-12-28')).rotationPreview;
  const result = await applySwap(1, '2027-01', [KASMA, HASNI], TODAY);
  expect(result.weeks).toEqual(['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25']);
  expect(shiftsWritten('live', 'update')).toEqual([2, 2, 1, 1, 3]);

  snapshots['2026-12'] = written().filter((w) => w.table === 'month').map((w) => w.data);
  expect(snapshots['2026-12'].every((r) => r.month === '2026-12')).toBe(true);
  prisma.positionRoster.findMany.mockResolvedValue(rows([2, 2, 1, 1, 3]));
  const after = (await rotationService.getPosition(1, '2026-12-28')).rotationPreview;
  expect([after.shift1UserIds, after.shift2UserIds]).toEqual([before.shift1UserIds, before.shift2UserIds]);
});

test('permintaan kedua dengan pratinjau lama ditolak, tidak terbalik lagi', async () => {
  prisma.positionRoster.findMany.mockResolvedValue(rows([2, 2, 1, 1, 3])); // sudah ditukar
  await expect(applySwap(1, '2027-01', [HASNI, KASMA], TODAY)).rejects.toMatchObject({ statusCode: 409 });
  await expect(applySwap(1, '2027-01', undefined, TODAY)).rejects.toMatchObject({ statusCode: 409 });
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

test('bulan dengan roster kustom dan bulan depan hanya mengubah roster bulan itu', async () => {
  snapshots['2027-01'] = rows([2, 1]);
  expect((await applySwap(1, '2027-01', [1], TODAY)).scope).toBe('MONTH');
  expect(shiftsWritten('month', 'update')).toEqual([1, 2]);
  expect(written()).toHaveLength(2);

  prisma.$transaction.mockClear();
  await applySwap(1, '2027-02', [HASNI, KASMA], TODAY);
  expect(shiftsWritten('month', 'create')).toEqual([2, 2, 1, 1, 3]);
  expect(written()).toHaveLength(5);
});

test('roster lama tanpa pilihan shift ikut dibalik dari pembagian Senin pertamanya', async () => {
  prisma.positionRoster.findMany.mockResolvedValue(rows([null, null, null, null]));
  const before = (await rotationService.getPosition(1, undefined, '2027-01')).rotationPreview;
  const plan = await planSwap(1, '2027-01', TODAY);
  expect(plan.weeks[0].shift1UserIds).toEqual(before.shift2UserIds);
  expect(plan.weeks[1].shift1UserIds).toEqual(before.shift1UserIds);
});

test('minggu yang sudah mulai tidak digenerate ulang; bulan yang sudah lewat ditolak', async () => {
  const { weeks } = await planSwap(1, '2027-01', '2027-01-13');
  expect(weeks.map((w) => w.willChange)).toEqual([false, false, true, true]);
  expect((await applySwap(1, '2027-01', [HASNI, KASMA], '2027-01-13')).weeks).toEqual(['2027-01-18', '2027-01-25']);
  await expect(planSwap(1, '2027-01', '2027-01-26')).rejects.toMatchObject({ statusCode: 400 });
  await expect(planSwap(1, '2027-13', TODAY)).rejects.toMatchObject({ statusCode: 400 });
});

test('edit manual dan backup yang shift-nya jadi tidak cocok dilaporkan', async () => {
  const d = (iso) => new Date(`${iso}T00:00:00Z`);
  prisma.userSchedule.findMany.mockResolvedValue([
    { userId: NURUL, date: d('2027-01-05'), shiftId: 1 }, // setelah tukar: Shift 2 -> tidak cocok
    { userId: HASNI, date: d('2027-01-05'), shiftId: 1 }, // sudah cocok
    { userId: RASYA, date: d('2027-01-06'), shiftId: 1 }, // sedang backup posisi lain
  ]);
  prisma.backupAssignment.findMany.mockResolvedValue([
    { date: d('2027-01-06'), absentUserId: 50, backupUserId: RASYA, absentPositionId: 2, shiftNumber: 1 },
    { date: d('2027-01-07'), absentUserId: KASMA, backupUserId: 60, absentPositionId: 1, shiftNumber: 2 },
  ]);
  const plan = await planSwap(1, '2027-01', TODAY);
  expect(plan.manualDays).toEqual([{ date: '2027-01-05', userId: NURUL, shiftNumber: 1 }]);
  expect(plan.backups).toEqual([{ date: '2027-01-07', absentUserId: KASMA, backupUserId: 60, shiftNumber: 2 }]);
});
