import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, CalendarDays } from 'lucide-react';
import Button from '../shared/Button';
import rotationService from '../../services/rotationService';

const formatDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('id-ID', {
  day: 'numeric', month: 'short', timeZone: 'UTC',
});
const formatMonth = (month) => new Date(`${month}-01T00:00:00Z`).toLocaleDateString('id-ID', {
  month: 'long', year: 'numeric', timeZone: 'UTC',
});
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const formatWeek = (weekStart) => `${formatDay(weekStart)} – ${formatDay(addDays(weekStart, 6))}`;
const todayWita = () => new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

/**
 * Rencana jadwal bulanan dari Tanya AI. Jadwal ditulis hanya saat tombol
 * ditekan, satu request per posisi per minggu dan BERURUTAN: sebulan sekaligus
 * melewati batas 60 detik Vercel, dan tiap minggu memperbarui RotationState.
 */
const GenerateScheduleCard = ({ plan }) => {
  const [progress, setProgress] = useState(null); // { done, total } selama berjalan
  const [result, setResult] = useState(null); // { saved, failed, shortages }

  const run = async (tasks, previous = { saved: 0, shortages: [] }) => {
    const failed = [];
    const shortages = [...previous.shortages];
    let saved = previous.saved;
    for (const [i, task] of tasks.entries()) {
      setProgress({ done: i, total: tasks.length });
      try {
        const res = await rotationService.generateWeekWithCheck(task.positionId, task.weekStart, plan.month);
        saved += 1;
        shortages.push(...(res.data?.data?.understaffed || []).map((u) => ({ ...u, position: task.position })));
      } catch (err) {
        failed.push({ ...task, message: err.response?.data?.error?.message || 'Tidak bisa menghubungi server.' });
      }
    }
    setProgress(null);
    setResult({ saved, failed, shortages });
  };

  // Kartu bisa dibuka lagi lama kemudian: minggu yang sudah lewat tidak ditulis ulang.
  const pendingTasks = plan.positions.flatMap((p) => plan.weeks
    .filter((weekStart) => addDays(weekStart, 6) >= todayWita())
    .map((weekStart) => ({ positionId: p.id, position: p.name, weekStart })));

  return (
    <div className="mt-3 border border-gray-200 dark:border-gray-700 rounded-lg p-4 text-sm text-gray-700 dark:text-gray-300">
      <p className="font-medium text-gray-900 dark:text-white">
        <CalendarDays className="inline w-4 h-4 mr-2" />Rencana jadwal {formatMonth(plan.month)}
      </p>

      {plan.positions.map((p) => (
        <details key={p.id} open={plan.positions.length === 1} className="mt-3">
          <summary className="cursor-pointer font-medium">{p.name}</summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left">
              <thead className="text-gray-500 dark:text-gray-400">
                <tr>
                  <th className="py-1 pr-4 font-medium">Minggu</th>
                  <th className="py-1 pr-4 font-medium">Shift 1</th>
                  <th className="py-1 pr-4 font-medium">Shift 2</th>
                  {p.weeks.some((w) => w.shift3) && <th className="py-1 font-medium">Shift 3 (part time)</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700 align-top">
                {p.weeks.map((w) => (
                  <tr key={w.weekStart}>
                    <td className="py-2 pr-4 whitespace-nowrap">{formatWeek(w.weekStart)}</td>
                    <td className="py-2 pr-4">{w.shift1.join(', ') || '-'}</td>
                    <td className="py-2 pr-4">{w.shift2.join(', ') || '-'}</td>
                    {p.weeks.some((x) => x.shift3) && <td className="py-2">{w.shift3?.join(', ') || '-'}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      ))}

      {!result && plan.warnings.map((w) => (
        <p key={w} className="mt-3 flex items-start gap-2 text-amber-700 dark:text-amber-400">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" /> {w}
        </p>
      ))}

      {!result && pendingTasks.length === 0 && <p className="mt-3">Periode rencana ini sudah lewat.</p>}
      {!result && pendingTasks.length > 0 && (
        <Button size="sm" className="mt-3" loading={Boolean(progress)} onClick={() => run(pendingTasks)}>
          Generate jadwal
        </Button>
      )}
      {progress && (
        <p role="status" className="mt-2">
          Membuat jadwal {progress.done + 1} dari {progress.total}. Jangan tutup halaman ini.
        </p>
      )}

      {result && !progress && (
        <div className="mt-3 space-y-2">
          {result.saved > 0 && (
            <p className="text-green-700 dark:text-green-400">
              {result.failed.length ? 'Sebagian jadwal tersimpan.' : 'Jadwal sudah dibuat.'}{' '}
              Lihat di <Link to="/admin/full-schedule" className="underline">Jadwal Lengkap</Link>.
            </p>
          )}
          {result.shortages.length > 0 && (
            <details>
              <summary className="cursor-pointer text-amber-700 dark:text-amber-400">
                {result.shortages.length} shift kekurangan pegawai
              </summary>
              <ul className="mt-1 max-h-48 overflow-y-auto">
                {result.shortages.map((s) => (
                  <li key={`${s.position}-${s.date}-${s.shiftNumber}`}>
                    {formatDay(s.date)}, {s.position} Shift {s.shiftNumber}: kurang {s.missing}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {result.failed.length > 0 && (
            <div role="alert" className="text-red-600 dark:text-red-400">
              {result.failed.map((f) => (
                <p key={`${f.positionId}-${f.weekStart}`}>{f.position}, {formatWeek(f.weekStart)} gagal: {f.message}</p>
              ))}
              <Button size="sm" variant="secondary" className="mt-2" onClick={() => run(result.failed, result)}>
                Coba lagi yang gagal
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default GenerateScheduleCard;
