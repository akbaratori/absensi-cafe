/**
 * Tanya AI (POST /glm/attendance-chat). OpenRouter dan database dipalsukan, jadi yang
 * diuji adalah pengaman di sekitar model: hak akses, periode, angka yang
 * dikirim, privasi, dan penanganan kegagalan.
 */
jest.mock('axios');
jest.mock('../src/utils/database', () => ({
  $executeRawUnsafe: jest.fn().mockResolvedValue(0),
  $queryRawUnsafe: jest.fn().mockResolvedValue([{ cnt: 1, c: 1 }]),
  $disconnect: jest.fn(),
  user: { findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn() },
  attendance: { findMany: jest.fn(), count: jest.fn() },
  leave: { findMany: jest.fn().mockResolvedValue([]) },
  publicHoliday: { findMany: jest.fn().mockResolvedValue([]) },
  shift: { findMany: jest.fn().mockResolvedValue([]) },
  position: { findMany: jest.fn().mockResolvedValue([]) },
  aiConversation: { findMany: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn(), deleteMany: jest.fn() },
  systemConfig: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
}));

const axios = require('axios');
const request = require('supertest');
const prisma = require('../src/utils/database');
const glmService = require('../src/services/glmService');
const { generateAccessToken } = require('../src/utils/jwt');
const app = require('../src/app');

const USERS = [
  { id: 1, fullName: 'Budi Santoso', employeeId: 'E1', department: 'BAR', isActive: true, hourlyRate: 99999 },
  { id: 2, fullName: 'Siti Aminah', employeeId: 'E2', department: 'KITCHEN', isActive: true },
  { id: 3, fullName: 'Budi Hartono', employeeId: 'E3', department: 'BAR', isActive: true },
];
const wita = (date, time) => new Date(`${date}T${time}:00+08:00`);
const rec = (userId, date, status, lateMinutes = 0) => ({
  userId, date: wita(date, '00:00'), clockIn: wita(date, '11:00'), clockOut: wita(date, '19:00'),
  status, lateMinutes, user: { fullName: USERS[userId - 1].fullName },
});

const reply = (message) => ({ data: { choices: [{ message }] } });
const toolCall = (args, name = 'rekap_absensi') => reply({
  role: 'assistant', content: null,
  tool_calls: [{ id: 'c1', type: 'function', function: { name, arguments: JSON.stringify(args) } }],
});
const answer = (content) => reply({ role: 'assistant', content });
const token = (role) => generateAccessToken({ userId: 9, role });
const send = (body, role = 'ADMIN') => {
  prisma.user.findUnique.mockResolvedValue({ id: 9, role, isActive: true, fullName: 'X' });
  return request(app).post('/api/v1/glm/attendance-chat').set('Authorization', `Bearer ${token(role)}`).send(body);
};
const toolResult = (callIndex = 1) => JSON.parse(
  axios.post.mock.calls[callIndex][1].messages.find((m) => m.role === 'tool').content,
);

beforeEach(() => {
  axios.post.mockReset();
  glmService.apiKey = 'test-key';
  prisma.user.findMany.mockResolvedValue(USERS);
  Object.values(prisma.aiConversation).forEach((fn) => fn.mockReset());
  prisma.aiConversation.create.mockResolvedValue({ id: 77 });
  prisma.attendance.count.mockResolvedValue(4);
  prisma.attendance.findMany.mockReset().mockResolvedValue([
    rec(1, '2025-12-01', 'PRESENT'),
    rec(1, '2025-12-02', 'LATE', 20),
    rec(2, '2025-12-01', 'LATE', 5),
    rec(2, '2025-12-02', 'HALF_DAY'),
  ]);
});

describe('POST /glm/attendance-chat', () => {
  it('menolak tanpa token dan pegawai biasa', async () => {
    expect((await request(app).post('/api/v1/glm/attendance-chat').send({ message: 'a' })).status).toBe(401);
    expect((await send({ message: 'rekap' }, 'EMPLOYEE')).status).toBe(403);
    expect(axios.post).not.toHaveBeenCalled();
  });

  it('menolak pesan kosong dan conversationId ngawur', async () => {
    expect((await send({ message: '  ' })).status).toBe(400);
    expect((await send({ message: 'a', conversationId: 'abc' })).status).toBe(400);
  });

  it('mengirim angka rekap ke model dan ke UI', async () => {
    axios.post
      .mockResolvedValueOnce(toolCall({ start: '2025-12-01', end: '2025-12-31' }))
      .mockResolvedValueOnce(answer('Terlambat 2 kali.'));
    const res = await send({ message: 'rekap desember' });

    expect(res.status).toBe(200);
    expect(res.body.data.answer).toBe('Terlambat 2 kali.');
    const expected = { hariMasuk: 4, tepatWaktu: 1, terlambat: 2, menitTerlambat: 25, setengahHari: 1, jamKerja: 32 };
    expect(res.body.data.sources[0].total).toMatchObject(expected);
    expect(toolResult().total).toMatchObject(expected);
  });

  it('tidak mengirim gaji ke penyedia AI', async () => {
    axios.post
      .mockResolvedValueOnce(toolCall({ start: '2025-12-01', end: '2025-12-31' }))
      .mockResolvedValueOnce(answer('ok'));
    await send({ message: 'rekap' });
    expect(JSON.stringify(axios.post.mock.calls)).not.toMatch(/99999|hourlyRate|Salary/);
  });

  it('memotong tanggal akhir ke hari ini (WITA)', async () => {
    const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
    axios.post
      .mockResolvedValueOnce(toolCall({ start: `${today.slice(0, 7)}-01`, end: '2999-12-31' }))
      .mockResolvedValueOnce(answer('ok'));
    const res = await send({ message: 'bulan ini' });
    expect(res.body.data.sources[0].period.end).toBe(today);
  });

  it('nama ambigu dikembalikan ke model, tidak ditebak', async () => {
    axios.post
      .mockResolvedValueOnce(toolCall({ start: '2025-12-01', end: '2025-12-31', employeeName: 'budi' }))
      .mockResolvedValueOnce(answer('Budi yang mana?'));
    const res = await send({ message: 'rekap budi' });
    expect(toolResult().error).toMatch(/Budi Santoso.*|Budi Hartono/);
    expect(res.body.data.sources).toEqual([]);
  });

  it('detail_absensi menampilkan jam WITA', async () => {
    axios.post
      .mockResolvedValueOnce(toolCall({ start: '2025-12-01', end: '2025-12-02' }, 'detail_absensi'))
      .mockResolvedValueOnce(answer('ok'));
    const res = await send({ message: 'jam masuk' });
    expect(res.body.data.sources[0].records[0]).toMatchObject({ tanggal: '2025-12-01', masuk: '11:00', pulang: '19:00' });
  });

  it('error database tidak disamarkan menjadi jawaban AI', async () => {
    prisma.attendance.findMany.mockRejectedValue(new Error('db mati'));
    axios.post.mockResolvedValueOnce(toolCall({ start: '2025-12-01', end: '2025-12-31' }));
    expect((await send({ message: 'rekap' })).status).toBe(500);
    expect(axios.post).toHaveBeenCalledTimes(1);
  });

  it('berhenti walau model terus memanggil fungsi', async () => {
    axios.post.mockResolvedValue(toolCall({ start: '2025-12-01', end: '2025-12-31' }));
    expect((await send({ message: 'rekap' })).status).toBe(502);
    expect(axios.post).toHaveBeenCalledTimes(5);
    expect(axios.post.mock.calls[3][1].tool_choice).toBe('auto');
    expect(axios.post.mock.calls[4][1].tool_choice).toBe('none');
  });

  it('memanggil OpenRouter dengan provider yang tidak menyimpan data', async () => {
    axios.post.mockResolvedValueOnce(answer('halo'));
    await send({ message: 'halo' });
    const [url, body] = axios.post.mock.calls[0];
    expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect(body.provider).toEqual({ data_collection: 'deny' });
    expect(body.tools.map((t) => t.function.name)).toEqual(expect.arrayContaining([
      'rekap_absensi', 'siapkan_pegawai_baru', 'usulkan_perubahan_jadwal', 'siapkan_jadwal_bulanan',
    ]));
  });

  it('saldo habis, termasuk error di dalam HTTP 200, dilaporkan jelas', async () => {
    axios.post.mockRejectedValueOnce({ response: { status: 402 } });
    expect((await send({ message: 'a' })).body.error.code).toBe('AI_NO_CREDITS');
    axios.post.mockResolvedValueOnce({ data: { error: { code: 402, message: 'x' } } });
    expect((await send({ message: 'a' })).body.error.code).toBe('AI_NO_CREDITS');
  });

  it('endpoint AI lama juga menolak pegawai biasa', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: 9, role: 'EMPLOYEE', isActive: true });
    const auth = ['Authorization', `Bearer ${token('EMPLOYEE')}`];
    expect((await request(app).post('/api/v1/glm/chat').set(...auth).send({ message: 'a' })).status).toBe(403);
    expect((await request(app).get('/api/v1/glm/health').set(...auth)).status).toBe(403);
    expect(axios.post).not.toHaveBeenCalled();
  });

  describe('draf pegawai baru', () => {
    const draftWith = async (args) => {
      axios.post
        .mockResolvedValueOnce(toolCall(args, 'siapkan_pegawai_baru'))
        .mockResolvedValueOnce(answer('Draf siap.'));
      const res = await send({ message: 'tambah pegawai' });
      expect(res.status).toBe(200);
      expect(prisma.user.create).not.toHaveBeenCalled();
      return res.body.data.sources;
    };

    it('menyiapkan draf tanpa membuat akun, dan membuang field di luar draf', async () => {
      const [source] = await draftWith({ fullName: ' Rina  Wati ', department: 'kitchen', role: 'ADMIN', password: 'rahasia1' });
      expect(source).toEqual({
        type: 'user_draft',
        draft: { fullName: 'Rina Wati', department: 'KITCHEN', employmentType: 'FULL_TIME', username: 'rina.wati' },
        warnings: [],
      });
    });

    it('username terpakai diganti dan nama kembar diberi peringatan', async () => {
      prisma.user.findMany.mockResolvedValue([{ username: 'Budi', fullName: 'Budi Santoso' }]);
      const [source] = await draftWith({ fullName: 'budi santoso', department: 'BAR', username: 'budi' });
      expect(source.draft.username).toBe('budi2');
      expect(source.warnings).toHaveLength(2);
    });

    it.each([
      [{ fullName: 'Rina' }, /department/],
      [{ department: 'BAR' }, /fullName/],
      [{ fullName: 'Rina', department: 'BAR', username: 'a b' }, /username/],
      [{ fullName: 'Rina', department: 'BAR', employmentType: 'PART_TIME', contractStart: '2026-02-31' }, /contractStart/],
      [{ fullName: 'Rina', department: 'BAR', employmentType: 'PART_TIME', contractStart: '2026-03-01', contractEnd: '2026-02-01' }, /contractEnd/],
    ])('data kurang atau salah dikembalikan ke model: %j', async (args, message) => {
      expect(await draftWith(args)).toEqual([]);
      expect(toolResult().error).toMatch(message);
    });
  });

  describe('riwayat chat', () => {
    const call = (method, path, role = 'ADMIN') => {
      prisma.user.findUnique.mockResolvedValue({ id: 9, role, isActive: true });
      return request(app)[method](`/api/v1/glm/conversations${path}`).set('Authorization', `Bearer ${token(role)}`);
    };

    it('menyimpan percakapan baru milik admin yang login', async () => {
      axios.post.mockResolvedValueOnce(answer('halo juga'));
      const res = await send({ message: 'halo' });
      expect(res.body.data).toMatchObject({ conversationId: 77, saved: true });
      const { data } = prisma.aiConversation.create.mock.calls[0][0];
      expect(data).toMatchObject({ userId: 9, title: 'halo' });
      expect(data.messages.create.map((m) => [m.role, m.content])).toEqual([['user', 'halo'], ['assistant', 'halo juga']]);
    });

    it('melanjutkan percakapan dengan konteks dari database, urut lama ke baru', async () => {
      prisma.aiConversation.findFirst.mockResolvedValue({ messages: [{ role: 'assistant', content: 'j1' }, { role: 'user', content: 't1' }] });
      axios.post.mockResolvedValueOnce(answer('j2'));
      const res = await send({ message: 't2', conversationId: 5 });
      expect(prisma.aiConversation.findFirst.mock.calls[0][0].where).toEqual({ id: 5, userId: 9 });
      expect(axios.post.mock.calls[0][1].messages.slice(1).map((m) => m.content)).toEqual(['t1', 'j1', 't2']);
      expect(prisma.aiConversation.update.mock.calls[0][0].where).toEqual({ id: 5 });
      expect(res.body.data.conversationId).toBe(5);
    });

    it('percakapan admin lain -> 404 tanpa memanggil AI', async () => {
      prisma.aiConversation.findFirst.mockResolvedValue(null);
      prisma.aiConversation.deleteMany.mockResolvedValue({ count: 0 });
      expect((await send({ message: 'a', conversationId: 5 })).status).toBe(404);
      expect((await call('get', '/5')).status).toBe(404);
      expect((await call('delete', '/5')).status).toBe(404);
      expect(prisma.aiConversation.deleteMany.mock.calls[0][0].where).toEqual({ id: 5, userId: 9 });
      expect(axios.post).not.toHaveBeenCalled();
    });

    it('gagal menyimpan tidak menghilangkan jawaban; gagal menjawab tidak disimpan', async () => {
      prisma.aiConversation.create.mockRejectedValueOnce(new Error('db'));
      axios.post.mockResolvedValueOnce(answer('ok'));
      const res = await send({ message: 'a' });
      expect(res.body.data).toMatchObject({ answer: 'ok', saved: false, conversationId: null });
      prisma.aiConversation.create.mockClear();
      axios.post.mockRejectedValueOnce({ response: { status: 402 } });
      await send({ message: 'a' });
      expect(prisma.aiConversation.create).not.toHaveBeenCalled();
    });

    it('daftar, buka, dan validasi; pegawai biasa ditolak', async () => {
      prisma.aiConversation.findMany.mockResolvedValue([{ id: 5, title: 't' }]);
      prisma.aiConversation.findFirst.mockResolvedValue({ id: 5, title: 't', messages: [{ role: 'user', content: 'a', sources: null }, { role: 'assistant', content: 'b', sources: '[{"type":"recap"}]' }] });
      expect((await call('get', '')).body.data).toHaveLength(1);
      expect(prisma.aiConversation.findMany.mock.calls[0][0].where).toEqual({ userId: 9 });
      expect((await call('get', '/5')).body.data.messages.map((m) => m.sources)).toEqual([[], [{ type: 'recap' }]]);
      expect((await call('get', '/abc')).status).toBe(400);
      expect((await call('get', '', 'EMPLOYEE')).status).toBe(403);
      expect((await call('delete', '/5', 'EMPLOYEE')).status).toBe(403);
    });
  });

  it('kunci kosong / ditolak -> 503, bukan 401 yang me-logout admin', async () => {
    axios.post.mockRejectedValueOnce({ response: { status: 401 } });
    expect((await send({ message: 'rekap' })).status).toBe(503);
    glmService.apiKey = '';
    const res = await send({ message: 'rekap' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('AI_NOT_CONFIGURED');
  });
});
