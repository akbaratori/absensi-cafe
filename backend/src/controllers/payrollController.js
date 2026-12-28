const payrollService = require('../services/payrollService');
const { toWITA } = require('../utils/attendanceHelpers');
const { successResponse, asyncHandler } = require('../utils/response');

class PayrollController {
    /**
     * Get payroll report
     * GET /api/v1/payroll
     */
    getPayrollReport = asyncHandler(async (req, res) => {
        const { startDate, endDate, userId } = req.query;

        if (!startDate || !endDate) {
            const error = new Error('Start date and end date are required');
            error.statusCode = 400;
            throw error;
        }

        let result;
        if (userId) {
            result = [await payrollService.calculatePayroll(parseInt(userId), startDate, endDate)];
        } else {
            result = await payrollService.calculateAllPayroll(startDate, endDate);
        }

        return successResponse(res, 200, result);
    });

    /**
     * Pantauan pegawai part time
     * GET /api/v1/payroll/part-time?month=YYYY-MM
     */
    getPartTimeSummary = asyncHandler(async (req, res) => {
        const month = req.query.month || toWITA(new Date()).toISOString().slice(0, 7);
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
            const error = new Error('Format month harus YYYY-MM');
            error.statusCode = 400;
            error.isOperational = true;
            throw error;
        }
        return successResponse(res, 200, await payrollService.getPartTimeSummary(month));
    });
}

module.exports = new PayrollController();
