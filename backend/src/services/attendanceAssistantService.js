const prisma = require('../utils/database');
const glmService = require('./glmService');
const attendanceService = require('./attendanceService');
const { AppError } = require('../utils/AppError');
const { toWITA, getPeriodRange, calculateTotalHours } = require('../utils/attendanceHelpers');
const { ToolInputError, normalize, resolveEmployee } = require('./aiToolHelpers');
const scheduleTools = require('./scheduleAssistantTools');
const generationTool = require('./scheduleGenerationTool');

/**
 * Asisten AI "Tanya AI" untuk admin.
 *
 * Model TIDAK menghitung apa pun: ia hanya memilih data mana yang dibutuhkan
 * (function calling), lalu server menjalankan fungsi di bawah dan di
 * scheduleAssistantTools.js. Angkanya berasal dari `attendanceService.getRecap()`,
 * sumber yang sama dengan halaman Rekap Absensi. Hasil mentahnya ikut dikirim ke
 * UI sebagai `sources` supaya admin bisa mencocokkan jawaban AI dengan data asli.
 *
 * Model tidak bisa menulis ke database. Perubahan jadwal hanya berupa usulan
 * yang diterapkan admin sendiri (aiConversationService.applyProposal).
 *
 * Yang dikirim ke penyedia AI hanya nama, departemen, data kehadiran, jadwal shift, dan jobdesk.
 * JANGAN menambahkan gaji, foto, lokasi, IP, atau catatan pegawai di sini.
 *
 * Pegawai baru: AI hanya menyiapkan DRAF. Akun baru dibuat setelah admin
 * memeriksa draf, mengisi password (dan gaji), lalu menyimpan lewat form
 * pengguna biasa (POST /admin/users). Modul ini tidak pernah menulis user.
 */

const MAX_TOOL_ROUNDS = 4;
// Fungsi Vercel dibatasi 60 detik; sisakan waktu untuk query dan respons.
const TOTAL_BUDGET_MS = 50000;
const MIN_CALL_MS = 3000;
const MAX_DETAIL_RECORDS = 200;
const MAX_DAILY_ROWS = 31;

const DAY_NAMES = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const STATUS_LABELS = {
  PRESENT: 'Tepat waktu',
  LATE: 'Terlambat',
  HALF_DAY: 'Setengah hari',
  ABSENT: 'Tidak hadir',
};

const dayName = (dateStr) => DAY_NAMES[new Date(`${dateStr}T00:00:00Z`).getUTCDay()];
const witaDate = (d) => toWITA(d).toISOString().slice(0, 10);
const witaTime = (d) => toWITA(d).toISOString().slice(11, 16);

const FILTER_PROPERTIES = {
  start: { type: 'string', description: 'Tanggal awal, format YYYY-MM-DD' },
  end: { type: 'string', description: 'Tanggal akhir (inklusif), format YYYY-MM-DD' },
  employeeName: { type: 'string', description: 'Nama satu pegawai. Kosongkan untuk semua pegawai.' },
  department: { type: 'string', description: 'Departemen, mis. BAR atau KITCHEN. Kosongkan untuk semua.' },
};

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'rekap_absensi',
      description: 'Rekap absensi suatu periode (maksimal 366 hari): total dan per pegawai untuk hari masuk, tepat waktu, terlambat, menit terlambat, setengah hari, tidak hadir, cuti, dan jam kerja; plus pola per hari.',
      parameters: { type: 'object', properties: FILTER_PROPERTIES, required: ['start', 'end'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'detail_absensi',
      description: `Catatan absensi satu per satu: tanggal, jam masuk, jam pulang, status. Pakai untuk pertanyaan jam atau tanggal tertentu. Maksimal ${MAX_DETAIL_RECORDS} catatan.`,
      parameters: { type: 'object', properties: FILTER_PROPERTIES, required: ['start', 'end'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'siapkan_pegawai_baru',
      description: 'Menyiapkan draf SATU pegawai baru untuk diperiksa dan disimpan admin. Tidak membuat akun. Panggil sekali per pegawai.',
      parameters: {
        type: 'object',
        properties: {
          fullName: { type: 'string', description: 'Nama lengkap pegawai' },
          department: { type: 'string', enum: ['BAR', 'KITCHEN'] },
          username: { type: 'string', description: 'Hanya bila disebut admin. Kosongkan supaya dibuat otomatis dari nama.' },
          employmentType: { type: 'string', enum: ['FULL_TIME', 'PART_TIME'], description: 'Bawaan FULL_TIME' },
          contractStart: { type: 'string', description: 'Khusus PART_TIME: tanggal mulai kontrak, YYYY-MM-DD' },
          contractEnd: { type: 'string', description: 'Khusus PART_TIME: tanggal selesai kontrak, YYYY-MM-DD' },
        },
        required: ['fullName', 'department'],
      },
    },
  },
];

const ALL_TOOLS = [...TOOLS, ...scheduleTools.TOOLS, ...generationTool.TOOLS];

const describeShifts = (shiftsById) => {
  if (shiftsById.size === 0) return '- (belum ada shift di database)';
  return [...shiftsById.values()].map((s) => `- ID ${s.id}: ${s.name}, ${s.startTime}–${s.endTime}`).join('\n');
};

const describeJobdesks = (positions) => (positions.length
  ? positions.map((p) => `- ${p.name}: ${p.jobdesks.join('; ')}`).join('\n')
  : '- (belum ada; admin menambahkannya di menu Rotasi)');

const buildSystemPrompt = (today, shiftsById, positions) => `Anda adalah asisten admin sebuah kafe untuk data absensi dan jadwal shift.
Hari ini ${dayName(today)}, ${today} (WITA).

Daftar shift:
${describeShifts(shiftsById)}

Daftar jobdesk per posisi:
${describeJobdesks(positions)}

Aturan:
- Untuk setiap pertanyaan tentang data, SELALU panggil fungsi, termasuk pertanyaan lanjutan. Jangan mengambil angka dari ingatan atau dari jawaban sebelumnya.
- Jangan pernah mengarang atau memperkirakan angka. Kutip angka persis seperti hasil fungsi. Jika datanya tidak ada, katakan tidak ada.
- "Bulan ini" berarti tanggal 1 sampai hari ini. Nama bulan tanpa tahun berarti bulan itu yang paling baru dan sudah berjalan.
- "Jumlah masuk" = hariMasuk, yaitu semua hari yang punya catatan absensi (termasuk terlambat dan setengah hari). "tepatWaktu" tidak termasuk yang terlambat.
- Pegawai tanpa catatan absensi belum tentu bolos: bisa libur, cuti, atau lupa absen. Jangan menyebutnya bolos.
- Anda bisa membaca kehadiran, jadwal shift, dan jobdesk. Untuk gaji atau pengaturan lain, arahkan admin ke menu terkait.

Membuat jadwal bulanan:
- Bila admin minta dibuatkan atau digenerate jadwal satu bulan, panggil siapkan_jadwal_bulanan, bukan usulkan_perubahan_jadwal. Bulan yang disebut tanpa tahun, dan "bulan depan", berarti yang terdekat ke depan. Bila bulannya tidak disebut, tanyakan.
- Fungsi itu hanya menyiapkan rencana. Jangan pernah bilang jadwal sudah dibuat. Pembagian shift ditentukan rotasi roster; jangan menyusun pembagian sendiri.
- Sampaikan peringatan yang penting, lalu minta admin memeriksa dan menekan "Generate jadwal". Pembagian per minggu sudah tampil di kartu, jangan disalin semua.
- Penyesuaian untuk orang atau tanggal tertentu dilakukan setelah jadwal dibuat, lewat usulkan_perubahan_jadwal.

Menambah pegawai:
- Untuk menambah pegawai/user baru, panggil siapkan_pegawai_baru. Nama lengkap dan departemen wajib disebut admin; bila belum ada, tanyakan, jangan menebak. Fungsi ini hanya membuat draf: jangan pernah mengatakan akun sudah dibuat. Sebutkan isi drafnya, lalu minta admin menekan "Periksa & simpan" di bawah jawaban.
- Jangan pernah meminta atau mengulang password dan gaji; keduanya diisi admin di form. Mengubah atau menghapus user dilakukan di menu Users.

Menentukan jobdesk:
- Jobdesk diubah lewat usulkan_perubahan_jadwal dengan mengisi "jobdesk" memakai nama persis dari daftar di atas. Bila shift tidak berubah, jangan isi shiftId.
- Generate jadwal bulanan sudah membagi jobdesk otomatis. Ubah jobdesk hanya bila admin memintanya.
- Bila admin menyebut siapa memegang apa, ikuti persis dan jangan mengubah pegawai lain tanpa diminta.
- Bila admin meminta Anda yang membagi: panggil lihat_jadwal dari tanggal 1 bulan itu sampai akhir periode yang diminta, lalu bagikan hanya kepada pegawai posisi itu yang masuk. Setiap jobdesk harus ada yang memegang tiap hari; bila orangnya kurang, rangkap. Beri tiap orang jobdesk yang paling jarang dipegangnya menurut rekapJobdeskPeriodeIni, dan jangan jobdesk yang sama dua hari berturut-turut bila bisa dihindari.
- Membagi jobdesk sendiri paling banyak satu minggu per usulan. Bila diminta lebih, kerjakan minggu pertama lalu tawarkan minggu berikutnya.
- Bila hasil fungsi memuat peringatanJobdesk karena pembagian Anda sendiri, perbaiki dan kirim ulang usulan lengkapnya satu kali. Peringatan yang tersisa sampaikan ke admin.

Mengubah jadwal:
- Bila admin meminta jadwal diubah (ganti shift, liburkan, masukkan kerja, tukar jadwal), panggil usulkan_perubahan_jadwal. Fungsi itu hanya menyiapkan usulan; jadwal baru tersimpan setelah admin menekan "Terapkan" pada kartu usulan. Jangan pernah bilang jadwal sudah diubah atau disimpan.
- Gabungkan semua perubahan dari satu permintaan ke dalam SATU panggilan usulkan_perubahan_jadwal.
- Untuk menukar jadwal dua pegawai, panggil lihat_jadwal dulu untuk tanggal itu, lalu usulkan dua item: masing-masing mendapat jadwal yang lain.
- Pakai shiftId dari daftar shift di atas. "Pagi" dan "siang" mengacu pada nama shift. Bila shift yang dimaksud tidak jelas, tanyakan dulu, jangan menebak.
- "Besok", "lusa", dan nama hari dihitung dari hari ini. Hari tanpa keterangan minggu berarti yang terdekat ke depan.
- Bila fungsi mengembalikan error (nama tidak ditemukan, ambigu, tanggal tidak valid), sampaikan ke admin dan minta kejelasan.
- Setelah usulan siap, tulis ringkas apa yang akan berubah lalu minta admin memeriksa dan menekan "Terapkan".
- Jawab dalam bahasa Indonesia, ringkas, sebutkan periodenya. Mulai dari jawaban atas pertanyaan, lalu temuan penting bila ada. Tabel per pegawai sudah ditampilkan otomatis di bawah jawaban, jadi jangan menyalin semua barisnya.
- Tulis teks biasa dengan daftar "- " bila perlu. Jangan memakai tabel atau judul markdown.`;

/** Periode + filter dari argumen model; tanggal akhir dipotong ke hari ini. */
async function resolveFilters(args, today) {
  if (!args.start || !args.end) {
    throw new ToolInputError('start dan end wajib diisi dengan format YYYY-MM-DD.');
  }
  if (String(args.start) > today) {
    throw new ToolInputError(`Periode belum berjalan. Hari ini ${today}.`);
  }
  const end = String(args.end) > today ? today : args.end;
  const period = getPeriodRange({ start: args.start, end });
  const employee = await resolveEmployee(args.employeeName);
  const department = args.department ? String(args.department).trim().toUpperCase() : null;
  return { period, employee, department: employee ? null : department };
}

async function rekapAbsensi(args, today) {
  const { period, employee, department } = await resolveFilters(args, today);
  const recap = await attendanceService.getRecap({
    start: period.start,
    end: period.end,
    ...(employee ? { userId: employee.id } : {}),
    ...(department ? { department } : {}),
  });
  const s = recap.summary;
  if (department && s.totalEmployees === 0) {
    throw new ToolInputError(`Tidak ada pegawai di departemen "${department}".`);
  }

  const employees = recap.employees.map((e) => ({
    nama: e.fullName,
    departemen: e.department,
    hariMasuk: e.presentDays,
    tepatWaktu: e.present,
    terlambat: e.late,
    menitTerlambat: e.lateMinutes,
    setengahHari: e.halfDay,
    tidakHadir: e.absent,
    hariCuti: e.onLeaveDays,
    belumAbsenPulang: e.daysWithoutClockOut,
    jamKerja: e.totalHours,
  }));
  const total = {
    jumlahPegawai: s.totalEmployees,
    pegawaiTanpaCatatan: s.staffWithoutRecord,
    hariMasuk: recap.employees.reduce((sum, e) => sum + e.presentDays, 0),
    tepatWaktu: s.present,
    terlambat: s.late,
    menitTerlambat: s.totalLateMinutes,
    setengahHari: s.halfDay,
    tidakHadir: s.absent,
    hariCuti: s.onLeaveDays,
    belumAbsenPulang: s.daysWithoutClockOut,
    jamKerja: s.totalHours,
  };

  const perWeekday = DAY_NAMES.map((hari) => ({ hari, catatan: 0, terlambat: 0 }));
  for (const d of recap.daily) {
    const w = perWeekday[new Date(`${d.date}T00:00:00Z`).getUTCDay()];
    w.catatan += d.total;
    w.terlambat += d.late;
  }

  const base = {
    type: 'recap',
    period: { start: period.start, end: period.end },
    filter: employee ? employee.fullName : department,
    total,
    employees,
  };
  return {
    source: base,
    forModel: {
      periode: base.period,
      filter: base.filter || 'semua pegawai',
      toleransiTerlambatMenit: recap.lateGraceMinutes,
      total,
      perPegawai: employees,
      perHariDalamMinggu: perWeekday,
      ...(recap.daily.length <= MAX_DAILY_ROWS ? {
        perTanggal: recap.daily.map((d) => ({
          tanggal: d.date, hari: dayName(d.date), catatan: d.total, terlambat: d.late, setengahHari: d.halfDay, libur: d.holidayName || undefined,
        })),
      } : {}),
    },
  };
}

async function detailAbsensi(args, today) {
  const { period, employee, department } = await resolveFilters(args, today);
  const where = {
    date: { gte: period.startDate, lte: period.endDate },
    ...(employee ? { userId: employee.id } : {}),
    ...(department ? { user: { department } } : {}),
  };
  const [count, rows] = await Promise.all([
    prisma.attendance.count({ where }),
    prisma.attendance.findMany({
      where,
      select: {
        date: true, clockIn: true, clockOut: true, status: true, lateMinutes: true,
        user: { select: { fullName: true } },
      },
      orderBy: [{ date: 'desc' }, { clockIn: 'asc' }],
      take: MAX_DETAIL_RECORDS,
    }),
  ]);

  const records = rows.map((r) => ({
    tanggal: witaDate(r.date),
    nama: r.user.fullName,
    masuk: witaTime(r.clockIn),
    pulang: r.clockOut ? witaTime(r.clockOut) : null,
    status: STATUS_LABELS[r.status] || r.status,
    // Menit telat hanya dihitung untuk status LATE, sama seperti getRecap().
    menitTerlambat: r.status === 'LATE' ? r.lateMinutes : 0,
    jamKerja: r.clockOut ? calculateTotalHours(r.clockIn, r.clockOut) : null,
  }));
  const base = {
    type: 'detail',
    period: { start: period.start, end: period.end },
    filter: employee ? employee.fullName : department,
    totalRecords: count,
    records,
  };
  return {
    source: base,
    forModel: {
      periode: base.period,
      filter: base.filter || 'semua pegawai',
      jumlahCatatan: count,
      ...(count > records.length ? {
        peringatan: `Hanya ${records.length} catatan terbaru yang ditampilkan. Jangan menghitung total dari daftar ini; pakai rekap_absensi.`,
      } : {}),
      catatan: records,
    },
  };
}

const isRealDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
};

/** "Rina Wati" -> "rina.wati"; ditambah angka bila sudah dipakai. */
function availableUsername(wanted, taken) {
  let base = wanted.slice(0, 45);
  if (base.length < 3) base = `user.${base || 'baru'}`;
  let username = base;
  for (let n = 2; taken.has(username.toLowerCase()); n += 1) username = `${base}${n}`;
  return username;
}

/** Draf pegawai baru. Hanya membaca database; penyimpanan dilakukan admin. */
async function siapkanPegawaiBaru(args) {
  const text = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
  const fullName = text(args.fullName);
  if (fullName.length < 2 || fullName.length > 100) {
    throw new ToolInputError('fullName wajib diisi, 2 sampai 100 karakter. Tanyakan kepada admin.');
  }
  const department = text(args.department).toUpperCase();
  if (!['BAR', 'KITCHEN'].includes(department)) {
    throw new ToolInputError('department harus BAR atau KITCHEN. Tanyakan kepada admin.');
  }
  const employmentType = text(args.employmentType).toUpperCase() || 'FULL_TIME';
  if (!['FULL_TIME', 'PART_TIME'].includes(employmentType)) {
    throw new ToolInputError('employmentType harus FULL_TIME atau PART_TIME.');
  }
  const requested = text(args.username);
  if (requested && !/^[a-zA-Z0-9._-]{3,50}$/.test(requested)) {
    throw new ToolInputError('username harus 3 sampai 50 karakter: huruf, angka, titik, garis bawah, atau strip.');
  }

  const draft = { fullName, department, employmentType };
  if (employmentType === 'PART_TIME') {
    for (const key of ['contractStart', 'contractEnd']) {
      const value = text(args[key]);
      if (value && !isRealDate(value)) throw new ToolInputError(`${key} bukan tanggal YYYY-MM-DD yang valid.`);
      if (value) draft[key] = value;
    }
    if (draft.contractStart && draft.contractEnd && draft.contractEnd < draft.contractStart) {
      throw new ToolInputError('contractEnd tidak boleh sebelum contractStart.');
    }
  }

  const users = await prisma.user.findMany({ select: { username: true, fullName: true } });
  const taken = new Set(users.map((u) => String(u.username || '').toLowerCase()));
  const fromName = fullName.normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9 ]/g, '').trim().replace(/ +/g, '.');
  draft.username = availableUsername(requested || fromName, taken);

  const warnings = [];
  if (requested && draft.username !== requested) {
    warnings.push(`Username "${requested}" sudah dipakai, diganti "${draft.username}".`);
  }
  if (users.some((u) => normalize(u.fullName) === normalize(fullName))) {
    warnings.push(`Sudah ada pegawai bernama "${fullName}". Pastikan ini orang yang berbeda.`);
  }

  return {
    source: { type: 'user_draft', draft, warnings },
    forModel: { status: 'DRAF, akun belum dibuat', draf: draft, peringatan: warnings },
  };
}

const HANDLERS = {
  rekap_absensi: (args, ctx) => rekapAbsensi(args, ctx.today),
  detail_absensi: (args, ctx) => detailAbsensi(args, ctx.today),
  siapkan_pegawai_baru: siapkanPegawaiBaru,
  ...scheduleTools.HANDLERS,
  ...generationTool.HANDLERS,
};

async function runTool(call, ctx) {
  const handler = Object.prototype.hasOwnProperty.call(HANDLERS, call.function?.name)
    ? HANDLERS[call.function.name]
    : null;
  if (!handler) return { forModel: { error: 'Fungsi tidak dikenal.' } };

  let args;
  try {
    args = JSON.parse(call.function.arguments || '{}');
  } catch {
    return { forModel: { error: 'Argumen bukan JSON yang valid.' } };
  }
  try {
    return await handler(args || {}, ctx);
  } catch (err) {
    // Hanya kesalahan input yang boleh dibaca model. Error DB dll. diteruskan
    // supaya admin melihat kegagalan, bukan jawaban yang terdengar meyakinkan.
    if (err instanceof ToolInputError || err.code === 'INVALID_DATE_RANGE') {
      return { forModel: { error: err.message } };
    }
    throw err;
  }
}

/**
 * @param {String} question
 * @param {Array<{role: 'user'|'assistant', content: String}>} history
 * @returns {Promise<{answer: String, sources: Array}>}
 */
async function ask(question, history = []) {
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  const today = witaDate(new Date());
  const [shiftsById, positions] = await Promise.all([scheduleTools.loadShifts(), scheduleTools.loadPositions()]);
  const ctx = { today, shiftsById, positions };
  const messages = [
    { role: 'system', content: buildSystemPrompt(today, shiftsById, positions) },
    ...history,
    { role: 'user', content: question },
  ];
  const sources = [];

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round += 1) {
    const remaining = deadline - Date.now();
    if (remaining < MIN_CALL_MS) {
      throw new AppError('AI terlalu lama merespons. Coba lagi atau persempit periodenya.', 504, 'AI_TIMEOUT');
    }
    // Putaran terakhir: model harus menjawab dengan data yang ada. `tools` tetap
    // dikirim karena wajib ada selama percakapan memuat tool_calls.
    const message = await glmService.complete(messages, {
      tools: ALL_TOOLS,
      toolChoice: round < MAX_TOOL_ROUNDS ? 'auto' : 'none',
      timeout: remaining,
    });

    const calls = message.tool_calls || [];
    if (calls.length === 0 || round === MAX_TOOL_ROUNDS) {
      const answer = String(message.content || '').trim();
      if (!answer) throw new AppError('AI tidak memberikan jawaban. Coba ulangi pertanyaannya.', 502, 'AI_EMPTY_RESPONSE');
      return { answer, sources };
    }

    messages.push({ ...message, role: 'assistant', content: message.content || '' });
    for (const call of calls) {
      const { source, forModel } = await runTool(call, ctx);
      if (source?.type === 'schedule_change') {
        // Satu jawaban = paling banyak satu usulan: usulan revisi menggantikan yang lama.
        const old = sources.findIndex((s) => s.type === 'schedule_change');
        if (old !== -1) sources.splice(old, 1);
      }
      if (source && !sources.some((s) => JSON.stringify(s) === JSON.stringify(source))) sources.push(source);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(forModel) });
    }
  }
}

module.exports = { ask };
