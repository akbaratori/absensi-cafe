/**
 * Tanya AI mengubah jadwal. OpenRouter dan database dipalsukan. Yang diuji:
 * model hanya bisa MENGUSULKAN; jadwal baru ditulis saat admin menekan
 * Terapkan, dari salinan usulan di server, dan ditolak bila datanya sudah berubah.
 */
jest.mock('axios');
jest.mock('../src/utils/database', () => ({
  $executeRawUnsafe: jest.fn().mockResolvedValue(0),
  $queryRawUnsafe: jest.fn().mockResolvedValue([{ cnt: 1, c: 1 }]),
  $disconnect: jest.fn(),
  user: { findUnique: jest.fn(), findMany: jest.fn() },
  shift: { findMany: jest.fn() },
  position: { findMany: jest.fn() },
  kitchenJobdeskLog: { deleteMany: jest.fn(), createMany: jest.fn() },
  userSchedule: { findMany: jest.fn(), upsert: jest.fn(), count: jest.fn().mockResolvedValue(2) },
  manualOffDay: { deleteMany: jest.fn() },
  auditLog: { create: jest.fn(), createMany: jest.fn() },
  aiConversation: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
  aiMessage: { findFirst: jest.fn(), updateMany: jest.fn() },
  systemConfig: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
}));

const axios = require('axios');
const request = require('supertest');
const prisma = require('../src/utils/database');
const glmService = require('../src/services/glmService');
const { generateAccessToken } = require('../src/utils/jwt');
const app = require('../src/app');

const SHIFTS = [
  { id: 1, name: 'Shift 1 (Pagi)', startTime: '08:15', endTime: '20:00' },
  { id: 2, name: 'Shift 2 (Siang)', startTime: '11:00', endTime: '23:00' },
];
const USERS = [
  { id: 1, fullName: 'Budi Santoso', department: 'BAR', isActive: true },
  { id: 2, fullName: 'Siti Aminah', department: 'KITCHEN', isActive: true },
  { id: 3, fullName: 'Andi Lama', department: 'BAR', isActive: false },
];
// Tanggal jauh ke depan dari "hari ini" tes tetap dalam batas 366 hari.
const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
const plus = (n) => new Date(new Date(`${today}T00:00:00Z`).getTime() + n * 86400000).toISOString().slice(0, 10);
const D1 = plus(1);
const D2 = plus(2);

const row = (userId, date, shiftId, isOffDay = false, extra = {}) => ({
  userId, date: new Date(`${date}T00:00:00.000Z`), shiftId: isOffDay ? null : shiftId, isOffDay,
  kitchenStation: null, temporaryDepartment: null,
  user: { fullName: USERS[userId - 1].fullName, department: USERS[userId - 1].department },
  ...extra,
});

const reply = (message) => ({ data: { choices: [{ message }] } });
const toolCall = (name, args) => reply({
  role: 'assistant', content: null,
  tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});
const answer = (content) => reply({ role: 'assistant', content });
const token = (role, id = 9) => generateAccessToken({ userId: id, role });
const asUser = (role = 'ADMIN') => {
  prisma.user.findUnique.mockResolvedValue({ id: 9, role, isActive: true, fullName: 'Admin' });
};
const chat = (message, role = 'ADMIN') => {
  asUser(role);
  return request(app).post('/api/v1/glm/attendance-chat').set('Authorization', `Bearer ${token(role)}`).send({ message });
};
const act = (action, proposalId, { conversationId = 77, role = 'ADMIN' } = {}) => {
  asUser(role);
  return request(app)
    .post(`/api/v1/glm/conversations/${conversationId}/proposals/${proposalId}/${action}`)
    .set('Authorization', `Bearer ${token(role)}`)
    .send({ changes: [{ userId: 1, date: D1, isOffDay: true }] }); // harus diabaikan server
};
const toolResult = (callIndex = 1) => JSON.parse(
  axios.post.mock.calls[callIndex][1].messages.find((m) => m.role === 'tool').content,
);

beforeEach(() => {
  axios.post.mockReset();
  glmService.apiKey = 'test-key';
  prisma.shift.findMany.mockResolvedValue(SHIFTS);
  prisma.position.findMany.mockResolvedValue([
    { name: 'Bar', jobdesks: [] },
    { name: 'Dapur', jobdesks: [{ name: 'Main Cook' }, { name: 'Support Cook' }, { name: 'Runner / Area' }] },
  ]);
  prisma.kitchenJobdeskLog.deleteMany.mockReset();
  prisma.kitchenJobdeskLog.createMany.mockReset();
  prisma.user.findMany.mockReset().mockImplementation(async ({ where } = {}) => (
    where?.id?.in ? USERS.filter((u) => where.id.in.includes(u.id)) : USERS
  ));
  prisma.userSchedule.findMany.mockReset().mockResolvedValue([row(1, D1, 1), row(2, D1, 2)]);
  prisma.userSchedule.upsert.mockReset().mockImplementation(async ({ create }) => ({ id: 1, ...create }));
  prisma.manualOffDay.deleteMany.mockReset().mockResolvedValue({ count: 0 });
  prisma.auditLog.createMany.mockReset().mockResolvedValue({ count: 1 });
  Object.values(prisma.aiConversation).forEach((fn) => fn.mockReset());
  prisma.aiConversation.create.mockResolvedValue({ id: 77 });
  prisma.aiMessage.findFirst.mockReset();
  prisma.aiMessage.updateMany.mockReset().mockResolvedValue({ count: 1 });
});

/** Minta AI membuat usulan, lalu kembalikan usulan seperti tersimpan di riwayat. */
async function makeProposal(perubahan) {
  axios.post
    .mockResolvedValueOnce(toolCall('usulkan_perubahan_jadwal', { perubahan }))
    .mockResolvedValueOnce(answer('Usulan siap, silakan tekan Terapkan.'));
  const res = await chat('ubah jadwal');
  const saved = prisma.aiConversation.create.mock.calls[0][0].data.messages.create[1];
  return { res, saved };
}

const storeMessage = (saved) => {
  prisma.aiConversation.findFirst.mockResolvedValue({ id: 77 });
  prisma.aiMessage.findFirst.mockResolvedValue({ id: 500, sources: saved.sources });
};

describe('Tanya AI: usulan perubahan jadwal', () => {
  it('membuat usulan tanpa menulis jadwal, lengkap dengan jadwal sebelum dan sesudah', async () => {
    const { res, saved } = await makeProposal([
      { employeeName: 'budi', start: D1, libur: true },
      { employeeName: 'Siti Aminah', start: D1, shiftId: 2 }, // sudah Shift 2
    ]);

    expect(res.status).toBe(200);
    expect(prisma.userSchedule.upsert).not.toHaveBeenCalled();
    const [proposal] = res.body.data.sources;
    expect(proposal).toMatchObject({ type: 'schedule_change', status: 'pending' });
    expect(proposal.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(proposal.changes).toEqual([expect.objectContaining({
      userId: 1, tanggal: D1,
      sebelum: { shiftId: 1, isOffDay: false }, sebelumLabel: 'Shift 1 (Pagi) 08:15–20:00',
      sesudah: { shiftId: null, isOffDay: true }, sesudahLabel: 'Libur',
    })]);
    expect(proposal.unchanged).toEqual([expect.objectContaining({ nama: 'Siti Aminah' })]);
    expect(JSON.parse(saved.sources)[0].id).toBe(proposal.id);

    // Model diberi tahu bahwa belum ada yang disimpan, dan tahu daftar shift.
    expect(toolResult().status).toBe('menunggu konfirmasi admin');
    expect(axios.post.mock.calls[0][1].messages[0].content).toContain('ID 2: Shift 2 (Siang), 11:00–23:00');
  });

  it('rentang tanggal dipecah per hari; jadwal yang belum ada ditandai', async () => {
    const { res } = await makeProposal([{ employeeName: 'Budi', start: D1, end: D2, shiftId: 2 }]);
    const { changes } = res.body.data.sources[0];
    expect(changes.map((c) => c.tanggal)).toEqual([D1, D2]);
    expect(changes[1]).toMatchObject({ sebelum: null, sebelumLabel: 'Belum ada jadwal' });
  });

  it('shift tidak ada, nama ambigu/nonaktif, dan tanggal ngawur dikembalikan ke model', async () => {
    const cases = [
      [{ employeeName: 'Budi', start: D1, shiftId: 9 }, /shiftId 9 tidak ada/],
      [{ employeeName: 'Andi Lama', start: D1, shiftId: 1 }, /Tidak ada pegawai aktif/],
      [{ employeeName: 'Budi', start: '2026-02-30', shiftId: 1 }, /tanggal YYYY-MM-DD yang valid/],
      [{ employeeName: 'Budi', start: D1, shiftId: 1, libur: true }, /pilih salah satu/],
      [{ employeeName: 'Budi', start: D1 }, /isi shiftId, jobdesk/],
    ];
    for (const [item, pattern] of cases) {
      axios.post.mockReset()
        .mockResolvedValueOnce(toolCall('usulkan_perubahan_jadwal', { perubahan: [item] }))
        .mockResolvedValueOnce(answer('Mohon diperjelas.'));
      const res = await chat('ubah');
      expect(res.body.data.sources).toEqual([]);
      expect(toolResult().error).toMatch(pattern);
    }
  });

  it('satu pegawai dua kali di tanggal yang sama ditolak', async () => {
    axios.post
      .mockResolvedValueOnce(toolCall('usulkan_perubahan_jadwal', { perubahan: [
        { employeeName: 'Budi', start: D1, shiftId: 2 },
        { employeeName: 'Budi', start: D1, libur: true },
      ] }))
      .mockResolvedValueOnce(answer('x'));
    await chat('ubah');
    expect(toolResult().error).toMatch(/lebih dari sekali/);
  });

  it('lihat_jadwal menampilkan jadwal per pegawai per hari', async () => {
    prisma.userSchedule.findMany.mockResolvedValue([row(1, D1, 1), row(2, D1, null, true)]);
    axios.post
      .mockResolvedValueOnce(toolCall('lihat_jadwal', { start: D1, end: D1 }))
      .mockResolvedValueOnce(answer('Ini jadwalnya.'));
    const res = await chat('jadwal besok');
    expect(res.body.data.sources[0]).toMatchObject({ type: 'schedule', totalRows: 2 });
    expect(toolResult().jadwal.map((r) => [r.nama, r.jadwal])).toEqual([
      ['Budi Santoso', 'Shift 1 (Pagi) 08:15–20:00'],
      ['Siti Aminah', 'Libur'],
    ]);
  });
});

describe('Tanya AI: jobdesk', () => {
  const working = (station, extra = {}) => row(2, D1, 2, false, { kitchenStation: station, ...extra });

  it('mengusulkan jobdesk tanpa mengubah shift, dan melaporkan jobdesk yang kosong', async () => {
    prisma.userSchedule.findMany.mockResolvedValue([working('Main Cook'), row(2, D2, null, true)]);
    const { res } = await makeProposal([{ employeeName: 'Siti', start: D1, end: D2, jobdesk: ['support cook', 'Runner / Area'] }]);

    const [proposal] = res.body.data.sources;
    expect(proposal.changes).toEqual([expect.objectContaining({
      tanggal: D1,
      sebelum: { shiftId: 2, isOffDay: false, kitchenStation: 'Main Cook' },
      sebelumLabel: 'Shift 2 (Siang) 11:00–23:00 · Main Cook',
      sesudah: { shiftId: 2, isOffDay: false, kitchenStation: 'Support Cook + Runner / Area' },
      sesudahLabel: 'Shift 2 (Siang) 11:00–23:00 · Support Cook + Runner / Area',
    })]);
    expect(proposal.skipped).toEqual([expect.objectContaining({ tanggal: D2, alasan: 'Libur' })]);
    expect(proposal.warnings).toEqual([expect.stringMatching(/Dapur: belum ada yang memegang Main Cook/)]);
    expect(toolResult().peringatanJobdesk).toEqual(proposal.warnings);
    expect(axios.post.mock.calls[0][1].messages[0].content).toContain('- Dapur: Main Cook; Support Cook; Runner / Area');
    expect(prisma.userSchedule.upsert).not.toHaveBeenCalled();
  });

  it('jobdesk ganda dilaporkan; jobdesk yang sudah sama tidak diusulkan', async () => {
    prisma.userSchedule.findMany.mockResolvedValue([working('Main Cook'), row(1, D1, 1, false, { kitchenStation: 'Support Cook + Runner / Area' })]);
    const first = await makeProposal([{ employeeName: 'Siti', start: D1, jobdesk: ['Main Cook', 'Support Cook'] }]);
    expect(first.res.body.data.sources[0].warnings).toEqual([expect.stringMatching(/Support Cook dipegang lebih dari satu/)]);

    axios.post.mockReset();
    const same = await makeProposal([{ employeeName: 'Siti', start: D1, jobdesk: ['Main Cook'] }]);
    expect(same.res.body.data.sources).toEqual([]);
  });

  it('daftar berisi nama gabungan dan satuannya: tidak ada peringatan palsu atau nama berulang', async () => {
    prisma.position.findMany.mockResolvedValue([{
      name: 'Dapur',
      jobdesks: ['Main Cook / Support Cook', 'Support + Helper', 'Checker + Plating', 'Runner + Helper', 'Main Cook', 'Support', 'Plating', 'Checker', 'Runner', 'Helper'].map((name) => ({ name })),
    }]);
    prisma.userSchedule.findMany.mockResolvedValue([
      working('Support + Helper + Support'),
      row(1, D1, 1, false, { kitchenStation: 'Runner + Helper + Runner + Helper' }),
    ]);
    const { res } = await makeProposal([{ employeeName: 'Siti', start: D1, jobdesk: ['Main Cook', 'Main Cook / Support Cook', 'Support + Helper'] }]);
    const [proposal] = res.body.data.sources;
    expect(proposal.changes[0].sebelumLabel).toMatch(/· Support \+ Helper$/);
    expect(proposal.changes[0].sesudah.kitchenStation).toBe('Main Cook / Support Cook + Support + Helper');
    expect(proposal.warnings).toEqual([expect.stringMatching(/belum ada yang memegang Checker, Plating\.$/)]);
  });

  it('nama jobdesk salah, libur + jobdesk, dan hari tanpa jadwal dikembalikan ke model', async () => {
    prisma.userSchedule.findMany.mockResolvedValue([row(2, D1, null, true)]);
    for (const [item, pattern] of [
      [{ employeeName: 'Siti', start: D1, jobdesk: ['Barista'] }, /"Barista" tidak ada. Pilihan: Main Cook/],
      [{ employeeName: 'Siti', start: D1, jobdesk: 'Main Cook' }, /harus berupa daftar/],
      [{ employeeName: 'Siti', start: D1, libur: true, jobdesk: ['Main Cook'] }, /libur tidak bisa diberi jobdesk/],
      [{ employeeName: 'Siti', start: D1, jobdesk: ['Main Cook'] }, /hari kerja yang sudah dijadwalkan.*Libur/],
    ]) {
      axios.post.mockReset()
        .mockResolvedValueOnce(toolCall('usulkan_perubahan_jadwal', { perubahan: [item] }))
        .mockResolvedValueOnce(answer('x'));
      await chat('jobdesk');
      expect(toolResult().error).toMatch(pattern);
    }
  });

  it('lihat_jadwal menyertakan jobdesk dan rekapnya', async () => {
    prisma.userSchedule.findMany.mockResolvedValue([working('Main Cook + Runner / Area'), row(2, D2, 2, false, { kitchenStation: 'Main Cook' })]);
    axios.post.mockResolvedValueOnce(toolCall('lihat_jadwal', { start: D1, end: D2 })).mockResolvedValueOnce(answer('x'));
    await chat('jobdesk siti');
    expect(toolResult().jadwal[0].jobdesk).toBe('Main Cook + Runner / Area');
    expect(toolResult().rekapJobdeskPeriodeIni).toEqual({ 'Siti Aminah': { 'Main Cook': 2, 'Runner / Area': 1 } });
  });

  it('Terapkan menyimpan jobdesk dan log dapur; ditolak bila jobdesk sudah diubah', async () => {
    prisma.userSchedule.findMany.mockResolvedValue([working('Main Cook')]);
    const { saved } = await makeProposal([{ employeeName: 'Siti', start: D1, jobdesk: ['Support Cook'] }]);
    const proposalId = JSON.parse(saved.sources)[0].id;
    storeMessage(saved);

    prisma.userSchedule.findMany.mockResolvedValue([working('Runner / Area')]);
    const stale = await act('apply', proposalId);
    expect(stale.status).toBe(409);
    expect(stale.body.error.message).toMatch(/Runner \/ Area/);
    expect(prisma.userSchedule.upsert).not.toHaveBeenCalled();

    prisma.userSchedule.findMany.mockResolvedValue([working('Main Cook')]);
    expect((await act('apply', proposalId)).body.data.status).toBe('applied');
    expect(prisma.userSchedule.upsert.mock.calls[0][0].create).toMatchObject({
      userId: 2, shiftId: 2, kitchenStation: 'Support Cook', isManualOverride: true,
    });
    expect(prisma.kitchenJobdeskLog.createMany.mock.calls[0][0].data).toEqual([
      expect.objectContaining({ userId: 2, roleCode: 'SUPPORT', packagesAssigned: 'Support Cook' }),
    ]);
  });
});

describe('Terapkan / batalkan usulan', () => {
  it('menerapkan salinan usulan di server, bukan isi body, lalu mencatat audit', async () => {
    const { saved } = await makeProposal([{ employeeName: 'Budi', start: D1, shiftId: 2 }]);
    const proposalId = JSON.parse(saved.sources)[0].id;
    storeMessage(saved);
    prisma.userSchedule.findMany.mockResolvedValue([row(1, D1, 1, false, { kitchenStation: 'GRILL', temporaryDepartment: 'KITCHEN' })]);

    const res = await act('apply', proposalId);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: 'applied', saved: 1, failed: [] });
    expect(prisma.userSchedule.upsert).toHaveBeenCalledTimes(1);
    const { create } = prisma.userSchedule.upsert.mock.calls[0][0];
    expect(create).toMatchObject({
      userId: 1, shiftId: 2, isOffDay: false, kitchenStation: 'GRILL', temporaryDepartment: 'KITCHEN', isManualOverride: true,
    });
    expect(create.date.toISOString()).toBe(`${D1}T00:00:00.000Z`);

    const audit = JSON.parse(prisma.auditLog.createMany.mock.calls[0][0].data[0].details);
    expect(audit).toMatchObject({ userId: 1, shiftId: 2, via: 'TANYA_AI', proposalId });
    expect(prisma.auditLog.createMany.mock.calls[0][0].data[0].userId).toBe(9);

    // Diklaim dulu (applying) dengan kunci isi lama, lalu ditandai applied.
    const [claim, done] = prisma.aiMessage.updateMany.mock.calls.map((c) => c[0]);
    expect(claim.where).toEqual({ id: 500, sources: saved.sources });
    expect(JSON.parse(claim.data.sources)[0].status).toBe('applying');
    expect(JSON.parse(done.data.sources)[0].status).toBe('applied');
  });

  it('klik ganda / sudah diproses -> 409 tanpa menulis jadwal', async () => {
    const { saved } = await makeProposal([{ employeeName: 'Budi', start: D1, shiftId: 2 }]);
    const proposalId = JSON.parse(saved.sources)[0].id;
    storeMessage(saved);

    prisma.aiMessage.updateMany.mockResolvedValueOnce({ count: 0 });
    expect((await act('apply', proposalId)).status).toBe(409);

    const applied = JSON.stringify(JSON.parse(saved.sources).map((s) => ({ ...s, status: 'applied' })));
    prisma.aiMessage.findFirst.mockResolvedValue({ id: 500, sources: applied });
    const again = await act('apply', proposalId);
    expect(again.status).toBe(409);
    expect(again.body.error.message).toMatch(/sudah diterapkan/);
    expect(prisma.userSchedule.upsert).not.toHaveBeenCalled();
  });

  it('jadwal sudah diubah orang lain sejak diusulkan -> 409, tidak ada yang ditulis', async () => {
    const { saved } = await makeProposal([{ employeeName: 'Budi', start: D1, shiftId: 2 }]);
    storeMessage(saved);
    prisma.userSchedule.findMany.mockResolvedValue([row(1, D1, null, true)]);

    const res = await act('apply', JSON.parse(saved.sources)[0].id);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/Budi Santoso tanggal .* sudah berubah menjadi "Libur"/);
    expect(prisma.userSchedule.upsert).not.toHaveBeenCalled();
    expect(prisma.aiMessage.updateMany).not.toHaveBeenCalled();
  });

  it('percakapan admin lain -> 404; pegawai biasa -> 403; id ngawur -> 400', async () => {
    prisma.aiConversation.findFirst.mockResolvedValue(null);
    const id = '11111111-2222-3333-4444-555555555555';
    expect((await act('apply', id)).status).toBe(404);
    expect(prisma.aiConversation.findFirst.mock.calls[0][0].where).toEqual({ id: 77, userId: 9 });
    expect((await act('apply', id, { role: 'EMPLOYEE' })).status).toBe(403);
    expect((await act('apply', 'bukan-uuid')).status).toBe(400);
    expect(prisma.userSchedule.upsert).not.toHaveBeenCalled();
  });

  it('batalkan menandai usulan, setelah itu tidak bisa diterapkan', async () => {
    const { saved } = await makeProposal([{ employeeName: 'Budi', start: D1, shiftId: 2 }]);
    const proposalId = JSON.parse(saved.sources)[0].id;
    storeMessage(saved);

    const res = await act('cancel', proposalId);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('cancelled');
    const stored = prisma.aiMessage.updateMany.mock.calls[0][0].data.sources;

    prisma.aiMessage.findFirst.mockResolvedValue({ id: 500, sources: stored });
    expect((await act('apply', proposalId)).status).toBe(409);
    expect(prisma.userSchedule.upsert).not.toHaveBeenCalled();
  });

  it('gagal simpan semua -> usulan kembali pending supaya bisa dicoba lagi', async () => {
    const { saved } = await makeProposal([{ employeeName: 'Budi', start: D1, shiftId: 2 }]);
    storeMessage(saved);
    prisma.userSchedule.upsert.mockRejectedValue(new Error('db down'));

    const res = await act('apply', JSON.parse(saved.sources)[0].id);
    expect(res.status).toBe(500);
    const last = prisma.aiMessage.updateMany.mock.calls.at(-1)[0];
    expect(JSON.parse(last.data.sources)[0].status).toBe('pending');
  });
});
