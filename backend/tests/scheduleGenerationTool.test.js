/**
 * Tanya AI menyiapkan generate jadwal bulanan. Database dipalsukan. Yang diuji:
 * hanya membaca, minggu yang dipilih, pembagian shift dari generator, peringatan.
 */
jest.mock('../src/utils/database', () => {
  const fn = (value) => jest.fn().mockResolvedValue(value);
  return {
    $executeRawUnsafe: fn(0),
    $queryRawUnsafe: fn([{ cnt: 1, c: 1 }]),
    $disconnect: jest.fn(),
    position: { findMany: jest.fn() },
    positionRosterMonth: { findMany: fn([]) },
    positionRoster: { findMany: jest.fn() },
    rotationState: { findFirst: fn(null) },
    employeeReplacement: { findMany: fn([]) },
    user: { findMany: jest.fn() },
    leave: { findMany: fn([]) },
    offDayRequest: { findMany: fn([]) },
    publicHoliday: { findMany: fn([]) },
    manualOffDay: { findMany: jest.fn() },
    userSchedule: { findMany: fn([]), count: jest.fn() },
  };
});
const prisma = require('../src/utils/database');
const { HANDLERS } = require('../src/services/scheduleGenerationTool');

const run = (args, today = '2027-01-13') => HANDLERS.siapkan_jadwal_bulanan(args, { today });
const NAMES = ['Ani', 'Budi', 'Cici', 'Dodi'];

beforeEach(() => {
  prisma.position.findMany.mockResolvedValue([
    { id: 1, name: 'Bar', shift1Capacity: 2, shift2Capacity: 2 },
    { id: 2, name: 'Dapur', scheduleAllWorking: true },
  ]);
  prisma.positionRoster.findMany.mockImplementation(async ({ where }) => (
    where.positionId === 1 ? NAMES.map((n, i) => ({ userId: i + 1, orderIndex: i })) : []
  ));
  prisma.user.findMany.mockResolvedValue(NAMES.map((fullName, i) => ({ id: i + 1, fullName, isActive: i !== 3, offDay: 0 })));
  prisma.manualOffDay.findMany.mockResolvedValue([1, 2, 4].map((userId) => ({ userId, date: new Date('2027-02-03T00:00:00Z') })));
  prisma.userSchedule.count.mockImplementation(async ({ where }) => (where.isManualOverride ? 3 : 20));
});

it('menyusun semua minggu bulan depan dengan rotasi bergantian', async () => {
  const { source } = await run({ bulan: '2027-02', posisi: 'bar' });
  expect(source.weeks).toEqual(['2027-02-01', '2027-02-08', '2027-02-15', '2027-02-22']);
  expect(source.positions).toHaveLength(1);
  expect(source.positions[0].weeks.slice(0, 2)).toEqual([
    { weekStart: '2027-02-01', shift1: ['Ani', 'Budi'], shift2: ['Cici', 'Dodi'] },
    { weekStart: '2027-02-08', shift1: ['Cici', 'Dodi'], shift2: ['Ani', 'Budi'] },
  ]);
});

it('memberi peringatan: tanpa libur, nonaktif, jadwal lama, jadwal manual, roster kosong', async () => {
  const text = (await run({ bulan: '2027-02' })).source.warnings.join('\n');
  expect(text).toMatch(/Roster Dapur masih kosong/);
  expect(text).toMatch(/Belum punya hari libur.*: Cici\./);
  expect(text).toMatch(/nonaktif.*Dodi/);
  expect(text).toMatch(/20 jadwal otomatis/);
  expect(text).toMatch(/3 jadwal yang pernah diubah manual/);
});

it('bulan berjalan: minggu yang sudah lewat tidak disentuh', async () => {
  const { source } = await run({ bulan: '2027-01', posisi: 'Bar' });
  expect(source.weeks).toEqual(['2027-01-11', '2027-01-18', '2027-01-25']);
  expect(source.warnings.join('\n')).toMatch(/Minggu berjalan/);
});

it.each([
  [{ bulan: '2026-12' }, /sudah lewat/],
  [{ bulan: 'Februari' }, /YYYY-MM/],
  [{ bulan: '2029-01' }, /ke depan/],
  [{ bulan: '2027-02', posisi: 'kasir' }, /Pilihan: Bar, Dapur/],
  [{ bulan: '2027-02', posisi: 'kitchen' }, /Roster Dapur masih kosong/],
])('menolak %j', async (args, message) => {
  await expect(run(args)).rejects.toThrow(message);
});
