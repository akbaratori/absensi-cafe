const { ownerOnDate, inactiveDatesInWeek, normalize } = require('../src/utils/employeeReplacement');

/** A=1, B=2, C=3, D=4. Minggu pergantian: Senin 21 s/d Minggu 27 Des 2026. */
const WEEK = Array.from({ length: 7 }, (_, i) => `2026-12-${21 + i}`);
const rep = (id, oldUserId, newUserId, startDate, endDate = null) =>
  ({ id, positionId: 1, oldUserId, newUserId, startDate, endDate });

describe('Penggantian pegawai: pemegang slot per tanggal', () => {
  test('permanen: sebelum tanggal mulai tetap milik pegawai lama', () => {
    const reps = [rep(1, 1, 2, '2026-12-22')];
    expect(ownerOnDate(2, '2026-12-21', reps)).toBe(1);
    expect(ownerOnDate(2, '2026-12-22', reps)).toBe(2);
    expect(ownerOnDate(2, '2027-03-01', reps)).toBe(2);
    expect(ownerOnDate(4, '2026-12-21', reps)).toBe(4);
  });

  test('permanen berantai A→B→C ditelusuri mundur', () => {
    const reps = [rep(1, 1, 2, '2026-12-22'), rep(2, 2, 3, '2027-01-10')];
    expect(ownerOnDate(3, '2026-12-01', reps)).toBe(1);
    expect(ownerOnDate(3, '2027-01-09', reps)).toBe(2);
    expect(ownerOnDate(3, '2027-01-10', reps)).toBe(3);
  });

  test('sementara: hanya di dalam rentang, inklusif', () => {
    const reps = [rep(1, 1, 2, '2026-12-22', '2026-12-24')];
    expect(['2026-12-21', '2026-12-22', '2026-12-24', '2026-12-25'].map((d) => ownerOnDate(1, d, reps)))
      .toEqual([1, 2, 2, 1]);
  });

  test('sementara lalu permanen pada slot yang sama', () => {
    const reps = [rep(1, 1, 2, '2026-12-22', '2026-12-24'), rep(2, 1, 3, '2027-01-05')];
    expect(ownerOnDate(3, '2026-12-23', reps)).toBe(2);
    expect(ownerOnDate(3, '2026-12-25', reps)).toBe(1);
    expect(ownerOnDate(3, '2027-01-05', reps)).toBe(3);
  });
});

describe('Penggantian pegawai: baris mingguan di minggu pergantian', () => {
  test('pegawai lama dan baru saling melengkapi tanpa tumpang tindih', () => {
    const reps = [rep(1, 1, 2, '2026-12-22')];
    expect(inactiveDatesInWeek(1, WEEK, reps)).toEqual(WEEK.slice(1));
    expect(inactiveDatesInWeek(2, WEEK, reps)).toEqual(WEEK.slice(0, 1));
    expect(inactiveDatesInWeek(4, WEEK, reps)).toEqual([]);
  });

  test('pegawai lama yang kelak bekerja lagi tidak tersembunyi', () => {
    const later = Array.from({ length: 7 }, (_, i) => `2027-02-0${1 + i}`);
    expect(inactiveDatesInWeek(1, later, [rep(1, 1, 2, '2026-12-22')])).toEqual([]);
  });

  test('normalize mengubah Date dari Prisma menjadi YYYY-MM-DD', () => {
    const [r] = normalize([{ startDate: new Date('2026-12-22T00:00:00Z'), endDate: null }]);
    expect(r).toMatchObject({ startDate: '2026-12-22', endDate: null });
  });
});
