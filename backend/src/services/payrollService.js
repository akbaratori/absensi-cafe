const { ErrorCodes } = require('../utils/AppError');
const attendanceRepository = require('../repositories/attendanceRepository'); // Reuse attendance repo
const userRepository = require('../repositories/userRepository');
const prisma = require('../utils/database');
const { toWITA, calculateTotalHours, witaStartOf, witaEndOf } = require('../utils/attendanceHelpers');
const latePenaltyService = require('./latePenaltyService');
const {
    PART_TIME, OFF_QUOTA_PER_MONTH, isPartTime, warningFromRecords, computePartTimePay, dateKey, lastDayOfMonth,
} = require('../utils/partTime');

class PayrollService {
    /**
     * Calculate payroll for a specific user within a date range
     * Includes: late deductions, handling missing clock-out (uses shift end time),
     * and absent tracking.
     */
    async calculatePayroll(userId, startDate, endDate, penaltyConfig = null) {
        const user = await userRepository.findById(userId);
        if (!user) {
            throw ErrorCodes.USER_ERRORS.USER_NOT_FOUND;
        }

        const attendanceRecords = await attendanceRepository.getUserHistory(userId, {
            startDate,
            endDate,
            limit: 1000 // Ensure we get all records
        });

        let totalHours = 0;
        let totalDays = 0;
        let totalLateMinutes = 0;
        let absentCount = 0;
        let missingClockOutDays = 0;

        // Get user's shift for fallback clock-out estimation
        const userShift = user.shift;
        const shiftEndTime = userShift?.endTime || '17:00';

        attendanceRecords.records.forEach(record => {
            if (record.status === 'ABSENT') {
                absentCount++;
                return; // Skip hour calculation for absent records
            }

            if (record.clockOut && record.clockIn) {
                totalDays++;
                const hours = calculateTotalHours(record.clockIn, record.clockOut);
                totalHours += parseFloat(hours);
            } else if (record.clockIn && !record.clockOut) {
                // Handle missing clock-out: estimate using shift end time
                missingClockOutDays++;
                totalDays++;
                const [endH, endM] = shiftEndTime.split(':').map(Number);
                const estimatedEnd = new Date(record.clockIn);
                estimatedEnd.setHours(endH, endM, 0, 0);
                // If estimated end is before clock-in (shift end is next day?), use clockIn + 8h
                if (estimatedEnd <= record.clockIn) {
                    estimatedEnd.setTime(record.clockIn.getTime() + 8 * 60 * 60 * 1000);
                }
                const hours = calculateTotalHours(record.clockIn, estimatedEnd);
                totalHours += parseFloat(hours);
            }

            if (record.status === 'LATE') {
                totalLateMinutes += record.lateMinutes || 0;
            }
        });

        // Default rate if not set
        const hourlyRate = user.hourlyRate || 0;
        const baseSalary = totalHours * hourlyRate;

        // Potongan telat = denda bertingkat per kejadian (Rp 7.500 / Rp 15.000 /
        // Rp 25.000 mulai Des 2026), BUKAN lagi menit telat × tarif per jam.
        // Hitungannya sama persis dengan widget pegawai (GET /attendance/my-penalty)
        // karena memakai latePenaltyService yang sama. `lateCount` juga diambil
        // dari sana: record LATE yang jam masuknya masih dalam toleransi tidak
        // dihitung telat dan tidak didenda.
        const penalties = await latePenaltyService.computeUserLatePenalties({
            userId: user.id,
            startDate: witaStartOf(String(startDate).slice(0, 10)),
            endDate: witaEndOf(String(endDate).slice(0, 10)),
            config: penaltyConfig,
        });
        const lateCount = penalties.lateCount;
        const lateDeduction = penalties.totalDeduction;

        if (isPartTime(user)) {
            const pay = await this._partTimePay(user, startDate, endDate);
            const totalDeductions = lateDeduction + pay.excessOffDeduction;
            return {
                userId: user.id,
                fullName: user.fullName,
                employeeId: user.employeeId,
                employmentType: user.employmentType,
                startDate,
                endDate,
                totalWorkingDays: pay.workedDays,
                totalHours: parseFloat(totalHours.toFixed(2)),
                hourlyRate: 0,
                monthlySalary: pay.monthlySalary,
                dailyRate: pay.dailyRate,
                isProrated: pay.isProrated,
                baseSalary: pay.baseSalary,
                lateCount,
                totalLateMinutes,
                lateDeduction,
                lateTierCounts: penalties.tierCounts,
                offDays: pay.offDays,
                excessOffDays: pay.excessOffDays,
                excessOffDeduction: pay.excessOffDeduction,
                warningLevel: warningFromRecords(penalties.records),
                absentCount,
                absentDeduction: 0,
                totalDeductions,
                netSalary: Math.max(0, pay.baseSalary - totalDeductions),
                missingClockOutDays,
                notes: pay.isProrated ? 'Belum sebulan penuh: dihitung dari hari masuk' : null,
            };
        }

        // Absent deduction: deduct 1 full shift equivalent per absent day
        const [shiftStartH, shiftStartM] = (userShift?.startTime || '08:00').split(':').map(Number);
        const [shiftEndH, shiftEndM] = shiftEndTime.split(':').map(Number);
        const shiftHours = (shiftEndH + shiftEndM / 60) - (shiftStartH + shiftStartM / 60);
        const absentDeduction = Math.round(absentCount * Math.max(shiftHours, 0) * hourlyRate);

        const totalDeductions = lateDeduction + absentDeduction;
        const netSalary = Math.max(0, Math.round(baseSalary) - totalDeductions);

        return {
            userId: user.id,
            fullName: user.fullName,
            employeeId: user.employeeId,
            startDate,
            endDate,
            totalWorkingDays: totalDays,
            totalHours: parseFloat(totalHours.toFixed(2)),
            hourlyRate,
            baseSalary: Math.round(baseSalary),
            lateCount,
            totalLateMinutes,
            lateDeduction,
            lateTierCounts: penalties.tierCounts,
            absentCount,
            absentDeduction,
            totalDeductions,
            netSalary,
            missingClockOutDays,
            notes: missingClockOutDays > 0
                ? `${missingClockOutDays} hari tanpa clock-out (diestimasi berdasarkan jam shift)`
                : null,
        };
    }

    /** Ambil absensi periode lalu hitung gaji part time (utils/partTime.js). */
    async _partTimePay(user, startDate, endDate) {
        const start = String(startDate).slice(0, 10);
        const end = String(endDate).slice(0, 10);
        const rows = await prisma.attendance.findMany({
            where: { userId: user.id, date: { gte: witaStartOf(start), lte: witaEndOf(end) } },
            select: { date: true, status: true },
        });
        return computePartTimePay({
            user,
            statusByDate: Object.fromEntries(rows.map((r) => [toWITA(r.date).toISOString().slice(0, 10), r.status])),
            start,
            end,
            today: toWITA(new Date()).toISOString().slice(0, 10),
        });
    }

    /**
     * Pantauan pegawai part time untuk dashboard admin: telat, SP, jumlah
     * tidak masuk, dan sisa kontrak pada satu bulan.
     */
    async getPartTimeSummary(month) {
        const start = `${month}-01`;
        const end = lastDayOfMonth(month);
        const today = toWITA(new Date()).toISOString().slice(0, 10);
        const users = await prisma.user.findMany({
            where: { isActive: true, employmentType: PART_TIME },
            orderBy: { fullName: 'asc' },
        });
        const config = users.length ? await latePenaltyService.getPenaltyConfig() : null;
        return Promise.all(users.map(async (user) => {
            const [pay, penalties] = await Promise.all([
                this._partTimePay(user, start, end),
                latePenaltyService.computeUserLatePenalties({
                    userId: user.id, startDate: witaStartOf(start), endDate: witaEndOf(end), config,
                }),
            ]);
            const contractEnd = dateKey(user.contractEnd);
            return {
                userId: user.id,
                fullName: user.fullName,
                department: user.department,
                lateCount: penalties.lateCount,
                warningLevel: warningFromRecords(penalties.records),
                offDays: pay.offDays,
                offQuota: OFF_QUOTA_PER_MONTH,
                contractEnd,
                contractDaysLeft: contractEnd
                    ? Math.round((new Date(contractEnd) - new Date(today)) / 86400000)
                    : null,
            };
        }));
    }

    /**
     * Calculate payroll for all users
     */
    async calculateAllPayroll(startDate, endDate) {
        const users = await userRepository.list({ limit: 1000, isActive: 'true' }); // Only active users
        // Config denda dibaca sekali untuk semua pegawai.
        const penaltyConfig = await latePenaltyService.getPenaltyConfig();

        // Process in parallel
        const payrolls = await Promise.all(
            users.users.map(async (user) => {
                try {
                    return await this.calculatePayroll(user.id, startDate, endDate, penaltyConfig);
                } catch (error) {
                    console.error(`Error calculating payroll for user ${user.id}:`, error);
                    return null;
                }
            })
        );

        return payrolls.filter(p => p !== null);
    }
}

module.exports = new PayrollService();
