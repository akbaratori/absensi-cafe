/**
 * offDay = 0 / null berarti "belum diatur". Dulu halaman Jadwal Lengkap
 * membacanya sebagai libur tiap Minggu, sehingga semua pegawai tercoret.
 */
jest.mock('../src/utils/database', () => ({
  $disconnect: jest.fn(),
  user: { findMany: jest.fn() },
  positionRoster: { findMany: jest.fn(), findFirst: jest.fn() },
  employeeReplacement: { findMany: jest.fn() },
  leave: { findMany: jest.fn() },
  offDayRequest: { findMany: jest.fn() },
  publicHoliday: { findMany: jest.fn() },
  manualOffDay: { findMany: jest.fn() },
  userSchedule: { findMany: jest.fn() },
}));
const prisma = require('../src/utils/database');
const rotationService = require('../src/services/rotationService');
const { isWeeklyOffDay } = require('../src/utils/weeklyOffDay');

const d = (iso) => new Date(`${iso}T00:00:00Z`);
const SENIN = d('2027-01-04');
const MINGGU = d('2027-01-10');
const week = Array.from({ length: 7 }, (_, i) => new Date(SENIN.getTime() + i * 86400000));

beforeEach(() => {
  Object.values(prisma).forEach((m) => m.findMany?.mockReset().mockResolvedValue([]));
  prisma.positionRoster.findMany.mockResolvedValue([1, 2, 3, 4].map((userId) => ({ userId })));
  prisma.user.findMany.mockResolvedValue([
    { id: 1, offDay: 0 }, { id: 2, offDay: null }, { id: 3, offDay: 5 }, { id: 4, offDay: 0 },
  ]);
  // Pegawai 4 memang diliburkan manual pada hari Minggu.
  prisma.manualOffDay.findMany.mockResolvedValue([{ userId: 4, date: MINGGU }]);
});

test('hanya 1-6 yang dianggap libur mingguan', () => {
  expect(isWeeklyOffDay(0, 0)).toBe(false);
  expect(isWeeklyOffDay(null, 0)).toBe(false);
  expect(isWeeklyOffDay(-1, 0)).toBe(false);
  expect(isWeeklyOffDay(5, 5)).toBe(true);
  expect(isWeeklyOffDay(5, 4)).toBe(false);
});

test('Jadwal Lengkap: Minggu bukan hari libur, kecuali diatur manual', async () => {
  const entries = await rotationService.getAllOffDayEntries(SENIN, MINGGU);
  expect(entries).toEqual([{ userId: 3, date: '2027-01-08' }, { userId: 4, date: '2027-01-10' }]);
});

test('tampilan Jadwal Lengkap sama dengan hari libur yang dipakai generate', async () => {
  const shown = (await rotationService.getAllOffDayEntries(SENIN, MINGGU)).map((e) => `${e.userId}|${e.date}`);
  const used = [...await rotationService.getOffDayUserIds(1, week)].flatMap(([id, set]) => [...set].map((iso) => `${id}|${iso}`));
  expect(shown.sort()).toEqual(used.sort());
});
