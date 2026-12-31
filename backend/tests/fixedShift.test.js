/** Shift tetap per pegawai di roster rotasi (perhitungan murni, tanpa DB). */
jest.mock('../src/utils/database', () => ({
  $disconnect: jest.fn(),
  position: { findUnique: jest.fn() },
  positionRoster: { findMany: jest.fn().mockResolvedValue([]) },
  positionJobdesk: { findMany: jest.fn().mockResolvedValue([]) },
  rotationState: { findFirst: jest.fn().mockResolvedValue(null) },
}));
const prisma = require('../src/utils/database');
const service = require('../src/services/rotationService');

const KITCHEN = { scheduleAllWorking: true };
const ANCHOR = { anchorWeekStart: new Date('2026-12-28T00:00:00Z'), anchorIndex: 0 };
const WEEKS = ['2026-12-28', '2027-01-04', '2027-01-11', '2027-01-18', '2027-01-25', '2027-02-01'];
const roster = (fixed) => fixed.map((fixedShift, i) => ({ userId: i + 1, fixedShift }));
const shift1 = (position, fixed) => WEEKS.map((w) => {
  const p = service.buildRotationPreview(position, roster(fixed), w, ANCHOR);
  // Setiap pegawai selalu muncul tepat satu kali.
  expect([...p.shift1UserIds, ...p.shift2UserIds].sort()).toEqual(fixed.map((_, i) => i + 1));
  expect([p.shift1Count, p.shift2Count]).toEqual([p.shift1UserIds.length, p.shift2UserIds.length]);
  return p.shift1UserIds;
});

test('tanpa shift tetap: rotasi lama tidak berubah', () => {
  expect(shift1(KITCHEN, [null, null, null, null, null]).slice(0, 4)).toEqual([[1, 2, 3], [4, 5, 1], [2, 3, 4], [5, 1, 2]]);
  expect(shift1({ shift1Capacity: 1 }, [null, null, null]).slice(0, 4)).toEqual([[1], [2], [3], [1]]);
});

test('pegawai tetap tidak pernah pindah, sisanya bergilir sama rata', () => {
  const weeks = shift1(KITCHEN, [1, 2, null, null, null]); // target 3/2 → 2 slot rotasi untuk 3 orang
  weeks.forEach((ids) => {
    expect(ids).toContain(1);
    expect(ids).not.toContain(2);
    expect(ids).toHaveLength(3);
  });
  [3, 4, 5].forEach((id) => expect(weeks.filter((ids) => ids.includes(id))).toHaveLength(4));
});

test('pegawai tetap melebihi target dan semua dikunci', () => {
  shift1(KITCHEN, [1, 1, 1, 1, null]).forEach((ids) => expect(ids).toEqual([1, 2, 3, 4]));
  shift1(KITCHEN, [2, 2, 2]).forEach((ids) => expect(ids).toEqual([]));
});

test('roster kosong tidak error', () => {
  expect(service.buildRotationPreview(KITCHEN, [], WEEKS[0])).toMatchObject({ shift1UserIds: [], shift2UserIds: [] });
});

test('nilai shift tetap selain 1/2 ditolak', async () => {
  prisma.position.findUnique.mockResolvedValue({ id: 1, name: 'Dapur', ...KITCHEN });
  await expect(service.setRoster(1, [{ userId: 1, fixedShift: 3 }])).rejects.toMatchObject({ statusCode: 400 });
});
