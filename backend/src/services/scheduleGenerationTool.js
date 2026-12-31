const prisma = require('../utils/database');
const rotationService = require('./rotationService');
const { loadReplacements, ownerOnDate } = require('../utils/employeeReplacement');
const { ToolInputError, normalize } = require('./aiToolHelpers');

/**
 * Fungsi Tanya AI untuk generate jadwal bulanan.
 *
 * Hanya membaca: hasilnya rencana (source `schedule_generate`) yang tampil
 * sebagai kartu. Jadwal baru ditulis setelah admin menekan "Generate jadwal";
 * browser lalu memanggil POST /rotation/:id/generate-week-with-check per minggu,
 * sama seperti halaman Rotasi, karena sebulan sekaligus melewati batas 60 detik
 * Vercel. Model tidak menyusun jadwal; pembagian shift selalu dari generator rotasi.
 */

const MAX_MONTHS_AHEAD = 12;
const DAY_MS = 24 * 60 * 60 * 1000;
const KITCHEN_NAMES = ['kitchen', 'dapur'];

const isoOf = (d) => d.toISOString().slice(0, 10);
const addDaysISO = (iso, n) => isoOf(new Date(new Date(`${iso}T00:00:00Z`).getTime() + n * DAY_MS));
const monthIndex = (month) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'siapkan_jadwal_bulanan',
      description: 'Siapkan generate jadwal shift SATU bulan penuh dari roster rotasi, untuk semua posisi atau satu posisi. TIDAK menyimpan apa pun: admin menjalankannya dengan tombol "Generate jadwal". Mengembalikan pembagian Shift 1 dan Shift 2 per minggu serta peringatan.',
      parameters: {
        type: 'object',
        properties: {
          bulan: { type: 'string', description: 'Bulan yang dibuat jadwalnya, format YYYY-MM' },
          posisi: { type: 'string', description: 'Nama satu posisi, mis. Bar atau Kitchen. Kosongkan untuk semua posisi.' },
        },
        required: ['bulan'],
      },
    },
  },
];

function parseMonth(value, today) {
  const month = String(value || '').trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new ToolInputError('bulan harus berformat YYYY-MM.');
  const distance = monthIndex(month) - monthIndex(today);
  if (distance < 0) {
    throw new ToolInputError(`Bulan ${month} sudah lewat. Generate ulang akan mengubah riwayat, jadi tidak bisa lewat Tanya AI.`);
  }
  if (distance > MAX_MONTHS_AHEAD) throw new ToolInputError(`Maksimal ${MAX_MONTHS_AHEAD} bulan ke depan.`);
  return month;
}

async function resolvePositions(name) {
  const positions = await prisma.position.findMany({ where: { isActive: true }, orderBy: { name: 'asc' } });
  if (positions.length === 0) throw new ToolInputError('Belum ada posisi rotasi aktif. Admin perlu membuatnya di menu Rotasi.');
  const wanted = normalize(name);
  if (!wanted) return positions;

  const aliases = KITCHEN_NAMES.includes(wanted) ? KITCHEN_NAMES : [wanted];
  const exact = positions.filter((p) => aliases.includes(normalize(p.name)));
  const matches = exact.length ? exact : positions.filter((p) => normalize(p.name).includes(wanted));
  if (matches.length !== 1) {
    throw new ToolInputError(`Posisi "${name}" ${matches.length ? 'cocok dengan beberapa posisi' : 'tidak ada'}. Pilihan: ${positions.map((p) => p.name).join(', ')}. Tanyakan kepada admin.`);
  }
  return matches;
}

/** Rencana satu posisi: siapa di Shift 1/2/3 tiap minggu, dihitung oleh generator rotasi. */
async function planPosition(position, weeks) {
  const [rotationState, replacements] = await Promise.all([
    prisma.rotationState.findFirst({ where: { positionId: position.id } }),
    loadReplacements(prisma, [position.id]),
  ]);
  const withState = { ...position, rotationState };

  const rosterByMonth = new Map();
  let liveAnchor = null;
  const plan = [];
  for (const weekStart of weeks) {
    const monday = new Date(`${weekStart}T00:00:00Z`);
    const month = weekStart.slice(0, 7);
    if (!rosterByMonth.has(month)) {
      rosterByMonth.set(month, await rotationService._resolveEffectiveRoster(position.id, monday));
    }
    const { rosters, anchor } = rosterByMonth.get(month);
    if (rosters.length === 0) return { emptyRoster: true };
    if (!anchor && !liveAnchor) {
      liveAnchor = rotationService._resolveRosterAnchor(withState, rosters, monday);
    }
    const preview = rotationService.buildRotationPreview(withState, rosters, monday, anchor || liveAnchor);
    // Satu slot bisa dipegang dua orang di minggu penggantian pegawai.
    const holders = (ids) => [...new Set(ids.flatMap((id) => (
      Array.from({ length: 7 }, (_, d) => ownerOnDate(id, addDaysISO(weekStart, d), replacements))
    )))];
    plan.push({
      weekStart,
      shift1: holders(preview.shift1UserIds),
      shift2: holders(preview.shift2UserIds),
      // Part time; hanya dikirim bila ada supaya posisi lain tetap ringkas.
      ...(preview.shift3UserIds.length && { shift3: holders(preview.shift3UserIds) }),
    });
  }
  return { plan };
}

async function siapkanJadwalBulanan(args, { today }) {
  const month = parseMonth(args.bulan, today);
  const [year, mon] = month.split('-').map(Number);
  const allWeeks = rotationService._mondaysOverlappingMonth(year, mon - 1).map(isoOf);
  // Minggu yang sudah selesai tidak disentuh supaya riwayat jadwal tidak berubah.
  const weeks = allWeeks.filter((w) => addDaysISO(w, 6) >= today);
  const positions = await resolvePositions(args.posisi);

  const warnings = [];
  const planned = [];
  for (const position of positions) {
    const { plan, emptyRoster } = await planPosition(position, weeks);
    if (emptyRoster) warnings.push(`Roster ${position.name} masih kosong, jadi dilewati. Isi dulu di menu Rotasi.`);
    else planned.push({ position, plan });
  }
  if (planned.length === 0) {
    throw new ToolInputError(`${warnings.join(' ')} Belum ada jadwal yang bisa dibuat.`);
  }

  const idsOf = (plan) => [...new Set(plan.flatMap((w) => [...w.shift1, ...w.shift2, ...(w.shift3 || [])]))];
  const allIds = [...new Set(planned.flatMap((p) => idsOf(p.plan)))];
  const lastDay = isoOf(new Date(Date.UTC(year, mon, 0)));
  const monthDates = [];
  for (let d = `${month}-01`; d <= lastDay; d = addDaysISO(d, 1)) if (d >= today) monthDates.push(d);
  const inWeeks = {
    userId: { in: allIds },
    date: {
      gte: new Date(`${weeks[0]}T00:00:00Z`),
      lte: new Date(`${addDaysISO(weeks[weeks.length - 1], 6)}T00:00:00Z`),
    },
  };
  const [users, offMap, autoCount, lockedCount] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: allIds } }, select: { id: true, fullName: true, isActive: true } }),
    rotationService.getOffDayUserIds(null, monthDates.map((d) => new Date(`${d}T00:00:00Z`)), allIds),
    prisma.userSchedule.count({ where: { ...inWeeks, isManualOverride: false } }),
    prisma.userSchedule.count({ where: { ...inWeeks, isManualOverride: true } }),
  ]);
  const nameById = new Map(users.map((u) => [u.id, u.fullName]));
  const names = (ids) => ids.map((id) => nameById.get(id) || `#${id}`);

  if (weeks.length < allWeeks.length) warnings.push('Minggu yang sudah lewat tidak ikut dibuat ulang.');
  if (weeks[0] <= today) warnings.push(`Minggu berjalan (mulai ${weeks[0]}) ikut dibuat ulang.`);
  if (autoCount) warnings.push(`${autoCount} jadwal otomatis yang sudah ada di periode ini akan dibuat ulang.`);
  if (lockedCount) warnings.push(`${lockedCount} jadwal yang pernah diubah manual tetap dipertahankan.`);
  const inactive = users.filter((u) => u.isActive === false).map((u) => u.fullName);
  if (inactive.length) warnings.push(`Pegawai nonaktif masih ada di roster: ${inactive.join(', ')}.`);
  const withoutOff = allIds.filter((id) => !offMap.get(id)?.size);
  if (withoutOff.length) {
    warnings.push(`Belum punya hari libur di bulan ini, jadi akan dijadwalkan masuk setiap hari: ${names(withoutOff).join(', ')}. Atur liburnya dulu bila perlu.`);
  }

  const source = {
    type: 'schedule_generate',
    month,
    weeks,
    positions: planned.map(({ position, plan }) => ({
      id: position.id,
      name: position.name,
      weeks: plan.map((w) => ({
        weekStart: w.weekStart,
        shift1: names(w.shift1),
        shift2: names(w.shift2),
        ...(w.shift3 && { shift3: names(w.shift3) }),
      })),
    })),
    warnings,
  };
  return {
    source,
    forModel: {
      status: 'BELUM dibuat, menunggu admin menekan "Generate jadwal"',
      bulan: month,
      posisi: source.positions.map((p) => ({ nama: p.name, minggu: p.weeks })),
      peringatan: warnings,
    },
  };
}

module.exports = { TOOLS, HANDLERS: { siapkan_jadwal_bulanan: siapkanJadwalBulanan } };
