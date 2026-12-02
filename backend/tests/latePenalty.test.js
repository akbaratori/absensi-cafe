const { computeLatePenalty, SEVERE_LATE_EFFECTIVE_DATE } = require('../src/utils/attendanceHelpers');

/**
 * Denda telat bertingkat (fungsi murni, tanpa DB).
 *
 * Aturan mulai 1 Desember 2026, shift 11:00, toleransi 15 menit:
 *   s/d 11:15         -> Rp 0
 *   11:16 – 11:45     -> Rp 7.500
 *   11:46 – 12:00     -> Rp 15.000
 *   lewat 12:00       -> Rp 25.000  (> 60 mnt dari jam MULAI shift)
 * Sebelum Desember 2026 hanya dua tingkat (tanpa Rp 25.000).
 */
const AMOUNTS = { penaltyLow: 7500, penaltyHigh: 15000, penaltySevere: 25000 };

// Jam "HH:mm" WITA pada tanggal tertentu -> instant UTC.
const at = (dateStr, hhmm) => new Date(`${dateStr}T${hhmm}:00+08:00`);

const penaltyAt = (dateStr, hhmm, shiftStart = '11:00', graceMinutes = 15) =>
    computeLatePenalty({
        clockIn: at(dateStr, hhmm),
        shiftStart,
        graceMinutes,
        dateStr,
        ...AMOUNTS,
    });

describe('computeLatePenalty', () => {
    const DEC = '2026-12-05';
    const NOV = '2026-11-20';

    it('tanggal berlaku tingkat severe = 1 Desember 2026', () => {
        expect(SEVERE_LATE_EFFECTIVE_DATE).toBe('2026-12-01');
    });

    describe('shift 11:00, Desember 2026 (3 tingkat)', () => {
        it.each([
            ['11:00', 0, 'none'],
            ['11:15', 0, 'none'],
            ['11:16', 7500, 'low'],
            ['11:45', 7500, 'low'],
            ['11:46', 15000, 'high'],
            ['12:00', 15000, 'high'],
            ['12:01', 25000, 'severe'],
            ['13:30', 25000, 'severe'],
        ])('masuk %s -> Rp %i (%s)', (hhmm, penalty, tier) => {
            const r = penaltyAt(DEC, hhmm);
            expect(r.penalty).toBe(penalty);
            expect(r.tier).toBe(tier);
        });

        it('menit telat tetap dihitung dari akhir toleransi', () => {
            expect(penaltyAt(DEC, '11:16').minutesLate).toBe(1);
            expect(penaltyAt(DEC, '12:01').minutesLate).toBe(46);
            expect(penaltyAt(DEC, '11:10')).toMatchObject({ minutesLate: 0, withinTolerance: true });
        });
    });

    describe('shift 08:15, Desember 2026', () => {
        it.each([
            ['08:30', 0, 'none'],
            ['08:31', 7500, 'low'],
            ['09:01', 15000, 'high'],
            ['09:15', 15000, 'high'],
            ['09:16', 25000, 'severe'],
        ])('masuk %s -> Rp %i (%s)', (hhmm, penalty, tier) => {
            const r = penaltyAt(DEC, hhmm, '08:15');
            expect(r.penalty).toBe(penalty);
            expect(r.tier).toBe(tier);
        });
    });

    describe('sebelum Desember 2026 (2 tingkat lama)', () => {
        it('lewat 1 jam tetap Rp 15.000, bukan Rp 25.000', () => {
            expect(penaltyAt(NOV, '12:01')).toMatchObject({ penalty: 15000, tier: 'high' });
            expect(penaltyAt(NOV, '13:30')).toMatchObject({ penalty: 15000, tier: 'high' });
            expect(penaltyAt('2026-11-30', '09:16', '08:15')).toMatchObject({ penalty: 15000, tier: 'high' });
        });

        it('tingkat bawah tidak berubah', () => {
            expect(penaltyAt(NOV, '11:15').penalty).toBe(0);
            expect(penaltyAt(NOV, '11:16').penalty).toBe(7500);
            expect(penaltyAt(NOV, '11:46').penalty).toBe(15000);
        });

        it('1 Desember sudah memakai tingkat severe', () => {
            expect(penaltyAt('2026-12-01', '12:01')).toMatchObject({ penalty: 25000, tier: 'severe' });
        });
    });

    it('memakai nominal dari config, bukan angka tetap', () => {
        const r = computeLatePenalty({
            clockIn: at(DEC, '12:30'),
            shiftStart: '11:00',
            graceMinutes: 15,
            dateStr: DEC,
            penaltyLow: 5000,
            penaltyHigh: 10000,
            penaltySevere: 30000,
        });
        expect(r).toMatchObject({ penalty: 30000, tier: 'severe' });
    });
});
