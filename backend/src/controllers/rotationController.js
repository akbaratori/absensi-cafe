const rotationService = require('../services/rotationService');
const teamScheduleService = require('../services/teamScheduleService');
const rosterShiftSwapService = require('../services/rosterShiftSwapService');
const prisma = require('../utils/database');
const { successResponse } = require('../utils/response');
const { AppError } = require('../utils/AppError');

const missingFields = () => new AppError('Field wajib tidak lengkap', 400, 'VALIDATION_ERROR');

class RotationController {
    async listPositions(req, res, next) {
        try {
            const positions = await rotationService.listPositions();
            return successResponse(res, 200, positions, 'Daftar posisi berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    /**
     * GET /rotation/off-days-all?month=YYYY-MM  (atau ?weekStart=YYYY-MM-DD)
     * Union SEMUA sumber libur (Leave, OffDayRequest, User.offDay, PublicHoliday,
     * ManualOffDay) untuk Jadwal Lengkap — agar tampilan konsisten dengan generate.
     */
    async getAllOffDays(req, res, next) {
        try {
            const { month, weekStart } = req.query;
            let fromDate, toDate;
            if (month) {
                const [year, mon] = month.split('-').map(Number);
                if (!year || !mon || isNaN(year) || isNaN(mon)) {
                    return successResponse(res, 200, [], 'Parameter month tidak valid, mengembalikan data kosong');
                }
                fromDate = new Date(Date.UTC(year, mon - 1, 1));
                toDate = new Date(Date.UTC(year, mon, 0, 23, 59, 59, 999));
            } else if (weekStart) {
                fromDate = new Date(`${weekStart}T00:00:00Z`);
                toDate = new Date(fromDate);
                toDate.setUTCDate(toDate.getUTCDate() + 6);
                toDate.setUTCHours(23, 59, 59, 999);
            } else {
                return successResponse(res, 200, [], 'Parameter tidak ada, mengembalikan data kosong');
            }
            const entries = await rotationService.getAllOffDayEntries(fromDate, toDate);
            return successResponse(res, 200, entries, 'Semua sumber libur berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    async getManualOffDays(req, res, next) {
        try {
            const { month, weekStart } = req.query;

            let where = {};
            if (month) {
                const [year, mon] = month.split('-').map(Number);
                if (!year || !mon || isNaN(year) || isNaN(mon)) {
                    return successResponse(res, 200, [], 'Parameter month tidak valid, mengembalikan data kosong');
                }
                const startDate = new Date(Date.UTC(year, mon - 1, 1));
                const endDate = new Date(Date.UTC(year, mon, 0, 23, 59, 59, 999));
                where = { date: { gte: startDate, lte: endDate } };
            } else if (weekStart) {
                where = { weekStart: new Date(weekStart) };
            } else {
                // Jika tidak ada parameter, return empty array (bukan throw 400)
                // agar tidak memunculkan error di console saat komponen mount
                return successResponse(res, 200, [], 'Manual off-days berhasil dimuat');
            }

            const manualOffDays = await prisma.manualOffDay.findMany({ where });
            return successResponse(res, 200, manualOffDays, 'Manual off-days berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    async saveManualOffDays(req, res, next) {
        try {
            const { month, weekStart, offDays } = req.body;
            if (!offDays) throw missingFields();
            if (!month && !weekStart) throw missingFields();

            // Ambil semua userId unik untuk lookup nama
            const allUids = [...new Set(offDays.map((item) => parseInt(item.userId)))];
            const usersInDb = await prisma.user.findMany({
                where: { id: { in: allUids } },
                select: { id: true, fullName: true, username: true },
            });
            const nameMap = {};
            for (const u of usersInDb) {
                nameMap[u.id] = u.fullName || u.username || `#${u.id}`;
            }
            const userName = (uid) => nameMap[uid] || `#${uid}`;

            // Validate: each user must have all off-days on the same day-of-week within the month
            const userDowMap = {};
            for (const item of offDays) {
                const uid = parseInt(item.userId);
                const dow = new Date(item.date).getUTCDay();
                if (userDowMap[uid] === undefined) {
                    userDowMap[uid] = dow;
                } else if (userDowMap[uid] !== dow) {
                    return res.status(400).json({
                        success: false,
                        message: `${userName(uid)} memiliki hari libur di hari yang berbeda dalam 1 bulan. Setiap pegawai harus libur di hari yang sama setiap minggunya.`,
                        code: 'VALIDATION_ERROR',
                    });
                }
            }

            // Validate max 4 off-days per employee per month
            const MAX_OFF_PER_MONTH = 4;
            const countByUser = {};
            for (const item of offDays) {
                const uid = parseInt(item.userId);
                countByUser[uid] = (countByUser[uid] || 0) + 1;
            }
            const violations = Object.entries(countByUser)
                .filter(([, count]) => count > MAX_OFF_PER_MONTH)
                .map(([uid, count]) => `${userName(parseInt(uid))}: ${count} hari (maks ${MAX_OFF_PER_MONTH})`);
            if (violations.length > 0) {
                return res.status(400).json({
                    success: false,
                    message: `Melebihi batas libur ${MAX_OFF_PER_MONTH}x per bulan: ${violations.join(', ')}`,
                    code: 'VALIDATION_ERROR',
                });
            }

            const getMonday = (dateStr) => {
                const d = new Date(dateStr);
                d.setUTCHours(0, 0, 0, 0);
                const day = d.getUTCDay();
                const diff = day === 0 ? -6 : 1 - day;
                d.setUTCDate(d.getUTCDate() + diff);
                return d;
            };

            if (month) {
                const [year, mon] = month.split('-').map(Number);
                const startDate = new Date(Date.UTC(year, mon - 1, 1));
                const endDate = new Date(Date.UTC(year, mon, 0, 23, 59, 59, 999));

                // Ambil data lama SEBELUM dihapus — perlu sinkron UserSchedule
                const oldOffDays = await prisma.manualOffDay.findMany({
                    where: { date: { gte: startDate, lte: endDate } },
                    select: { userId: true, date: true },
                });

                await prisma.$transaction([
                    prisma.manualOffDay.deleteMany({
                        where: { date: { gte: startDate, lte: endDate } },
                    }),
                    prisma.manualOffDay.createMany({
                        data: offDays.map((item) => {
                            const dateObj = new Date(item.date);
                            return {
                                userId: parseInt(item.userId),
                                date: dateObj,
                                weekStart: getMonday(item.date),
                            };
                        }),
                        skipDuplicates: true,
                    }),
                ]);

                // Sinkron UserSchedule untuk semua tanggal yang berubah (lama + baru)
                const syncPairs = [
                    ...oldOffDays.map((r) => ({ userId: r.userId, date: r.date })),
                    ...offDays.map((item) => ({ userId: parseInt(item.userId), date: item.date })),
                ];
                rotationService.syncSchedulesForUserDates(syncPairs).catch((err) =>
                    console.warn('[saveManualOffDays] sinkron UserSchedule gagal:', err?.message)
                );
            } else {
                const weekStartDate = new Date(weekStart);

                // Ambil data lama SEBELUM dihapus
                const oldOffDays = await prisma.manualOffDay.findMany({
                    where: { weekStart: weekStartDate },
                    select: { userId: true, date: true },
                });

                await prisma.$transaction([
                    prisma.manualOffDay.deleteMany({ where: { weekStart: weekStartDate } }),
                    prisma.manualOffDay.createMany({
                        data: offDays.map((item) => ({
                            userId: parseInt(item.userId),
                            date: new Date(item.date),
                            weekStart: weekStartDate,
                        })),
                    }),
                ]);

                // Sinkron UserSchedule untuk semua tanggal yang berubah
                const syncPairs = [
                    ...oldOffDays.map((r) => ({ userId: r.userId, date: r.date })),
                    ...offDays.map((item) => ({ userId: parseInt(item.userId), date: item.date })),
                ];
                rotationService.syncSchedulesForUserDates(syncPairs).catch((err) =>
                    console.warn('[saveManualOffDays] sinkron UserSchedule gagal:', err?.message)
                );
            }

            return successResponse(res, 200, null, 'Manual off-days berhasil diperbarui');
        } catch (err) {
            next(err);
        }
    }

    async createPosition(req, res, next) {
        try {
            const { name, shift1Capacity, shift2Capacity, scheduleAllWorking } = req.body;
            if (!name) throw missingFields();
            const position = await rotationService.createPosition({ name, shift1Capacity, shift2Capacity, scheduleAllWorking });
            return successResponse(res, 201, position, 'Posisi berhasil dibuat');
        } catch (err) {
            next(err);
        }
    }

    async getPosition(req, res, next) {
        try {
            // weekStart opsional: dipakai UI untuk pratinjau rotasi minggu tertentu
            // (mis. minggu depan) lewat GET /rotation/:id?weekStart=YYYY-MM-DD.
            // month opsional ('YYYY-MM'): kembalikan roster EFEKTIF bulan itu
            // (snapshot bila ada) untuk editor roster bulan depan.
            const { weekStart, month } = req.query;
            const position = await rotationService.getPosition(
                parseInt(req.params.id), weekStart, month || null
            );
            return successResponse(res, 200, position, 'Detail posisi berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    // GET /positions/:id/jobdesks — daftar jobdesk posisi
    async listJobdesks(req, res, next) {
        try {
            const jobdesks = await rotationService.listJobdesks(parseInt(req.params.id));
            return successResponse(res, 200, jobdesks, 'Daftar jobdesk berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    // PUT /positions/:id/jobdesks — ganti seluruh daftar jobdesk { names: [] }
    async setJobdesks(req, res, next) {
        try {
            const { names } = req.body;
            if (!Array.isArray(names)) throw missingFields();
            const jobdesks = await rotationService.setJobdesks(parseInt(req.params.id), names);
            return successResponse(res, 200, jobdesks, 'Daftar jobdesk berhasil disimpan');
        } catch (err) {
            next(err);
        }
    }

    async deletePosition(req, res, next) {
        try {
            await rotationService.deletePosition(parseInt(req.params.id));
            return successResponse(res, 200, null, 'Posisi berhasil dihapus');
        } catch (err) {
            next(err);
        }
    }

    async updatePosition(req, res, next) {
        try {
            const { name, shift1Capacity, shift2Capacity, isActive, scheduleAllWorking } = req.body;
            const position = await rotationService.updatePosition(parseInt(req.params.id), {
                name, shift1Capacity, shift2Capacity, isActive, scheduleAllWorking
            });
            return successResponse(res, 200, position, 'Posisi berhasil diperbarui');
        } catch (err) {
            next(err);
        }
    }

    async setRoster(req, res, next) {
        try {
            const { roster, userIds } = req.body;
            const entries = Array.isArray(roster) ? roster : userIds;
            if (!Array.isArray(entries)) throw missingFields();
            const position = await rotationService.setRoster(parseInt(req.params.id), entries);
            return successResponse(res, 200, position, 'Roster berhasil diatur');
        } catch (err) {
            next(err);
        }
    }

    async insertRosterMember(req, res, next) {
        try {
            const { userId, orderIndex } = req.body;
            if (!userId) throw missingFields();
            const result = await rotationService.insertRosterMember(
                parseInt(req.params.id), parseInt(userId), orderIndex
            );
            return successResponse(res, 201, result, 'Anggota roster berhasil ditambahkan');
        } catch (err) {
            next(err);
        }
    }

    async removeRosterMember(req, res, next) {
        try {
            const { userId } = req.body;
            if (!userId) throw missingFields();
            const result = await rotationService.removeRosterMember(
                parseInt(req.params.id), parseInt(userId)
            );
            return successResponse(res, 200, result, 'Anggota roster berhasil dihapus');
        } catch (err) {
            next(err);
        }
    }

    async getRosterMonth(req, res, next) {
        try {
            const { month } = req.query;
            if (!month) throw missingFields();
            const result = await rotationService.getRosterMonth(
                parseInt(req.params.id), month
            );
            return successResponse(res, 200, result, 'Roster bulan berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    async saveRosterMonth(req, res, next) {
        try {
            const { month, roster } = req.body;
            if (!month || !Array.isArray(roster)) throw missingFields();
            const result = await rotationService.saveRosterMonth(
                parseInt(req.params.id), month, roster
            );
            return successResponse(res, 200, result, 'Roster bulan berhasil disimpan');
        } catch (err) {
            next(err);
        }
    }

    async deleteRosterMonth(req, res, next) {
        try {
            const { month } = req.query;
            if (!month) throw missingFields();
            const result = await rotationService.deleteRosterMonth(
                parseInt(req.params.id), month
            );
            return successResponse(res, 200, result, 'Roster bulan berhasil dihapus');
        } catch (err) {
            next(err);
        }
    }

    // GET /:id/swap-shifts?month=YYYY-MM — pratinjau tukar Shift 1 <-> 2 (baca saja)
    async getShiftSwapPlan(req, res, next) {
        try {
            const plan = await rosterShiftSwapService.planSwap(parseInt(req.params.id), req.query.month);
            return successResponse(res, 200, plan, 'Pratinjau tukar shift berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    // POST /:id/swap-shifts { month, shift1UserIds } — balik shift awal roster.
    // Jadwalnya lalu digenerate UI per minggu (batas 60 s Vercel).
    async applyShiftSwap(req, res, next) {
        try {
            const { month, shift1UserIds } = req.body;
            const result = await rosterShiftSwapService.applySwap(parseInt(req.params.id), month, shift1UserIds);
            return successResponse(res, 200, result, 'Shift roster berhasil ditukar');
        } catch (err) {
            next(err);
        }
    }

    async generateWeek(req, res, next) {
        try {
            const { weekStart } = req.body;
            const result = await rotationService.generateWeek(
                parseInt(req.params.id), weekStart
            );
            return successResponse(res, 200, result, 'Jadwal mingguan berhasil dibuat');
        } catch (err) {
            next(err);
        }
    }

    /**
     * Generate satu minggu + laporkan kekurangan staff minggu itu.
     *
     * Dipakai UI "Generate Jadwal" per-minggu: satu request ke Vercel harus
     * selesai jauh di bawah batas 60 s, dan satu minggu hanya ± 27 query.
     * `month` opsional ('YYYY-MM') agar kekurangan staff yang dilaporkan
     * dibatasi ke bulan yang sedang dibuka admin (perilaku generate-month).
     */
    async generateWeekWithCheck(req, res, next) {
        try {
            const { weekStart, month } = req.body;
            if (!weekStart) throw missingFields();
            const result = await rotationService.generateWeekWithCheck(
                parseInt(req.params.id),
                weekStart,
                month || null
            );
            return successResponse(res, 200, result, 'Jadwal mingguan berhasil dibuat');
        } catch (err) {
            next(err);
        }
    }

    async getSchedule(req, res, next) {
        try {
            const { weekStart } = req.query;
            const schedule = await rotationService.getSchedule(
                parseInt(req.params.id), weekStart
            );
            return successResponse(res, 200, schedule, 'Jadwal berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    async listSchedules(req, res, next) {
        try {
            const { startWeek, endWeek } = req.query;
            const schedules = await rotationService.listSchedules(
                parseInt(req.params.id), startWeek, endWeek
            );
            return successResponse(res, 200, schedules, 'Daftar jadwal berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    async generateMonth(req, res, next) {
        try {
            const { month } = req.body;
            if (!month) throw missingFields();
            const result = await rotationService.generateMonth(parseInt(req.params.id), month);
            return successResponse(res, 200, result, 'Jadwal bulanan berhasil di-generate');
        } catch (err) {
            next(err);
        }
    }

    async getAllSchedules(req, res, next) {
        try {
            const { weekStart, month } = req.query;

            // Mode bulan: kembalikan jadwal semua posisi untuk setiap Senin dalam bulan tsb
            if (month) {
                const [year, mon] = month.split('-').map(Number);
                if (!year || !mon || isNaN(year) || isNaN(mon)) {
                    throw new AppError('Parameter month tidak valid', 400, 'VALIDATION_ERROR');
                }

                // Cari semua Senin dalam bulan
                const mondays = [];
                const firstDay = new Date(Date.UTC(year, mon - 1, 1));
                const lastDay = new Date(Date.UTC(year, mon, 0));
                const cursor = new Date(firstDay);
                // Mundur ke Senin pertama yang meliput tanggal 1
                const dow = cursor.getUTCDay();
                const diff = dow === 0 ? -6 : 1 - dow;
                cursor.setUTCDate(cursor.getUTCDate() + diff);
                while (cursor <= lastDay) {
                    mondays.push(cursor.toISOString().split('T')[0]);
                    cursor.setUTCDate(cursor.getUTCDate() + 7);
                }

                const positions = await rotationService.listPositions();
                // Untuk setiap Senin, fetch jadwal semua posisi
                const weekResults = await Promise.all(
                    mondays.map(async (ws) => {
                        const posSchedules = await Promise.all(
                            positions.map(async (pos) => {
                                try {
                                    const schedule = await rotationService.getSchedule(pos.id, ws);
                                    return { position: pos, schedule };
                                } catch {
                                    return { position: pos, schedule: null };
                                }
                            })
                        );
                        return { weekStart: ws, positions: posSchedules };
                    })
                );
                return successResponse(res, 200, { mode: 'month', month, weeks: weekResults }, 'Jadwal bulanan berhasil dimuat');
            }

            // Mode minggu (default)
            if (!weekStart) throw missingFields();
            const positions = await rotationService.listPositions();
            const results = await Promise.all(
                positions.map(async (pos) => {
                    try {
                        const schedule = await rotationService.getSchedule(pos.id, weekStart);
                        return { position: pos, schedule };
                    } catch {
                        return { position: pos, schedule: null };
                    }
                })
            );
            return successResponse(res, 200, results, 'Semua jadwal berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    /** GET /rotation/team-schedule?weekStart=YYYY-MM-DD — jadwal semua posisi untuk pegawai. */
    async getTeamSchedule(req, res, next) {
        try {
            const result = await teamScheduleService.getTeamSchedule(req.query.weekStart);
            return successResponse(res, 200, result, 'Jadwal lengkap berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    async getMySchedule(req, res, next) {
        try {
            const userId = req.user.id;
            const { from, to } = req.query;
            if (!from || !to) throw missingFields();
            const result = await rotationService.getMySchedule(userId, from, to);
            return successResponse(res, 200, result, 'Jadwal karyawan berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    /**
     * GET /rotation/kitchen-jobdesk-report?month=YYYY-MM[&positionId=2]
     * Laporan bulanan jobdesk Kitchen dari KitchenJobdeskLog, dengan pemisahan
     * rotationVersion 1 (pra-antrian) vs 2 (antrian tetap).
     */
    async getKitchenJobdeskReport(req, res, next) {
        try {
            const { month, positionId } = req.query;
            if (!month) throw missingFields();

            let pid;
            if (positionId !== undefined && positionId !== '') {
                pid = Number(positionId);
                if (!Number.isInteger(pid)) {
                    throw new AppError('Parameter positionId tidak valid', 400, 'VALIDATION_ERROR');
                }
            }

            const report = await rotationService.getKitchenJobdeskMonthlyReport(month, { positionId: pid });
            return successResponse(res, 200, report, 'Laporan bulanan jobdesk Kitchen berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    /**
     * GET /rotation/kitchen-station-coverage?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
     * Stasiun dapur (A–D) yang sudah / belum terisi pada tiap hari operasional.
     * READ-ONLY — dipakai tampilan jadwal supaya admin tahu huruf apa yang masih
     * kosong dan bisa menugaskan pegawai untuk mengisinya.
     */
    async getKitchenStationCoverage(req, res, next) {
        try {
            const { startDate, endDate } = req.query;
            if (!startDate || !endDate) throw missingFields();
            const coverage = await rotationService.kitchenStationCoverage(startDate, endDate);
            return successResponse(res, 200, coverage, 'Cakupan stasiun Kitchen berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    async getMonthSchedule(req, res, next) {
        try {
            const { month } = req.query;
            if (!month) throw missingFields();
            const result = await rotationService.getMonthSchedule(parseInt(req.params.id), month);
            return successResponse(res, 200, result, 'Jadwal bulanan berhasil dimuat');
        } catch (err) {
            next(err);
        }
    }

    async setScheduleAssignment(req, res, next) {
        try {
            const { date, userId, shiftNumber } = req.body;
            if (!date || !userId) throw missingFields();
            const result = await rotationService.setScheduleAssignment(
                parseInt(req.params.id),
                { date, userId: parseInt(userId), shiftNumber },
            );
            return successResponse(res, 200, result, 'Penugasan berhasil diperbarui');
        } catch (err) {
            next(err);
        }
    }

    async removeScheduleAssignment(req, res, next) {
        try {
            const { date, userId } = req.body;
            if (!date || !userId) throw missingFields();
            const result = await rotationService.removeScheduleAssignment(
                parseInt(req.params.id),
                { date, userId: parseInt(userId) },
            );
            return successResponse(res, 200, result, 'Override penugasan berhasil dihapus');
        } catch (err) {
            next(err);
        }
    }
}

module.exports = new RotationController();
