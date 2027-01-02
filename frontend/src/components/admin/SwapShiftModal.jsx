import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import rotationService from '../../services/rotationService';
import { formatMonth, monthOptions } from '../../utils/months';

const errorText = (err) => err.response?.data?.error?.message || err.response?.data?.message || err.message;
const formatDay = (iso) => new Date(`${iso}T00:00:00Z`)
  .toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });

/**
 * Tukar seluruh Shift 1 dengan Shift 2 mulai satu bulan. Yang dibalik adalah
 * shift awal di roster, jadi rolling tiap Senin tetap jalan. Belum ada yang
 * berubah sampai tombol Tukar ditekan.
 *
 * @param {(result:{scope:string, shortages:Array}) => void} onSwapped dipanggil setelah jadwal ditulis ulang
 */
export default function SwapShiftModal({ position, month, onMonthChange, onClose, onSwapped }) {
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState(null);
  const [progress, setProgress] = useState(null); // { done, total } selama menyimpan
  // Terisi setelah roster ditukar tapi ada minggu yang gagal ditulis. Mencoba lagi
  // hanya mengulang minggu itu; roster tidak boleh ditukar dua kali.
  const [pending, setPending] = useState(null); // { scope, weeks, shortages }

  useEffect(() => {
    let active = true;
    rotationService.getShiftSwapPlan(position.id, month)
      .then((res) => { if (active) { setPlan(res.data.data); setError(null); } })
      .catch((err) => { if (active) { setPlan(null); setError(errorText(err)); } });
    return () => { active = false; };
  }, [position.id, month]);

  const busy = Boolean(progress);
  const nameOf = (id) => plan?.names[id] || `#${id}`;
  const namesOf = (ids) => ids.map(nameOf).join(', ') || '-';

  const changeMonth = (next) => {
    setPlan(null);
    setError(null);
    onMonthChange(next);
  };

  const handleSwap = async () => {
    setError(null);
    setProgress({ done: 0, total: pending?.weeks.length || plan.weeks.filter((w) => w.willChange).length });
    let job = pending;
    if (!job) {
      try {
        const res = await rotationService.applyShiftSwap(position.id, month, plan.weeks[0].shift1UserIds);
        job = { ...res.data.data, shortages: [] };
      } catch (err) {
        setError(errorText(err));
        setProgress(null);
        return;
      }
    }

    // Berurutan: tiap minggu melanjutkan pembagian jobdesk minggu sebelumnya.
    const failed = [];
    const shortages = [...job.shortages];
    for (const [i, weekStart] of job.weeks.entries()) {
      setProgress({ done: i, total: job.weeks.length });
      try {
        const res = await rotationService.generateWeekWithCheck(position.id, weekStart, month);
        shortages.push(...(res.data?.data?.understaffed || []));
      } catch {
        failed.push(weekStart);
      }
    }
    await onSwapped({ scope: job.scope, shortages });
    setProgress(null);

    if (failed.length) {
      setPending({ scope: job.scope, weeks: failed, shortages });
      setError(`Roster sudah ditukar, tapi jadwal minggu ${failed.map(formatDay).join(', ')} gagal ditulis. Klik Coba lagi.`);
      return;
    }
    toast.success(`Shift ${position.name} sudah ditukar`);
    onClose();
  };

  const changing = plan?.weeks.filter((w) => w.willChange) || [];
  const skipped = plan ? plan.weeks.length - changing.length : 0;
  const hasShift3 = changing.some((w) => w.shift3UserIds.length);
  const leftovers = plan ? [
    ...plan.manualDays.map((d) => ({
      key: `m-${d.userId}-${d.date}`, date: d.date, text: `${nameOf(d.userId)} tetap Shift ${d.shiftNumber ?? '?'} (diubah manual)`,
    })),
    ...plan.backups.map((b) => ({
      key: `b-${b.absentUserId}-${b.date}`, date: b.date, text: `${nameOf(b.backupUserId)} tetap backup ${nameOf(b.absentUserId)} di Shift ${b.shiftNumber}`,
    })),
  ].sort((a, b) => a.date.localeCompare(b.date)) : [];

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div role="dialog" aria-modal="true" aria-label={`Tukar shift ${position.name}`}
        className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-6 w-full max-w-lg max-h-[85vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">Tukar Shift {position.name}</h2>
          <button onClick={onClose} disabled={busy} aria-label="Tutup" className="text-gray-400 hover:text-gray-600 text-xl disabled:opacity-50">✕</button>
        </div>
        <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">
          Pegawai Shift 1 dan Shift 2 bertukar tempat, lalu tetap rolling setiap Senin.
        </p>

        <label className="block mb-4 text-sm font-medium text-gray-600 dark:text-gray-300">
          Bulan
          <select value={month} onChange={(e) => changeMonth(e.target.value)} disabled={busy || Boolean(pending)}
            className="mt-1 block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm font-normal bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100">
            {monthOptions(month).map((m) => <option key={m} value={m}>{formatMonth(m)}</option>)}
          </select>
        </label>

        {!plan && !error && <p className="text-sm text-gray-500 py-4 text-center">Memuat jadwal...</p>}

        {plan && (
          <div className="mb-4 space-y-3 text-sm text-gray-700 dark:text-gray-200">
            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <caption className="text-left font-medium text-gray-600 dark:text-gray-300 mb-1">Jadwal setelah ditukar</caption>
                <thead className="text-gray-500 dark:text-gray-400">
                  <tr>
                    <th className="py-1 pr-3 font-medium">Mulai</th>
                    <th className="py-1 pr-3 font-medium">Shift 1</th>
                    <th className="py-1 pr-3 font-medium">Shift 2</th>
                    {hasShift3 && <th className="py-1 font-medium">Shift 3</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-100 dark:divide-gray-700 align-top">
                  {changing.map((w) => (
                    <tr key={w.weekStart}>
                      <td className="py-2 pr-3 whitespace-nowrap">{formatDay(w.weekStart)}</td>
                      <td className="py-2 pr-3">{namesOf(w.shift1UserIds)}</td>
                      <td className="py-2 pr-3">{namesOf(w.shift2UserIds)}</td>
                      {hasShift3 && <td className="py-2">{namesOf(w.shift3UserIds)}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <p className="text-gray-500 dark:text-gray-400">
              {plan.scope === 'LIVE'
                ? 'Bulan berikutnya yang tidak punya roster kustom ikut urutan baru ini saat digenerate.'
                : `Hanya roster ${formatMonth(month)} yang berubah. Bulan lain tetap.`}
            </p>

            {skipped > 0 && (
              <p className="text-amber-700 dark:text-amber-300">
                ⚠️ {skipped} minggu yang sudah berjalan tidak diubah. Setelah ini jangan klik Generate Jadwal untuk {formatMonth(month)}, karena minggu itu akan ikut tertukar.
              </p>
            )}

            {leftovers.length > 0 && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200">
                <p className="font-medium">{leftovers.length} jadwal tidak ikut ditukar. Sesuaikan sendiri setelahnya:</p>
                <ul className="mt-1 max-h-32 overflow-y-auto">
                  {leftovers.map((l) => <li key={l.key}>{formatDay(l.date)}: {l.text}</li>)}
                </ul>
              </div>
            )}
          </div>
        )}

        {error && <p role="alert" className="mb-4 p-3 rounded-lg text-sm bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300">{error}</p>}
        {busy && (
          <p role="status" className="mb-4 text-sm text-gray-500 dark:text-gray-400">
            Menulis minggu {progress.done + 1} dari {progress.total}. Jangan tutup halaman ini.
          </p>
        )}

        <div className="flex justify-end gap-2 border-t border-gray-200 dark:border-gray-700 pt-4">
          <button onClick={onClose} disabled={busy} className="px-4 py-2 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-sm disabled:opacity-50">
            {pending ? 'Tutup' : 'Batal'}
          </button>
          <button onClick={handleSwap} disabled={busy || !plan}
            className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm hover:bg-indigo-700 font-medium disabled:opacity-50">
            {busy ? 'Menyimpan...' : pending ? 'Coba lagi' : 'Tukar Shift'}
          </button>
        </div>
      </div>
    </div>
  );
}
