/** Persetujuan tukar libur pegawai: jobdesk pindah ke penggantinya. Tanpa DB. */
jest.mock('../src/utils/database', () => ({
  offDayRequest: { findUnique: jest.fn(), update: jest.fn() },
  user: { findUnique: jest.fn() },
  backupAssignment: { findFirst: jest.fn() },
  userSchedule: { findUnique: jest.fn(), upsert: jest.fn(), updateMany: jest.fn() },
  weeklySchedule: { findMany: jest.fn() },
  manualOffDay: { deleteMany: jest.fn() },
  notification: { create: jest.fn() },
  $transaction: jest.fn(),
  $disconnect: jest.fn(),
}));
const prisma = require('../src/utils/database');
const rotationService = require('../src/services/rotationService');
const offDayService = require('../src/services/offDayService');

const d = (iso) => new Date(`${iso}T00:00:00.000Z`);
const HASNI = 1, NURUL = 2;
const OFF = '2027-01-05', WORK = '2027-01-13';
let stations, positionOf;

beforeEach(() => {
  jest.resetAllMocks();
  stations = { [`${NURUL}|${OFF}`]: 'Main Cook', [`${HASNI}|${WORK}`]: 'Runner + Helper' };
  positionOf = { [HASNI]: 2, [NURUL]: 2 };
  prisma.offDayRequest.findUnique.mockResolvedValue({
    id: 9, userId: HASNI, targetUserId: NURUL, offDate: d(OFF), workDate: d(WORK), mode: 'PAIR', status: 'PENDING_APPROVAL',
  });
  prisma.user.findUnique.mockResolvedValue({ shiftId: 1 });
  prisma.userSchedule.findUnique.mockImplementation(async ({ where: { userId_date: k } }) => {
    const kitchenStation = stations[`${k.userId}|${k.date.toISOString().slice(0, 10)}`] || null;
    return { shiftId: k.userId === NURUL ? 3 : 1, kitchenStation };
  });
  prisma.weeklySchedule.findMany.mockImplementation(async () => [HASNI, NURUL].flatMap((userId) =>
    ['2027-01-04', '2027-01-11'].map((m) => ({ userId, positionId: positionOf[userId], weekStart: d(m) }))));
  prisma.$transaction.mockImplementation((fn) => fn(prisma));
  jest.spyOn(rotationService, 'syncKitchenJobdeskLogs').mockResolvedValue();
  jest.spyOn(rotationService, 'distributeKitchenJobdesksForDates').mockResolvedValue();
});

const saved = () => prisma.userSchedule.upsert.mock.calls.map(([{ where: { userId_date: k }, update }]) =>
  [k.userId, k.date.toISOString().slice(0, 10), update.isOffDay, update.kitchenStation]);

test('satu posisi: jobdesk pindah, tetap terkunci, tidak dibagi ulang', async () => {
  await offDayService.approveByAdmin(9, 99, 'APPROVE');
  expect(saved()).toEqual([
    [HASNI, OFF, false, 'Main Cook'], [NURUL, OFF, true, null],
    [HASNI, WORK, true, null], [NURUL, WORK, false, 'Runner + Helper'],
  ]);
  expect(rotationService.syncKitchenJobdeskLogs.mock.calls[0][0]).toHaveLength(4);
  expect(rotationService.distributeKitchenJobdesksForDates).not.toHaveBeenCalled();
  expect(prisma.userSchedule.updateMany).not.toHaveBeenCalled();
});

test('hari yang ada tugas backup tidak bisa diajukan maupun disetujui', async () => {
  prisma.backupAssignment.findFirst.mockResolvedValue({ date: d(OFF) });
  prisma.user.findUnique.mockResolvedValue({ id: NURUL, fullName: 'Nurul', isActive: true });
  await expect(offDayService.approveByAdmin(9, 99, 'APPROVE')).rejects.toThrow('tugas backup');
  await expect(offDayService.createRequest(HASNI, { targetUserId: NURUL, offDate: '2099-01-05', workDate: '2099-01-13' }))
    .rejects.toThrow('tugas backup');
  expect(prisma.$transaction).not.toHaveBeenCalled();
});

test.each([
  ['beda posisi', () => { positionOf[NURUL] = 5; }],
  ['jobdesk belum ada', () => { stations = {}; }],
])('%s: dibagi ulang otomatis seperti sebelumnya', async (_, arrange) => {
  arrange();
  await offDayService.approveByAdmin(9, 99, 'APPROVE');
  expect(saved().every((row) => row[3] === undefined)).toBe(true);
  expect(rotationService.syncKitchenJobdeskLogs).not.toHaveBeenCalled();
  expect(rotationService.distributeKitchenJobdesksForDates).toHaveBeenCalledTimes(1);
  expect(prisma.userSchedule.updateMany).toHaveBeenCalledTimes(4);
});
