/**
 * Badge sumber absensi.
 *
 * Hanya tampil untuk record yang DICATAT ADMIN. Absen mandiri tidak perlu
 * penanda apa pun — penanda ini menjawab pertanyaan "kenapa saya tidak bisa
 * absen masuk hari ini?".
 *
 * `source` adalah sumber kebenaran (lihat kolom `attendance.source`).
 * `recordedByAdmin` dipakai kalau backend sudah menghitungnya; `source`
 * langsung dipakai sebagai cadangan supaya komponen tetap benar walau
 * dipanggil dengan data mentah dari Prisma.
 */
export const isAdminRecorded = (attendance) =>
  attendance?.recordedByAdmin === true || attendance?.source === 'ADMIN';

export default function AttendanceSourceBadge({ attendance, className = '' }) {
  if (!isAdminRecorded(attendance)) return null;
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-medium bg-amber-100 text-amber-800 border border-amber-200 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-700 ${className}`}
    >
      Sudah diabsenkan oleh admin
    </span>
  );
}
