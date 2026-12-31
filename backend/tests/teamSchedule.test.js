/**
 * GET /rotation/team-schedule — jadwal lengkap untuk pegawai.
 * Yang dijaga: pegawai boleh membuka, data sensitif tidak ikut terkirim, dan
 * endpoint admin tetap tertutup. Prisma & rotationService di-mock (tanpa DB).
 */
jest.mock('../src/utils/database', () => ({
  user: { findUnique: jest.fn(), findMany: jest.fn() },
  backupAssignment: { findMany: jest.fn() },
  shift: { findMany: jest.fn() },
  $disconnect: jest.fn(),
}));
jest.mock('../src/services/rotationService', () => ({
  listPositions: jest.fn(),
  getSchedule: jest.fn(),
  getAllOffDayEntries: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const prisma = require('../src/utils/database');
const rotationService = require('../src/services/rotationService');
const { generateAccessToken } = require('../src/utils/jwt');

const app = express();
app.use('/rotation', require('../src/routes/rotation'));
app.use((err, req, res, next) => res.status(err.statusCode || 500).json({ code: err.code, message: err.message })); // eslint-disable-line no-unused-vars

const EMPLOYEE = { id: 7, username: 'budi', role: 'EMPLOYEE', isActive: true };
const get = (url) => request(app).get(url).set('Authorization', `Bearer ${generateAccessToken(EMPLOYEE)}`);

beforeEach(() => {
  prisma.user.findUnique.mockResolvedValue(EMPLOYEE);
  prisma.user.findMany.mockImplementation(async ({ where }) => (where.employmentType
    ? [{ id: 9, fullName: 'Paruh', schedules: [{ date: new Date('2026-12-29T00:00:00Z'), isOffDay: false, shiftId: 1 }] }]
    : [{ id: 7, fullName: 'Budi' }, { id: 8, fullName: 'Sari' }]));
  prisma.backupAssignment.findMany.mockResolvedValue([
    { id: 1, date: new Date('2026-12-30T00:00:00Z'), absentUserId: 8, backupUserId: 7, absentPositionId: 2, shiftNumber: 1 },
  ]);
  prisma.shift.findMany.mockResolvedValue([{ id: 1, name: 'Shift 1', startTime: '08:00', endTime: '16:00' }]);
  rotationService.listPositions.mockResolvedValue([{ id: 2, name: 'Bar' }]);
  rotationService.getAllOffDayEntries.mockResolvedValue([{ userId: 8, date: '2026-12-30' }]);
  rotationService.getSchedule.mockResolvedValue({
    position: { rosters: ['rahasia-roster'] },
    schedules: [{
      userId: 8,
      shiftNumber: 1,
      inactiveDates: [],
      user: { id: 8, fullName: 'Sari', username: 'rahasia-username' },
      jobdesksByDate: {},
      swapsByDate: {},
      userSchedulesByDate: {
        '2026-12-29': { shiftId: 1, shiftNumber: 1, isOffDay: false, isManualOverride: false, kitchenStation: null, temporaryDepartment: 'PULANG SAKIT' },
      },
    }],
  });
});

describe('GET /rotation/team-schedule', () => {
  test('pegawai mendapat jadwal; tanggal tengah minggu dibulatkan ke Senin', async () => {
    const res = await get('/rotation/team-schedule?weekStart=2027-01-03'); // Minggu
    expect(res.status).toBe(200);
    expect(res.body.data.weekStart).toBe('2026-12-28');
    expect(rotationService.getSchedule).toHaveBeenCalledWith(2, '2026-12-28');
    expect(res.body.data.positions[0].schedule.schedules[0].user.fullName).toBe('Sari');
    expect(res.body.data.backups[0]).toMatchObject({
      date: '2026-12-30', absentUser: { fullName: 'Sari' }, backupUser: { fullName: 'Budi' }, absentPosition: { name: 'Bar' },
    });
    expect(res.body.data.partTime[0].days).toEqual({ '2026-12-29': { isOffDay: false, shiftId: 1 } });
  });

  test('keterangan sakit, username, dan roster tidak ikut terkirim', async () => {
    const res = await get('/rotation/team-schedule?weekStart=2026-12-28');
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/SAKIT|rahasia/);
  });

  test.each(['', '2026-13-01', '2026-02-30', 'abc'])('weekStart tidak valid (%s) ditolak 400', async (value) => {
    expect((await get(`/rotation/team-schedule?weekStart=${value}`)).status).toBe(400);
  });

  test('tanpa token 401, dan endpoint admin tetap 403 untuk pegawai', async () => {
    expect((await request(app).get('/rotation/team-schedule?weekStart=2026-12-28')).status).toBe(401);
    expect((await get('/rotation/all-schedules?weekStart=2026-12-28')).status).toBe(403);
  });

  test('pegawai tidak bisa mengubah libur manual (403)', async () => {
    const res = await request(app).post('/rotation/manual-off-days')
      .set('Authorization', `Bearer ${generateAccessToken(EMPLOYEE)}`);
    expect(res.status).toBe(403);
  });
});
