// Read-only: hitung record attendance yang kolom `date` TIDAK tersimpan sebagai
// tengah malam WITA (16:00:00 UTC hari sebelumnya). Record seperti itu menandakan
// konvensi penyimpanan lama/berbeda dan bisa membuat rekapitulasi tanggal salah.
//
// Kueri hanya SELECT — tidak menulis apa pun.
const prisma = require('../src/utils/database');

async function main() {
  const [totalRows] = await prisma.$queryRawUnsafe(
    "SELECT COUNT(*) AS n FROM `attendance`"
  );

  const byTimePart = await prisma.$queryRawUnsafe(`
    SELECT
      DATE_FORMAT(\`date\`, '%H:%i:%s') AS time_part,
      COUNT(*) AS n
    FROM \`attendance\`
    GROUP BY DATE_FORMAT(\`date\`, '%H:%i:%s')
    ORDER BY n DESC, time_part ASC
  `);

  const [witaMidnight] = await prisma.$queryRawUnsafe(
    "SELECT COUNT(*) AS n FROM `attendance` WHERE DATE_FORMAT(`date`, '%H:%i:%s') = '16:00:00'"
  );

  const [notWitaMidnight] = await prisma.$queryRawUnsafe(
    "SELECT COUNT(*) AS n FROM `attendance` WHERE DATE_FORMAT(`date`, '%H:%i:%s') <> '16:00:00'"
  );

  console.log(`Total record attendance : ${totalRows.n}`);
  console.log(`WITA midnight (benar)  : ${witaMidnight.n}`);
  console.log(`Non-WITA midnight      : ${notWitaMidnight.n}`);
  console.log('\nRincian berdasarkan bagian jam (HH:mi:ss):');
  byTimePart.forEach((r) => console.log(`  ${r.time_part}  ->  ${r.n}`));
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());