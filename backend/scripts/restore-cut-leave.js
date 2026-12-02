// Pemulihan satu-kali: kembalikan jatah libur yang TELANJUR terpotong oleh
// fillMissingClockOut versi lama (note "[Auto clock-out oleh admin" + "...potong
// jatah libur 1 hari"). Hanya menyentuh record yang dipotong lewat jalur AUTO
// clock-out admin; record yang dipotong karena benar-benar pulang lebih awal
// (clock-out nyata) TIDAK disentuh.
//
// Default: DRY RUN (hanya baca + laporan, tidak menulis).
// Terapkan  : node scripts/restore-cut-leave.js --apply
const prisma = require('../src/utils/database');
const auditService = require('../src/services/auditService');

const CUT_MARKER = /\[(?:Tidak Hadir|Setengah Hari): [^\]]*?potong jatah libur 1 hari\]/g;

// Kembalikan status clock-in dan buang bagian "potong jatah" dari catatan.
function planRestore(record) {
  const notes = record.notes || '';
  if (!notes.includes('potong jatah libur 1 hari')) return null;
  if (!notes.includes('[Auto clock-out oleh admin')) return null;
  if (!['ABSENT', 'HALF_DAY'].includes(record.status)) return null;

  const restoredStatus = record.lateMinutes > 0 ? 'LATE' : 'PRESENT';
  const cleanup = ' [Potong jatah libur dikembalikan: lupa clock-out tidak memotong jatah]';
  const cleaned = notes
    .replace(CUT_MARKER, '')
    .split(' | ')
    .map((p) => p.trim())
    .filter(Boolean)
    .join(' | ');

  return { status: restoredStatus, notes: cleaned ? `${cleaned}${cleanup}` : cleanup.slice(1) };
}

function summarize(label, rows) {
  const by = {};
  rows.forEach((r) => {
    const k = `${r.status} -> ${planRestore(r)?.status || r.status}`;
    by[k] = (by[k] || 0) + 1;
  });
  console.log(`\n${label}: ${rows.length}`);
  Object.entries(by).sort().forEach(([k, v]) => console.log(`  ${k}: ${v}`));
}

async function main() {
  const apply = process.argv.includes('--apply');

  const candidates = await prisma.attendance.findMany({
    where: { status: { in: ['ABSENT', 'HALF_DAY'] }, notes: { contains: 'potong jatah libur 1 hari' } },
    orderBy: [{ date: 'asc' }, { id: 'asc' }],
    select: { id: true, userId: true, date: true, status: true, lateMinutes: true, notes: true },
  });

  // Hanya auto clock-out admin (bukan pulang-awal sungguhan).
  const byAuto = candidates.filter((r) => (r.notes || '').includes('[Auto clock-out oleh admin'));
  const removable = byAuto.filter((r) => planRestore(r));
  const skipped = byAuto.filter((r) => !planRestore(r));

  console.log(`Total kandidat ABSENT/HALF_DAY + "potong jatah libur 1 hari": ${candidates.length}`);
  console.log(`  -> via auto clock-out admin (target): ${byAuto.length}`);
  console.log(`  -> akan dipulihkan: ${removable.length}`);
  console.log(`  -> dilewati (bukan auto/admin, atau sudah diubah manual): ${candidates.length - byAuto.length + skipped.length}`);
  summarize('Yang akan dipulihkan (detail)', removable);

  if (!apply) {
    if (removable.length > 0) {
      console.log('\nContoh record yang akan dipulihkan:');
      removable.slice(0, 20).forEach((r) => {
        const p = planRestore(r);
        console.log(`  #${r.id} user=${r.userId} date=${r.date.toISOString().slice(0, 10)} ${r.status} (late=${r.lateMinutes}) -> ${p.status}`);
      });
    }
    console.log('\nDRY RUN — tidak ada yang ditulis. Jalankan dengan --apply untuk menerapkan.');
    return;
  }

  let updated = 0;
  for (const r of removable) {
    const plan = planRestore(r);
    await prisma.attendance.update({ where: { id: r.id }, data: { status: plan.status, notes: plan.notes } });
    await auditService.logAttendanceUpdate(null, r.id, {
      before: { status: r.status, notes: r.notes },
      after: plan,
      reason: 'Pemulihan jatah libur — lupa clock-out tidak memotong jatah (Des 2026)',
    });
    updated++;
  }

  console.log(`\nSelesai: ${updated} record dipulihkan.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());