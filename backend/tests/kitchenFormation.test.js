/** Pembagian jobdesk Dapur menurut jumlah orang yang masuk (aturan pemilik). */
jest.mock('../src/utils/database', () => ({
  $disconnect: jest.fn(),
  userSchedule: { findUnique: jest.fn(), findMany: jest.fn() },
  positionRoster: { findMany: jest.fn() },
  positionJobdesk: { findMany: jest.fn() },
}));
const prisma = require('../src/utils/database');
const rotationService = require('../src/services/rotationService');
const backupController = require('../src/controllers/backupController');
const { joinJobdesks } = require('../src/utils/jobdesk');

const COOK = 'Main Cook / Support Cook';
const CHECKER = 'Checker + Plating + Dishwasher';
const FORMATION = {
  3: [COOK, CHECKER, 'Runner + Helper'],
  4: ['Main Cook', 'Support Cook', CHECKER, 'Runner + Helper'],
  5: ['Main Cook', 'Support Cook', CHECKER, 'Helper', 'Runner'],
};
// Daftar di aplikasi (gabungan + satuan) dan daftar bawaan (satuan saja).
const LISTS = {
  aplikasi: [COOK, 'Support + Helper', CHECKER, 'Runner + Helper', 'Main Cook', 'Support', 'Plating', 'Runner', 'Helper', 'Checker', 'Dishwasher'],
  bawaan: ['Main Cook', 'Support Cook', 'Checker / Stock', 'Runner / Area', 'Helper / Floating'],
};
const LIST = LISTS.aplikasi;

const assign = (n, day = 0, counts = new Map(), locked = new Map(), list = LIST) => {
  const staff = Array.from({ length: n }, (_, i) => i + 1);
  const queue = new Map(staff.map((id, i) => [id, { queueIndex: i }]));
  return rotationService._assignKitchenByQueue(list, staff, queue, new Map(), day, counts, new Map(locked));
};
const stations = (result) => [...result.values()].map((e) => joinJobdesks(e.jobs)).sort();

describe.each(Object.entries(LISTS))('daftar %s', (_, list) => {
  test.each([3, 4, 5])('%i orang mengikuti aturan setiap hari', (n) => {
    const counts = new Map();
    for (let day = 0; day < 31; day += 1) {
      const result = assign(n, day, counts, new Map(), list);
      rotationService._applyKitchenDayToCounts(counts, result);
      expect(stations(result)).toEqual([...FORMATION[n]].sort());
    }
  });
});

test.each([3, 4, 5])('%i orang: tiap jobdesk bergilir merata dalam sebulan', (n) => {
  const counts = new Map();
  const held = {};
  for (let day = 0; day < 30; day += 1) {
    const result = assign(n, day, counts);
    rotationService._applyKitchenDayToCounts(counts, result);
    for (const [id, e] of result) {
      const key = `${id}|${joinJobdesks(e.jobs)}`;
      held[key] = (held[key] || 0) + 1;
    }
  }
  for (const station of FORMATION[n]) {
    const perPerson = Array.from({ length: n }, (_, i) => held[`${i + 1}|${station}`] || 0);
    expect({ station, gap: Math.max(...perPerson) - Math.min(...perPerson) <= 3, perPerson })
      .toEqual({ station, gap: true, perPerson });
  }
});

test('1, 2, dan 6 orang: tidak ada stasiun kosong atau pegawai tanpa jobdesk', () => {
  for (const n of [1, 2, 6]) {
    const rows = stations(assign(n)).map((kitchenStation) => ({ kitchenStation }));
    expect(rows).toHaveLength(n);
    expect(rows.every((r) => r.kitchenStation)).toBe(true);
    expect(rotationService.kitchenStationGapOfDay(rows)).toEqual([]);
  }
});

test.each([
  [5, 'Helper', ['Main Cook', 'Support Cook', CHECKER, 'Runner']],
  [3, 'Main Cook', ['Support Cook', `${CHECKER} + Runner + Helper`]],
  [3, COOK, [CHECKER, 'Runner + Helper']],
  [4, COOK, [CHECKER, 'Runner', 'Helper']],
])('%i orang, satu dikunci admin di "%s": sisanya dibagi ke yang lain', (n, locked, rest) => {
  const result = assign(n, 0, new Map(), [[1, locked]]);
  expect(joinJobdesks(result.get(1).jobs)).toBe(locked);
  result.delete(1);
  expect(stations(result)).toEqual([...rest].sort());
});

test('jobdesk tambahan buatan admin tetap dibagikan', () => {
  expect(stations(assign(4, 0, new Map(), new Map(), [...LIST, 'Kasir'])).join(' + ')).toContain('Kasir');
});

test('posisi lain tidak memakai aturan Dapur', () => {
  expect(rotationService.buildKitchenPackages(['Barista', 'Kasir'], 2)).toEqual([['Barista'], ['Kasir']]);
});

test('backup mengambil jobdesk yang ditinggalkan, bukan urutan pertama di daftar', async () => {
  prisma.userSchedule.findUnique.mockResolvedValue({ kitchenStation: 'Runner + Helper' });
  prisma.positionRoster.findMany.mockResolvedValue([{ userId: 1 }]);
  prisma.positionJobdesk.findMany.mockResolvedValue(LIST.map((name) => ({ name, isHeavy: false })));
  const resolve = (held) => {
    prisma.userSchedule.findMany.mockResolvedValue(held.map((kitchenStation) => ({ kitchenStation })));
    return backupController._resolveBackupJobdesk(2, 1, new Date());
  };
  for (const n of [3, 4]) {
    for (const missing of FORMATION[n]) {
      expect(await resolve(FORMATION[n].filter((s) => s !== missing))).toBe(missing);
    }
  }
});
