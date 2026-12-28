const crypto = require('crypto');
const prisma = require('../utils/database');
const { ToolInputError, resolveEmployee } = require('./aiToolHelpers');

/**
 * Fungsi jadwal untuk Tanya AI.
 *
 * `lihat_jadwal` hanya membaca. `usulkan_perubahan_jadwal` tidak menyimpan apa
 * pun: ia memeriksa nama, tanggal, dan shift, lalu mengembalikan usulan
 * (source bertipe `schedule_change`). Usulan itu disimpan bersama jawaban di
 * riwayat chat, dan baru ditulis ke jadwal saat admin menekan "Terapkan"
 * (lihat aiConversationService.applyProposal). Jadi model tidak pernah
 * mengubah data sendiri, dan yang diterapkan adalah salinan di server,
 * bukan data kiriman browser.
 */

const MAX_VIEW_DAYS = 31;
const MAX_VIEW_ROWS = 400;
const MAX_CHANGE_CELLS = 100;
const MAX_DAYS_FROM_TODAY = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

const DAY_NAMES = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
const dayName = (dateStr) => DAY_NAMES[new Date(`${dateStr}T00:00:00Z`).getUTCDay()];
// Jadwal lama ada yang tersimpan di tengah malam WITA, yang baru di 00:00 UTC.
// Keduanya jatuh di tanggal WITA yang sama.
const toWitaDateStr = (d) => new Date(new Date(d).getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);

const parseDate = (value, field) => {
  const s = String(value || '').trim();
  const d = new Date(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw new ToolInputError(`${field} harus berupa tanggal YYYY-MM-DD yang valid, bukan "${value}".`);
  }
  return s;
};

const daysBetween = (a, b) => Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / DAY_MS);

const dateRange = (start, end) => {
  const out = [];
  for (let d = new Date(`${start}T00:00:00Z`); d <= new Date(`${end}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + 1)) {
    out.push(d.toISOString().slice(0, 10));
  }
  return out;
};

/** Label satu sel jadwal, mis. "Shift 1 (Pagi) 08:15–20:00" atau "Libur". */
function describeSlot(slot, shiftsById) {
  if (!slot) return 'Belum ada jadwal';
  if (slot.isOffDay) return 'Libur';
  const shift = slot.shiftId ? shiftsById.get(slot.shiftId) : null;
  if (!shift) return slot.shiftId ? `Shift #${slot.shiftId}` : 'Belum ada shift';
  return `${shift.name} ${shift.startTime}–${shift.endTime}`;
}

/**
 * Jadwal yang tersimpan sekarang, per `${userId}|${tanggal}`.
 * Bila ada baris ganda untuk hari yang sama, dipilih baris 00:00 UTC karena
 * baris itulah yang ditimpa upsertSingleSchedule.
 */
async function loadCurrentSchedules(userIds, dates) {
  if (userIds.length === 0 || dates.length === 0) return new Map();
  const sorted = [...dates].sort();
  const rows = await prisma.userSchedule.findMany({
    where: {
      userId: { in: [...new Set(userIds)] },
      date: {
        gte: new Date(`${sorted[0]}T00:00:00+08:00`),
        lte: new Date(`${sorted[sorted.length - 1]}T23:59:59.999+08:00`),
      },
    },
    select: { userId: true, date: true, shiftId: true, isOffDay: true, kitchenStation: true, temporaryDepartment: true },
  });
  const map = new Map();
  for (const r of rows) {
    const day = toWitaDateStr(r.date);
    const key = `${r.userId}|${day}`;
    const isCanonical = new Date(r.date).toISOString() === `${day}T00:00:00.000Z`;
    if (!map.has(key) || isCanonical) map.set(key, r);
  }
  return map;
}

const sameSlot = (current, target) => {
  if (!current) return false;
  if (target.isOffDay) return Boolean(current.isOffDay);
  return !current.isOffDay && current.shiftId === target.shiftId;
};

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'lihat_jadwal',
      description: `Jadwal shift yang tersimpan: per tanggal dan pegawai, shift apa atau libur. Maksimal ${MAX_VIEW_DAYS} hari. Pakai sebelum mengusulkan perubahan bila perlu tahu jadwal sekarang, mis. untuk menukar jadwal dua pegawai.`,
      parameters: {
        type: 'object',
        properties: {
          start: { type: 'string', description: 'Tanggal awal, format YYYY-MM-DD' },
          end: { type: 'string', description: 'Tanggal akhir (inklusif), format YYYY-MM-DD' },
          employeeName: { type: 'string', description: 'Nama satu pegawai. Kosongkan untuk semua pegawai.' },
          department: { type: 'string', description: 'Departemen, mis. BAR atau KITCHEN. Kosongkan untuk semua.' },
        },
        required: ['start', 'end'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'usulkan_perubahan_jadwal',
      description: `Siapkan perubahan jadwal untuk dikonfirmasi admin. TIDAK menyimpan apa pun: admin menyimpannya dengan tombol "Terapkan". Satu item = satu pegawai, satu tanggal atau rentang tanggal, menjadi satu shift atau libur. Untuk menukar jadwal dua pegawai, kirim dua item. Maksimal ${MAX_CHANGE_CELLS} hari-pegawai sekali usul.`,
      parameters: {
        type: 'object',
        properties: {
          perubahan: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                employeeName: { type: 'string', description: 'Nama pegawai' },
                start: { type: 'string', description: 'Tanggal, format YYYY-MM-DD' },
                end: { type: 'string', description: 'Tanggal akhir (inklusif) bila rentang. Kosongkan untuk satu hari.' },
                shiftId: { type: 'integer', description: 'ID shift tujuan dari daftar shift. Kosongkan bila libur.' },
                libur: { type: 'boolean', description: 'true untuk menjadikan hari itu libur' },
              },
              required: ['employeeName', 'start'],
            },
          },
        },
        required: ['perubahan'],
      },
    },
  },
];

async function lihatJadwal(args, { today, shiftsById }) {
  const start = parseDate(args.start, 'start');
  const end = parseDate(args.end, 'end');
  if (end < start) throw new ToolInputError('end tidak boleh sebelum start.');
  if (daysBetween(start, end) + 1 > MAX_VIEW_DAYS) {
    throw new ToolInputError(`Periode maksimal ${MAX_VIEW_DAYS} hari. Pecah menjadi beberapa panggilan.`);
  }
  const employee = await resolveEmployee(args.employeeName);
  const department = !employee && args.department ? String(args.department).trim().toUpperCase() : null;

  const rows = await prisma.userSchedule.findMany({
    where: {
      date: { gte: new Date(`${start}T00:00:00+08:00`), lte: new Date(`${end}T23:59:59.999+08:00`) },
      ...(employee ? { userId: employee.id } : {}),
      ...(department ? { user: { department } } : {}),
    },
    select: {
      userId: true, date: true, shiftId: true, isOffDay: true, temporaryDepartment: true,
      user: { select: { fullName: true, department: true } },
    },
    orderBy: [{ date: 'asc' }],
  });

  // Satu baris per pegawai per hari (lihat loadCurrentSchedules soal baris ganda).
  const byKey = new Map();
  for (const r of rows) {
    const day = toWitaDateStr(r.date);
    const key = `${r.userId}|${day}`;
    if (!byKey.has(key) || new Date(r.date).toISOString() === `${day}T00:00:00.000Z`) byKey.set(key, { ...r, day });
  }
  const all = [...byKey.values()]
    .sort((a, b) => a.day.localeCompare(b.day) || a.user.fullName.localeCompare(b.user.fullName))
    .map((r) => ({
      tanggal: r.day,
      hari: dayName(r.day),
      nama: r.user.fullName,
      departemen: r.temporaryDepartment || r.user.department,
      jadwal: describeSlot(r, shiftsById),
      shiftId: r.isOffDay ? null : r.shiftId,
    }));
  const list = all.slice(0, MAX_VIEW_ROWS);

  const base = {
    type: 'schedule',
    period: { start, end },
    filter: employee ? employee.fullName : department,
    totalRows: all.length,
    rows: list,
  };
  return {
    source: base,
    forModel: {
      hariIni: today,
      periode: base.period,
      filter: base.filter || 'semua pegawai',
      jumlahBaris: all.length,
      ...(all.length > list.length ? { peringatan: `Hanya ${list.length} baris pertama yang ditampilkan. Persempit periode atau pegawainya.` } : {}),
      ...(all.length === 0 ? { catatan: 'Belum ada jadwal tersimpan di periode ini.' } : {}),
      jadwal: list,
    },
  };
}

async function usulkanPerubahanJadwal(args, { today, shiftsById }) {
  const items = Array.isArray(args.perubahan) ? args.perubahan : [];
  if (items.length === 0) throw new ToolInputError('perubahan wajib berisi minimal satu item.');

  const cells = [];
  for (const [i, item] of items.entries()) {
    const label = `Item ${i + 1}`;
    if (!item || typeof item !== 'object') throw new ToolInputError(`${label} tidak valid.`);
    const isOffDay = item.libur === true;
    const shiftId = item.shiftId === undefined || item.shiftId === null || item.shiftId === '' ? null : Number(item.shiftId);
    if (isOffDay && shiftId !== null) throw new ToolInputError(`${label}: pilih salah satu, shiftId atau libur.`);
    if (!isOffDay && shiftId === null) throw new ToolInputError(`${label}: isi shiftId, atau libur: true.`);
    if (!isOffDay && !shiftsById.has(shiftId)) {
      throw new ToolInputError(`${label}: shiftId ${item.shiftId} tidak ada. Pakai ID dari daftar shift.`);
    }

    const start = parseDate(item.start, `${label} start`);
    const end = item.end ? parseDate(item.end, `${label} end`) : start;
    if (end < start) throw new ToolInputError(`${label}: end tidak boleh sebelum start.`);
    for (const d of [start, end]) {
      if (Math.abs(daysBetween(today, d)) > MAX_DAYS_FROM_TODAY) {
        throw new ToolInputError(`${label}: tanggal ${d} terlalu jauh dari hari ini (${today}).`);
      }
    }
    if (daysBetween(start, end) + 1 > MAX_CHANGE_CELLS) {
      throw new ToolInputError(`Maksimal ${MAX_CHANGE_CELLS} hari-pegawai sekali usul.`);
    }

    const employee = await resolveEmployee(item.employeeName, { activeOnly: true });
    if (!employee) throw new ToolInputError(`${label}: employeeName wajib diisi.`);
    for (const date of dateRange(start, end)) {
      cells.push({ employee, date, target: { shiftId: isOffDay ? null : shiftId, isOffDay } });
    }
  }

  if (cells.length > MAX_CHANGE_CELLS) {
    throw new ToolInputError(`Usulan berisi ${cells.length} hari-pegawai, maksimal ${MAX_CHANGE_CELLS}. Pecah menjadi beberapa usulan.`);
  }
  const seen = new Set();
  for (const c of cells) {
    const key = `${c.employee.id}|${c.date}`;
    if (seen.has(key)) {
      throw new ToolInputError(`${c.employee.fullName} tanggal ${c.date} muncul lebih dari sekali. Satu pegawai hanya boleh punya satu jadwal per hari.`);
    }
    seen.add(key);
  }

  const current = await loadCurrentSchedules(cells.map((c) => c.employee.id), cells.map((c) => c.date));
  const changes = [];
  const unchanged = [];
  for (const c of cells.sort((a, b) => a.date.localeCompare(b.date) || a.employee.fullName.localeCompare(b.employee.fullName))) {
    const now = current.get(`${c.employee.id}|${c.date}`) || null;
    const row = {
      userId: c.employee.id,
      nama: c.employee.fullName,
      tanggal: c.date,
      hari: dayName(c.date),
      sebelum: now ? { shiftId: now.isOffDay ? null : now.shiftId, isOffDay: Boolean(now.isOffDay) } : null,
      sebelumLabel: describeSlot(now, shiftsById),
      sesudah: c.target,
      sesudahLabel: describeSlot(c.target, shiftsById),
    };
    (sameSlot(now, c.target) ? unchanged : changes).push(row);
  }

  const summary = (rows) => rows.map((r) => ({ nama: r.nama, tanggal: r.tanggal, hari: r.hari, dari: r.sebelumLabel, menjadi: r.sesudahLabel }));
  if (changes.length === 0) {
    return {
      forModel: {
        status: 'tidak ada usulan',
        pesan: 'Semua jadwal yang diminta sudah sesuai, tidak ada yang perlu diubah.',
        sudahSesuai: summary(unchanged),
      },
    };
  }

  const proposal = {
    type: 'schedule_change',
    id: crypto.randomUUID(),
    status: 'pending',
    changes,
    unchanged: summary(unchanged),
  };
  return {
    source: proposal,
    forModel: {
      status: 'menunggu konfirmasi admin',
      pesan: 'Usulan BELUM disimpan. Tampil sebagai kartu di bawah jawaban dengan tombol "Terapkan" dan "Batalkan". Jangan bilang jadwal sudah diubah.',
      perubahan: summary(changes),
      ...(unchanged.length ? { sudahSesuaiTidakDiubah: summary(unchanged) } : {}),
    },
  };
}

const HANDLERS = {
  lihat_jadwal: lihatJadwal,
  usulkan_perubahan_jadwal: usulkanPerubahanJadwal,
};

/** Daftar shift untuk prompt dan validasi. */
async function loadShifts() {
  const shifts = await prisma.shift.findMany({
    select: { id: true, name: true, startTime: true, endTime: true },
    orderBy: { id: 'asc' },
  });
  return new Map(shifts.map((s) => [s.id, s]));
}

module.exports = {
  TOOLS,
  HANDLERS,
  loadShifts,
  loadCurrentSchedules,
  describeSlot,
  sameSlot,
  MAX_CHANGE_CELLS,
};
