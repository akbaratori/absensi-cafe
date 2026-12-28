const prisma = require('../utils/database');

/**
 * Bagian bersama fungsi-fungsi yang dipanggil model di Tanya AI.
 */

/** Kesalahan argumen dari model: dikembalikan ke model supaya ia memperbaiki. */
class ToolInputError extends Error {}

const normalize = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Cari satu pegawai dari nama yang ditulis model. Nama yang tidak ada atau
 * cocok dengan beberapa orang dikembalikan ke model, tidak ditebak.
 */
async function resolveEmployee(name, { activeOnly = false } = {}) {
  const wanted = normalize(name);
  if (!wanted) return null;

  // Dicocokkan di JS, bukan `contains`: collation TiDB bisa case-sensitive.
  const all = await prisma.user.findMany({
    select: { id: true, fullName: true, department: true, isActive: true },
    orderBy: { fullName: 'asc' },
  });
  const users = activeOnly ? all.filter((u) => u.isActive !== false) : all;
  const exact = users.filter((u) => normalize(u.fullName) === wanted);
  const words = wanted.split(' ');
  const matches = exact.length
    ? exact
    : users.filter((u) => words.every((w) => normalize(u.fullName).includes(w)));

  if (matches.length === 1) return matches[0];
  if (matches.length === 0) {
    throw new ToolInputError(`Tidak ada pegawai${activeOnly ? ' aktif' : ''} bernama "${name}". Beri tahu admin dan minta ejaan yang benar.`);
  }
  const names = matches.slice(0, 10).map((u) => `${u.fullName} (${u.department})`).join(', ');
  throw new ToolInputError(`Nama "${name}" cocok dengan beberapa pegawai: ${names}. Tanyakan kepada admin yang mana.`);
}

module.exports = { ToolInputError, normalize, resolveEmployee };
