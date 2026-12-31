/** Shift per pegawai di roster: 1/2 rolling, 3 part time (perhitungan murni, tanpa DB). */
jest.mock('../src/utils/database', () => ({
  $disconnect: jest.fn(),
  position: { findUnique: jest.fn() },
  positionRoster: { findMany: jest.fn().mockResolvedValue([]) },
  positionRosterMonth: { findMany: jest.fn().mockResolvedValue([]) },
  positionJobdesk: { findMany: jest.fn().mockResolvedValue([]) },
  rotationState: { findFirst: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
  employeeReplacement: { findMany: jest.fn().mockResolvedValue([]) },
  weeklySchedule: { deleteMany: jest.fn(), createMany: jest.fn() },
  userSchedule: { findMany: jest.fn().mockResolvedValue([]), deleteMany: jest.fn(), createMany: jest.fn() },
  shift: { findMany: jest.fn(), create: jest.fn() },
}));
const prisma = require('../src/utils/database');
const service = require('../src/services/rotationService');

const KITCHEN = { scheduleAllWorking: true };
const ANCHOR = { anchorWeekStart: new Date('2026-12-28T00:00:00Z'), anchorIndex: 0 };
const JANUARY = ['2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25'];
const roster = (shifts) => shifts.map((rosterShift, i) => ({ userId: i + 1, orderIndex: i, rosterShift }));
const plan = (position, shifts, weeks = JANUARY) => weeks.map((w) => {
  const p = service.buildRotationPreview(position, roster(shifts), w, ANCHOR);
  // Setiap pegawai selalu muncul tepat satu kali.
  expect([...p.shift1UserIds, ...p.shift2UserIds, ...p.shift3UserIds].sort()).toEqual(shifts.map((_, i) => i + 1));
  expect([p.shift1Count, p.shift2Count]).toEqual([p.shift1UserIds.length, p.shift2UserIds.length]);
  return [p.shift1UserIds, p.shift2UserIds, p.shift3UserIds];
});

test('roster lama tanpa pilihan: rotasi antrian tidak berubah', () => {
  const s1 = (pos, r) => plan(pos, r, ['2026-12-28', ...JANUARY]).map(([a]) => a).slice(0, 4);
  expect(s1(KITCHEN, [null, null, null, null, null])).toEqual([[1, 2, 3], [4, 5, 1], [2, 3, 4], [5, 1, 2]]);
  expect(s1({ shift1Capacity: 1 }, [null, null, null])).toEqual([[1], [2], [3], [1]]);
});

test('rolling mulai dari pilihan admin lalu bertukar tiap minggu; part time tetap Shift 3', () => {
  expect(plan(KITCHEN, [1, 1, 2, 2, 3])).toEqual([
    [[1, 2], [3, 4], [5]], [[3, 4], [1, 2], [5]], [[1, 2], [3, 4], [5]], [[3, 4], [1, 2], [5]],
  ]);
  expect(plan({ shift1Capacity: 1 }, [2, 1])).toEqual([[[2], [1], []], [[1], [2], []], [[2], [1], []], [[1], [2], []]]);
});

test('tiap bulan mulai lagi dari pilihan admin di Senin pertamanya', () => {
  for (const monday of ['2027-02-01', '2027-03-01', '2027-04-05', '2027-05-03']) {
    expect(plan(KITCHEN, [1, 2], [monday])).toEqual([[[1], [2], []]]);
  }
});

test('part time tidak dihitung dalam antrian lama, dan pegawai tanpa pilihan mengisi shift yang kurang', () => {
  expect(plan(KITCHEN, [null, null, null, null, 3], ['2026-12-28', '2027-01-04']))
    .toEqual([[[1, 2], [3, 4], [5]], [[3, 4], [1, 2], [5]]]);
  expect(plan(KITCHEN, [1, null, null], ['2027-01-04'])).toEqual([[[1, 3], [2], []]]);
});

test('roster kosong atau hanya part time tidak error', () => {
  expect(service.buildRotationPreview(KITCHEN, [], JANUARY[0])).toMatchObject({ shift1UserIds: [], shift2UserIds: [], shift3UserIds: [] });
  expect(plan(KITCHEN, [3], [JANUARY[0]])).toEqual([[[], [], [1]]]);
});

test('pilihan selain 1/2/3 ditolak', async () => {
  prisma.position.findUnique.mockResolvedValue({ id: 1, name: 'Dapur', ...KITCHEN });
  await expect(service.setRoster(1, [{ userId: 1, rosterShift: 4 }])).rejects.toMatchObject({ statusCode: 400 });
});

test('generate menulis Shift 3 dan membuatnya (17:00-23:00) bila belum ada', async () => {
  prisma.position.findUnique.mockResolvedValue({ id: 1, name: 'Bar', shift1Capacity: 1 });
  prisma.position.count = jest.fn().mockResolvedValue(0);
  prisma.positionRoster.findMany.mockResolvedValue(roster([1, 2, 3]));
  prisma.shift.findMany.mockResolvedValue([{ id: 1, name: 'Shift 1' }, { id: 3, name: 'Shift 2' }]);
  prisma.shift.create.mockResolvedValue({ id: 9, name: 'Shift 3 (Part Time)' });
  jest.spyOn(service, 'getOffDayUserIds').mockResolvedValue(new Map([[3, new Set(['2027-01-06'])]]));
  await service.generateWeek(1, '2027-01-04', { skipGetSchedule: true });

  expect(prisma.shift.create.mock.calls[0][0].data).toMatchObject({ startTime: '17:00', endTime: '23:00' });
  expect(prisma.weeklySchedule.createMany.mock.calls[0][0].data.map((r) => [r.userId, r.shiftNumber])).toEqual([[1, 1], [2, 2], [3, 3]]);
  const partTime = prisma.userSchedule.createMany.mock.calls[0][0].data.filter((r) => r.userId === 3);
  expect(partTime).toHaveLength(7);
  expect(partTime.filter((r) => r.shiftId === 9)).toHaveLength(6);
  expect(partTime.find((r) => r.isOffDay).shiftId).toBeNull();
});
