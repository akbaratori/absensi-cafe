/**
 * Nama jobdesk di kolom `kitchen_station`: beberapa jobdesk digabung "A + B".
 *
 * Daftar jobdesk posisi bisa memuat nama gabungan sekaligus satuannya, mis.
 * "Checker + Plating + Dishwasher" dan "Plating". Semua penggabungan wajib lewat
 * joinJobdesks supaya nama yang sama tidak tertulis berulang.
 */
const splitJobdesk = (station) => String(station || '').split(' + ').map((s) => s.trim()).filter(Boolean);

/** "Runner / Area" dan "Runner" adalah jobdesk yang sama: dikenali dari nama depannya. */
const jobdeskKey = (name) => String(name || '').split(' / ')[0].toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Gabungkan nama jobdesk tanpa pengulangan, urutan pertama dipertahankan. Bila
 * ada dua tulisan untuk jobdesk yang sama, yang lebih lengkap dipakai.
 *
 * @param {String|String[]} jobs
 * @returns {String|null}
 */
function joinJobdesks(jobs) {
  const byKey = new Map();
  for (const name of [].concat(jobs || []).flatMap(splitJobdesk)) {
    const key = jobdeskKey(name);
    if (!byKey.has(key) || name.length > byKey.get(key).length) byKey.set(key, name);
  }
  return [...byKey.values()].join(' + ') || null;
}

module.exports = { splitJobdesk, jobdeskKey, joinJobdesks };
