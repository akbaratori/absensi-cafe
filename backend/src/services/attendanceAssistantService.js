const prisma = require('../utils/database');
const glmService = require('./glmService');
const attendanceService = require('./attendanceService');
const { AppError } = require('../utils/AppError');
const { toWITA, getPeriodRange, calculateTotalHours } = require('../utils/attendanceHelpers');

/**
 * Asisten AI "Tanya AI" untuk admin.
 *
 * Model TIDAK menghitung apa pun: ia hanya memilih data mana yang dibutuhkan
 * (function calling), lalu server menjalankan fungsi baca-saja di bawah.
 * Angkanya berasal dari `attendanceService.getRecap()`, sumber yang sama dengan
 * halaman Rekap Absensi. Hasil mentahnya ikut dikirim ke UI sebagai `sources`
 * supaya admin bisa mencocokkan jawaban AI dengan data asli.
 *
 * Yang dikirim ke penyedia AI hanya nama, departemen, dan data kehadiran.
 * JANGAN menambahkan gaji, foto, lokasi, IP, atau catatan pegawai di sini.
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
];

const buildSystemPrompt = (today) => `Anda adalah analis data absensi untuk admin sebuah kafe.
Hari ini ${dayName(today)}, ${today} (WITA).

Aturan:
- Untuk setiap pertanyaan tentang data, SELALU panggil fungsi, termasuk pertanyaan lanjutan. Jangan mengambil angka dari ingatan atau dari jawaban sebelumnya.
- Jangan pernah mengarang atau memperkirakan angka. Kutip angka persis seperti hasil fungsi. Jika datanya tidak ada, katakan tidak ada.
- "Bulan ini" berarti tanggal 1 sampai hari ini. Nama bulan tanpa tahun berarti bulan itu yang paling baru dan sudah berjalan.
- "Jumlah masuk" = hariMasuk, yaitu semua hari yang punya catatan absensi (termasuk terlambat dan setengah hari). "tepatWaktu" tidak termasuk yang terlambat.
- Pegawai tanpa catatan absensi belum tentu bolos: bisa libur, cuti, atau lupa absen. Jangan menyebutnya bolos.
- Data yang tersedia hanya kehadiran. Untuk gaji, jadwal, atau pengaturan, arahkan admin ke menu terkait. Anda tidak bisa mengubah data.
- Jawab dalam bahasa Indonesia, ringkas, sebutkan periodenya. Mulai dari jawaban atas pertanyaan, lalu temuan penting bila ada. Tabel per pegawai sudah ditampilkan otomatis di bawah jawaban, jadi jangan menyalin semua barisnya.
- Tulis teks biasa dengan daftar "- " bila perlu. Jangan memakai tabel atau judul markdown.`;

/** Kesalahan argumen dari model: dikembalikan ke model supaya ia memperbaiki. */
class ToolInputError extends Error {}

const normalize = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

async function resolveEmployee(name) {
  const wanted = normalize(name);
  if (!wanted) return null;

  // Dicocokkan di JS, bukan `contains`: collation TiDB bisa case-sensitive.
  const users = await prisma.user.findMany({
    select: { id: true, fullName: true, department: true },
    orderBy: { fullName: 'asc' },
  });
  const exact = users.filter((u) => normalize(u.fullName) === wanted);
  const words = wanted.split(' ');
  const matches = exact.length
    ? exact
    : users.filter((u) => words.every((w) => normalize(u.fullName).includes(w)));

  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    throw new ToolInputError(`Tidak ada pegawai bernama "${name}". Beri tahu admin dan minta ejaan yang benar.`);
  }
  const names = matches.slice(0, 10).map((u) => `${u.fullName} (${u.department})`).join(', ');
  throw new ToolInputError(`Nama "${name}" cocok dengan beberapa pegawai: ${names}. Tanyakan kepada admin yang mana.`);
}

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

const HANDLERS = { rekap_absensi: rekapAbsensi, detail_absensi: detailAbsensi };

async function runTool(call, today) {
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
    return await handler(args || {}, today);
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
  const messages = [
    { role: 'system', content: buildSystemPrompt(today) },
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
      tools: TOOLS,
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
      const { source, forModel } = await runTool(call, today);
      if (source && !sources.some((s) => JSON.stringify(s) === JSON.stringify(source))) sources.push(source);
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(forModel) });
    }
  }
}

module.exports = { ask };
