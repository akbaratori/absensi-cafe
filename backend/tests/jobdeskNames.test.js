/**
 * Daftar jobdesk Dapur memuat nama gabungan sekaligus satuannya, sehingga dulu
 * tertulis "Checker + Plating + Dishwasher + Plating + Checker + Dishwasher".
 */
jest.mock('../src/utils/database', () => ({
  $disconnect: jest.fn(),
  userSchedule: { findUnique: jest.fn(), findMany: jest.fn() },
  positionRoster: { findMany: jest.fn() },
  positionJobdesk: { findMany: jest.fn() },
}));
const prisma = require('../src/utils/database');
const { joinJobdesks, splitJobdesk } = require('../src/utils/jobdesk');
const rotationService = require('../src/services/rotationService');
const backupController = require('../src/controllers/backupController');

const LIST = [
  'Main Cook / Support Cook', 'Support + Helper', 'Checker + Plating + Dishwasher', 'Runner + Helper',
  'Main Cook', 'Support', 'Plating', 'Runner', 'Helper', 'Checker', 'Dishwasher',
];

test.each([
  ['Checker + Plating + Dishwasher + Plating + Checker + Dishwasher', 'Checker + Plating + Dishwasher'],
  ['Runner + Helper + Runner + Helper', 'Runner + Helper'],
  ['Support + Helper + Support', 'Support + Helper'],
  ['Main Cook / Support Cook + Main Cook', 'Main Cook / Support Cook'],
  ['Checker + Checker / Stock', 'Checker / Stock'],
  // Dua jobdesk berbeda tidak boleh hilang.
  ['Main Cook / Support Cook + Support Cook', 'Main Cook / Support Cook + Support Cook'],
  [null, null],
  [[], null],
])('%s -> %s', (input, expected) => expect(joinJobdesks(input)).toBe(expected));

test('generate 1-6 orang: tidak ada nama berulang dan huruf A-D tetap lengkap', () => {
  for (let n = 1; n <= 6; n += 1) {
    const staff = Array.from({ length: n }, (_, i) => i + 1);
    const queue = new Map(staff.map((id, i) => [id, { queueIndex: i }]));
    const rank = new Map(staff.map((id, i) => [id, i]));
    const assign = rotationService._assignKitchenByQueue(LIST, staff, queue, rank, 3);
    const letters = new Set();
    for (const { jobs } of assign.values()) {
      const station = joinJobdesks(jobs);
      const parts = splitJobdesk(station);
      expect(new Set(parts).size).toBe(parts.length);
      // Merapikan nama tidak mengubah hitungan laporan.
      expect(rotationService._kitchenLettersOfStation(station))
        .toEqual(rotationService._kitchenLettersOfStation(jobs.join(' + ')));
      rotationService._kitchenLettersOfStation(station).forEach((L) => letters.add(L));
    }
    expect([...letters].sort()).toEqual(['A', 'B', 'C', 'D']);
  }
});

test('pegawai backup mendapat jobdesk yang benar-benar kosong', async () => {
  prisma.userSchedule.findUnique.mockResolvedValue({ kitchenStation: 'Runner + Helper' });
  prisma.positionRoster.findMany.mockResolvedValue([{ userId: 1 }]);
  prisma.positionJobdesk.findMany.mockResolvedValue(LIST.map((name) => ({ name, isHeavy: false })));
  const held = (...stations) => prisma.userSchedule.findMany.mockResolvedValue(stations.map((kitchenStation) => ({ kitchenStation })));

  held('Main Cook / Support Cook', 'Support + Helper', 'Runner + Helper');
  expect(await backupController._resolveBackupJobdesk(2, 1, new Date())).toBe('Checker + Plating + Dishwasher');

  // Semua terisi: salin peran pegawai yang absen, bukan jobdesk orang lain.
  held('Main Cook / Support Cook', 'Support + Helper', 'Runner + Helper', 'Checker + Plating + Dishwasher');
  expect(await backupController._resolveBackupJobdesk(2, 1, new Date())).toBe('Runner + Helper');
});
