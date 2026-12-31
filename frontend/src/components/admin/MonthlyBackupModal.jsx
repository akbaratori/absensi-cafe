import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import rotationService from '../../services/rotationService';

const SAVE_BATCH = 5; // per request, supaya tidak melewati batas 60 detik server
const errorText = (err) => err.response?.data?.error?.message || err.response?.data?.message || err.message;
const slotKey = (s) => `${s.absentUserId}|${s.date}`;
const formatDay = (iso) => new Date(`${iso}T00:00:00Z`)
  .toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const formatMonth = (ym) => new Date(`${ym}-01T00:00:00Z`)
  .toLocaleDateString('id-ID', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Bulan berjalan + 5 bulan ke depan ('YYYY-MM'); bulan yang sudah lewat tidak bisa diisi. */
const upcomingMonths = () => {
  const now = new Date();
  return Array.from({ length: 6 }, (_, i) =>
    new Date(Date.UTC(now.getFullYear(), now.getMonth() + i, 1)).toISOString().slice(0, 7));
};

/**
 * Backup satu bulan: admin memilih nama pegawai, sistem mengisi semua hari
 * anggota posisi libur. Belum ada yang tersimpan sampai tombol Simpan ditekan.
 *
 * @param {Array<{id:number, name:string}>} candidates pegawai di luar roster posisi ini
 * @param {(month:string) => void} onMonthChange mengganti bulan halaman, supaya Generate Jadwal ikut bulan yang sama
 */
export default function MonthlyBackupModal({ position, month, onMonthChange, candidates, onClose, onSaved }) {
  const [selected, setSelected] = useState([]);
  const [plan, setPlan] = useState(null);
  const [error, setError] = useState(null);
  const [choices, setChoices] = useState({}); // slotKey -> backupUserId ('' = dikosongkan)
  const [saving, setSaving] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    rotationService.getMonthlyBackupPlan(position.id, month, selected)
      .then((res) => {
        if (!active) return;
        const data = res.data.data;
        setPlan(data);
        setError(null);
        setChoices(Object.fromEntries(data.slots.map((s) => [slotKey(s), s.backupUserId ?? ''])));
      })
      .catch((err) => { if (active) { setPlan(null); setError(errorText(err)); } });
    return () => { active = false; };
  }, [position.id, month, selected, reload]);

  const nameOf = (id) => candidates.find((c) => c.id === id)?.name || `#${id}`;
  const toggle = (id) => setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const slots = plan?.slots || [];
  const openSlots = slots.filter((s) => !s.existing);
  const filled = openSlots.filter((s) => choices[slotKey(s)]);
  // Satu orang tidak bisa mengisi dua tempat di hari yang sama.
  const isTaken = (slot, id) => openSlots.some((s) => s !== slot && s.date === slot.date && choices[slotKey(s)] === id);

  const handleSave = async () => {
    setSaving(true);
    const rows = filled.map((s) => ({
      date: s.date, absentUserId: s.absentUserId, backupUserId: choices[slotKey(s)],
    }));
    const saved = [];
    let problem = null;
    try {
      for (let i = 0; i < rows.length; i += SAVE_BATCH) {
        const res = await rotationService.saveMonthlyBackups(position.id, month, rows.slice(i, i + SAVE_BATCH));
        saved.push(...res.data.data.saved);
        const { failed } = res.data.data;
        if (failed.length) problem = `gagal pada ${failed.map((f) => formatDay(f.date)).join(', ')}`;
      }
    } catch (err) {
      problem = errorText(err);
    }
    setSaving(false);
    onSaved(saved);
    if (problem) {
      toast.error(`${saved.length} dari ${rows.length} hari tersimpan: ${problem}`, { duration: 7000 });
      setReload((n) => n + 1);
    } else {
      toast.success(`Backup ${position.name} tersimpan untuk ${saved.length} hari`);
      onClose();
    }
  };

  const handleCancel = async (id) => {
    setSaving(true);
    try {
      await rotationService.deleteBackup(id);
      toast.success('Backup dibatalkan');
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setSaving(false);
      setReload((n) => n + 1);
    }
  };

  const months = [...new Set([month, ...upcomingMonths()])].sort();
  const changeMonth = (next) => {
    // Rencana bulan lama tidak boleh tersimpan ke bulan baru.
    setPlan(null);
    setError(null);
    onMonthChange(next);
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div role="dialog" aria-modal="true" aria-label={`Backup ${position.name}`}
        className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-6 w-full max-w-lg max-h-[85vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">Backup {position.name} — {formatMonth(month)}</h2>
          <button onClick={onClose} aria-label="Tutup" className="text-gray-400 hover:text-gray-600 text-xl">✕</button>
        </div>
        <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
          Pilih siapa yang menjadi backup. Hari libur anggota {position.name} terisi otomatis dan dibagi rata bila lebih dari satu orang.
        </p>

        <label className="block mb-4 text-sm font-medium text-gray-600 dark:text-gray-300">
          Bulan
          <select value={month} onChange={(e) => changeMonth(e.target.value)} disabled={saving}
            className="mt-1 block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm font-normal bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100">
            {months.map((m) => <option key={m} value={m}>{formatMonth(m)}</option>)}
          </select>
        </label>

        <fieldset className="mb-4">
          <legend className="text-sm font-medium text-gray-600 dark:text-gray-300 mb-2">Pegawai backup</legend>
          <div className="flex flex-wrap gap-2">
            {candidates.map((c) => {
              const on = selected.includes(c.id);
              return (
                <label key={c.id} className={`px-3 py-2 rounded-lg border text-sm cursor-pointer flex items-center gap-2 ${on
                  ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 font-medium'
                  : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200'}`}>
                  <input type="checkbox" checked={on} onChange={() => toggle(c.id)} disabled={saving} />
                  {c.name}
                </label>
              );
            })}
            {candidates.length === 0 && <p className="text-sm text-gray-500">Tidak ada pegawai di luar roster {position.name}.</p>}
          </div>
        </fieldset>

        {error && <p role="alert" className="mb-4 p-3 rounded-lg text-sm bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300">{error}</p>}
        {!plan && !error && <p className="text-sm text-gray-500 py-4 text-center">Memuat hari libur...</p>}

        {plan && (
          <div className="mb-4">
            <div className="text-sm font-medium text-gray-600 dark:text-gray-300 mb-2">
              Hari yang butuh backup ({slots.length - openSlots.length + filled.length}/{slots.length} terisi)
            </div>
            {plan.missingWeeks.length > 0 && (
              <p className="mb-2 text-xs text-amber-700 dark:text-amber-300">
                ⚠️ Jadwal minggu {plan.missingWeeks.map(formatDay).join(', ')} belum dibuat, jadi belum ikut terisi. Tutup jendela ini dan klik Generate Jadwal untuk {formatMonth(month)} dulu.
              </p>
            )}
            {slots.length === 0 ? (
              <p className="text-sm text-gray-500 dark:text-gray-400">Tidak ada anggota {position.name} yang libur di {formatMonth(month)} pada jadwal yang sudah dibuat.</p>
            ) : (
              <ul className="space-y-1.5">
                {slots.map((s) => (
                  <li key={slotKey(s)} className="flex flex-wrap items-center justify-between gap-2 bg-gray-50 dark:bg-gray-700 rounded-lg px-3 py-2 text-sm">
                    <span className="text-gray-700 dark:text-gray-200">
                      <b>{formatDay(s.date)}</b> · {s.absentName} libur (Shift {s.shiftNumber})
                    </span>
                    {s.existing ? (
                      <span className="text-green-700 dark:text-green-300">
                        ✓ {s.existing.backupName}
                        <button onClick={() => handleCancel(s.existing.id)} disabled={saving} className="ml-2 text-xs text-red-500 hover:text-red-700 disabled:opacity-50">Batalkan</button>
                      </span>
                    ) : s.available.length === 0 ? (
                      <span className="text-xs text-amber-700 dark:text-amber-300">
                        {selected.length ? 'Pegawai terpilih libur / sudah bertugas' : 'Belum ada backup'}
                      </span>
                    ) : (
                      <select
                        aria-label={`Backup ${formatDay(s.date)} untuk ${s.absentName}`}
                        value={choices[slotKey(s)] ?? ''}
                        onChange={(e) => setChoices((prev) => ({ ...prev, [slotKey(s)]: e.target.value ? Number(e.target.value) : '' }))}
                        className="px-2 py-1 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100"
                      >
                        <option value="">Kosongkan</option>
                        {s.available.map((id) => <option key={id} value={id} disabled={isTaken(s, id)}>{nameOf(id)}</option>)}
                      </select>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {filled.length > 0 && (
              <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                Di hari itu pegawai Dapur yang menjadi backup dikeluarkan dari jadwal Dapur. Generate ulang jadwal Dapur setelahnya supaya jobdesknya dibagi ulang.
              </p>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 border-t border-gray-200 dark:border-gray-700 pt-4">
          <button onClick={onClose} className="px-4 py-2 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-sm">Tutup</button>
          <button onClick={handleSave} disabled={saving || filled.length === 0}
            className="px-4 py-2 bg-green-600 text-white rounded-lg text-sm hover:bg-green-700 font-medium disabled:opacity-50">
            {saving ? 'Menyimpan...' : `Simpan ${filled.length} hari`}
          </button>
        </div>
      </div>
    </div>
  );
}
