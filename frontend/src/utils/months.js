/** '2027-01' -> 'Januari 2027' */
export const formatMonth = (ym) => new Date(`${ym}-01T00:00:00Z`)
  .toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Bulan berjalan + 5 bulan ke depan ('YYYY-MM'), selalu menyertakan `selected`. */
export const monthOptions = (selected) => {
  const now = new Date();
  const upcoming = Array.from({ length: 6 }, (_, i) =>
    new Date(Date.UTC(now.getFullYear(), now.getMonth() + i, 1)).toISOString().slice(0, 7));
  return [...new Set([selected, ...upcoming])].filter(Boolean).sort();
};
