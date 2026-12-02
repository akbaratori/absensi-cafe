// Helper tanggal kalender WITA (UTC+8).
//
// Kenapa tidak pakai `new Date(y, m, d).toISOString().slice(0, 10)`:
// konstruktor itu memakai zona waktu browser, sedangkan toISOString memakai UTC.
// Di browser WITA (UTC+8) tengah malam lokal 1 Nov = 31 Okt 16:00Z, sehingga
// tanggal mundur sehari. Akibatnya awal bulan ikut tanggal terakhir bulan
// sebelumnya dan akhir bulan kehilangan hari terakhir (mis. 30 Nov hilang).
//
// Semua tanggal absensi disimpan backend sebagai tengah malam WITA, jadi
// frontend wajib memakai tanggal kalender WITA yang sama.

const WITA_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Tanggal kalender WITA dalam format YYYY-MM-DD.
 * Menerima Date, string ISO, atau timestamp. Tanpa argumen = hari ini WITA.
 */
export const toWitaDateKey = (value = Date.now()) => {
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (Number.isNaN(ms)) return '';
  return new Date(ms + WITA_OFFSET_MS).toISOString().slice(0, 10);
};

/** Tanggal kalender WITA untuk `offsetDays` hari dari `value` (default hari ini). */
export const witaDateKeyOffset = (offsetDays, value = Date.now()) => {
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (Number.isNaN(ms)) return '';
  return toWitaDateKey(ms + offsetDays * DAY_MS);
};

/**
 * Rentang satu bulan penuh dari kunci bulan "YYYY-MM".
 * Memakai Date.UTC agar jumlah hari tidak bergantung zona waktu browser.
 * @returns {{ start: string, end: string }}
 */
export const witaMonthRange = (monthKey) => {
  const [year, month] = String(monthKey).split('-').map(Number);
  if (!year || !month) return { start: '', end: '' };
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const prefix = `${year}-${String(month).padStart(2, '0')}`;
  return { start: `${prefix}-01`, end: `${prefix}-${String(lastDay).padStart(2, '0')}` };
};

/** Rentang bulan penuh yang memuat `value` (default hari ini WITA). */
export const witaMonthRangeOf = (value = Date.now()) =>
  witaMonthRange(toWitaDateKey(value).slice(0, 7));
