const crypto = require('crypto');
const prisma = require('../utils/database');
const { splitJobdesk, jobdeskKey, joinJobdesks, coveredJobdeskKeys } = require('../utils/jobdesk');
const { ToolInputError, normalize, resolveEmployee } = require('./aiToolHelpers');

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

/** Nama jobdesk dari model dicocokkan ke daftar resmi; hasilnya nilai kitchenStation. */
function resolveJobdesk(value, positions, label) {
  if (!Array.isArray(value)) throw new ToolInputError(`${label}: jobdesk harus berupa daftar nama.`);
  const known = [...new Set(positions.flatMap((p) => p.jobdesks))];
  const names = value.map((name) => {
    const keys = coveredJobdeskKeys(name).join('+');
    const found = known.find((k) => normalize(k) === normalize(name))
      || known.find((k) => coveredJobdeskKeys(k).join('+') === keys); // "Support Cook" = "Support"
    if (!found) {
      throw new ToolInputError(`${label}: jobdesk "${name}" tidak ada. Pilihan: ${known.join(', ') || '(belum ada jobdesk, admin menambahkannya di menu Rotasi)'}.`);
    }
    return found;
  });
  return joinJobdesks(names);
}

/**
 * Jobdesk yang kosong atau dipegang lebih dari satu orang setelah usulan
 * diterapkan. Dihitung server supaya tidak bergantung pada hitungan model.
 */
async function checkJobdeskCoverage(cells, positions) {
  const dates = [...new Set(cells.map((c) => c.date))].sort();
  const users = await prisma.user.findMany({ where: { isActive: true }, select: { id: true } });
  const slots = await loadCurrentSchedules(users.map((u) => u.id), dates);
  for (const c of cells) {
    const key = `${c.employee.id}|${c.date}`;
    slots.set(key, { ...slots.get(key), ...c.target });
  }
  // Dibandingkan per jobdesk satuan: daftar posisi bisa berisi nama gabungan.
  const keysOf = (station) => splitJobdesk(joinJobdesks(station)).map(jobdeskKey);
  const touched = new Set(cells.flatMap((c) => [...keysOf(c.target.kitchenStation), ...keysOf(c.before)]));
  const relevant = positions
    .map((p) => {
      const groups = p.jobdesks.filter((j) => splitJobdesk(j).length > 1).map(keysOf);
      return {
        name: p.name,
        jobs: splitJobdesk(joinJobdesks(p.jobdesks)).map((label) => ({
          label,
          key: jobdeskKey(label),
          // Mis. Helper di "Support + Helper" dan "Runner + Helper": memang dipegang bersama.
          shared: groups.filter((g) => g.includes(jobdeskKey(label))).length > 1,
        })),
      };
    })
    .filter((p) => p.jobs.some((j) => touched.has(j.key)));

  const warnings = [];
  for (const date of dates) {
    const stations = [...slots]
      .filter(([key, slot]) => key.endsWith(`|${date}`) && !slot.isOffDay)
      .map(([, slot]) => slot.kitchenStation);
    const held = stations.flatMap(keysOf);
    const covered = new Set(stations.flatMap(coveredJobdeskKeys));
    for (const p of relevant) {
      const labels = (test) => p.jobs.filter(test).map((j) => j.label);
      const empty = labels((j) => !covered.has(j.key));
      const double = labels((j) => !j.shared && held.filter((h) => h === j.key).length > 1);
      if (empty.length) warnings.push(`${dayName(date)} ${date}, ${p.name}: belum ada yang memegang ${empty.join(', ')}.`);
      if (double.length) warnings.push(`${dayName(date)} ${date}, ${p.name}: ${double.join(', ')} dipegang lebih dari satu orang.`);
    }
  }
  return warnings;
}

const sameSlot = (current, target) => {
  if (!current) return false;
  if (target.kitchenStation !== undefined && joinJobdesks(current.kitchenStation) !== target.kitchenStation) return false;
  if (target.isOffDay) return Boolean(current.isOffDay);
  return !current.isOffDay && current.shiftId === target.shiftId;
};

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'lihat_jadwal',
      description: `Jadwal shift yang tersimpan: per tanggal dan pegawai, shift apa atau libur, dan jobdesk-nya, plus rekap berapa kali tiap pegawai memegang tiap jobdesk. Maksimal ${MAX_VIEW_DAYS} hari. Pakai sebelum mengusulkan perubahan bila perlu tahu jadwal sekarang, mis. untuk menukar jadwal dua pegawai atau membagi jobdesk.`,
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
      description: `Siapkan perubahan jadwal dan/atau jobdesk untuk dikonfirmasi admin. TIDAK menyimpan apa pun: admin menyimpannya dengan tombol "Terapkan". Satu item = satu pegawai, satu tanggal atau rentang tanggal, menjadi satu shift, libur, dan/atau jobdesk tertentu. Isi jobdesk saja bila shift-nya tidak berubah. Untuk menukar jadwal dua pegawai, kirim dua item. Maksimal ${MAX_CHANGE_CELLS} hari-pegawai sekali usul.`,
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
                jobdesk: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Nama jobdesk persis dari daftar jobdesk; boleh lebih dari satu (rangkap). Daftar kosong = hapus jobdesk. Jangan diisi bila jobdesk tidak diubah.',
                },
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
      userId: true, date: true, shiftId: true, isOffDay: true, kitchenStation: true, temporaryDepartment: true,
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
      jobdesk: r.isOffDay ? null : joinJobdesks(r.kitchenStation),
      shiftId: r.isOffDay ? null : r.shiftId,
    }));
  const jobdeskCounts = {};
  for (const r of all) {
    for (const j of splitJobdesk(r.jobdesk)) {
      jobdeskCounts[r.nama] = jobdeskCounts[r.nama] || {};
      jobdeskCounts[r.nama][j] = (jobdeskCounts[r.nama][j] || 0) + 1;
    }
  }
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
      ...(Object.keys(jobdeskCounts).length ? { rekapJobdeskPeriodeIni: jobdeskCounts } : {}),
    },
  };
}

async function usulkanPerubahanJadwal(args, { today, shiftsById, positions = [] }) {
  const items = Array.isArray(args.perubahan) ? args.perubahan : [];
  if (items.length === 0) throw new ToolInputError('perubahan wajib berisi minimal satu item.');

  const cells = [];
  for (const [i, item] of items.entries()) {
    const label = `Item ${i + 1}`;
    if (!item || typeof item !== 'object') throw new ToolInputError(`${label} tidak valid.`);
    const isOffDay = item.libur === true;
    const shiftId = item.shiftId === undefined || item.shiftId === null || item.shiftId === '' ? null : Number(item.shiftId);
    if (isOffDay && shiftId !== null) throw new ToolInputError(`${label}: pilih salah satu, shiftId atau libur.`);
    const hasJobdesk = item.jobdesk !== undefined && item.jobdesk !== null;
    if (isOffDay && hasJobdesk) throw new ToolInputError(`${label}: pegawai yang libur tidak bisa diberi jobdesk.`);
    if (!isOffDay && shiftId === null && !hasJobdesk) throw new ToolInputError(`${label}: isi shiftId, jobdesk, atau libur: true.`);
    const jobdesk = hasJobdesk ? { kitchenStation: resolveJobdesk(item.jobdesk, positions, label) } : {};
    if (shiftId !== null && !shiftsById.has(shiftId)) {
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
      cells.push({ employee, date, target: { shiftId: isOffDay ? null : shiftId, isOffDay, ...jobdesk } });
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
  // Item yang hanya mengisi jobdesk memakai shift yang sudah tersimpan. Hari
  // libur / tanpa jadwal di dalam rentang dilewati dan dilaporkan.
  const skipped = [];
  const usable = cells.filter((c) => {
    const now = current.get(`${c.employee.id}|${c.date}`);
    c.before = now && !now.isOffDay ? now.kitchenStation || null : null;
    if (c.target.isOffDay || c.target.shiftId !== null) return true;
    if (now && !now.isOffDay && now.shiftId) {
      c.target.shiftId = now.shiftId;
      return true;
    }
    skipped.push({ nama: c.employee.fullName, tanggal: c.date, alasan: describeSlot(now, shiftsById) });
    return false;
  });
  if (usable.length === 0) {
    throw new ToolInputError(`Jobdesk hanya bisa diberikan pada hari kerja yang sudah dijadwalkan. ${skipped.slice(0, 10).map((s) => `${s.nama} ${s.tanggal}: ${s.alasan}`).join('; ')}.`);
  }

  const withJobdesk = (label, station) => `${label} · ${joinJobdesks(station) || 'tanpa jobdesk'}`;
  const changes = [];
  const unchanged = [];
  for (const c of usable.sort((a, b) => a.date.localeCompare(b.date) || a.employee.fullName.localeCompare(b.employee.fullName))) {
    const now = current.get(`${c.employee.id}|${c.date}`) || null;
    const setsJobdesk = c.target.kitchenStation !== undefined;
    const row = {
      userId: c.employee.id,
      nama: c.employee.fullName,
      tanggal: c.date,
      hari: dayName(c.date),
      sebelum: now ? {
        shiftId: now.isOffDay ? null : now.shiftId,
        isOffDay: Boolean(now.isOffDay),
        ...(setsJobdesk && { kitchenStation: c.before }),
      } : null,
      sebelumLabel: setsJobdesk && now && !now.isOffDay ? withJobdesk(describeSlot(now, shiftsById), c.before) : describeSlot(now, shiftsById),
      sesudah: c.target,
      sesudahLabel: setsJobdesk ? withJobdesk(describeSlot(c.target, shiftsById), c.target.kitchenStation) : describeSlot(c.target, shiftsById),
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
        ...(skipped.length ? { dilewati: skipped } : {}),
      },
    };
  }

  const warnings = usable.some((c) => c.target.kitchenStation !== undefined)
    ? await checkJobdeskCoverage(usable, positions)
    : [];

  const proposal = {
    type: 'schedule_change',
    id: crypto.randomUUID(),
    status: 'pending',
    changes,
    unchanged: summary(unchanged),
    ...(skipped.length ? { skipped } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
  return {
    source: proposal,
    forModel: {
      status: 'menunggu konfirmasi admin',
      pesan: 'Usulan BELUM disimpan. Tampil sebagai kartu di bawah jawaban dengan tombol "Terapkan" dan "Batalkan". Jangan bilang jadwal sudah diubah.',
      perubahan: summary(changes),
      ...(unchanged.length ? { sudahSesuaiTidakDiubah: summary(unchanged) } : {}),
      ...(skipped.length ? { dilewatiKarenaTidakMasuk: skipped } : {}),
      ...(warnings.length ? { peringatanJobdesk: warnings } : {}),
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

/** Posisi aktif beserta nama jobdesk-nya, untuk prompt dan validasi. */
async function loadPositions() {
  const positions = await prisma.position.findMany({
    where: { isActive: true },
    select: { name: true, jobdesks: { select: { name: true }, orderBy: { orderIndex: 'asc' } } },
    orderBy: { name: 'asc' },
  });
  return positions
    .map((p) => ({ name: p.name, jobdesks: p.jobdesks.map((j) => j.name) }))
    .filter((p) => p.jobdesks.length > 0);
}

module.exports = {
  TOOLS,
  HANDLERS,
  loadShifts,
  loadPositions,
  loadCurrentSchedules,
  describeSlot,
  sameSlot,
  MAX_CHANGE_CELLS,
};
