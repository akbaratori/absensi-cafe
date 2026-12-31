import { useEffect, useMemo, useState } from 'react';
import { ArrowLeftRight } from 'lucide-react';
import Modal from '../shared/Modal';
import Button from '../shared/Button';
import rotationService from '../../services/rotationService';
import { previewDayOffSwap, swapDayOff } from '../../services/scheduleService';
import { showSuccess, showError } from '../../hooks/useToast';
import { toWitaDateKey } from '../../utils/dateKey';

const fieldClass = 'w-full rounded-md border-gray-300 dark:border-gray-600 dark:bg-gray-700 text-sm disabled:opacity-50';
const labelClass = 'block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1';
const EMPTY = { userAId: '', dateA: '', userBId: '', dateB: '' };

const errorText = (err, fallback) =>
  err?.response?.data?.error?.message || err?.response?.data?.message || fallback;

const formatDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('id-ID', {
  weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
});

const nextMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 7);
};

/**
 * "Tukar Libur" — dua pegawai satu posisi bertukar hari libur. Shift dan
 * jobdesk yang menjadi libur otomatis pindah ke yang menggantikan.
 *
 * @param {string}   props.month     - bulan yang sedang tampil, "YYYY-MM"
 * @param {boolean}  props.hasDrafts - ada perubahan sel yang belum disimpan
 * @param {Function} props.onSaved   - dipanggil setelah berhasil agar halaman memuat ulang
 */
const DayOffSwapPanel = ({ month, hasDrafts = false, onSaved }) => {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [people, setPeople] = useState([]);
  const [offDays, setOffDays] = useState([]);
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    setLoading(true);
    Promise.all([
      rotationService.listPositions(),
      rotationService.getAllOffDaysMonth(month),
      rotationService.getAllOffDaysMonth(nextMonth(month)),
    ])
      .then(([posRes, ...offRes]) => {
        if (!active) return;
        const byId = new Map();
        (posRes.data?.data || []).forEach((p) => (p.rosters || []).forEach((r) => {
          const entry = byId.get(r.userId) || { id: r.userId, name: r.user?.fullName || `User #${r.userId}`, positions: [] };
          entry.positions.push(p.name);
          byId.set(r.userId, entry);
        }));
        setPeople([...byId.values()].sort((a, b) => a.name.localeCompare(b.name)));
        setOffDays(offRes.flatMap((res) => res.data?.data || []));
      })
      .catch(() => { if (active) showError('Gagal memuat daftar pegawai dan hari libur'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [open, month]);

  const datesOf = useMemo(() => {
    const today = toWitaDateKey();
    const map = new Map();
    offDays.forEach(({ userId, date }) => {
      if (date >= today) map.set(userId, [...(map.get(userId) || []), date]);
    });
    map.forEach((list) => list.sort());
    return (userId) => map.get(Number(userId)) || [];
  }, [offDays]);

  const personA = people.find((p) => p.id === Number(form.userAId));
  const partners = personA
    ? people.filter((p) => p.id !== personA.id && p.positions.some((name) => personA.positions.includes(name)))
    : [];

  // Pratinjau hanya berlaku untuk isian yang menghasilkannya.
  const update = (patch) => {
    setForm((f) => ({ ...f, ...patch }));
    setPreview(null);
  };

  const reset = () => {
    setOpen(false);
    setPreview(null);
    setForm(EMPTY);
  };

  const payload = () => ({
    userAId: Number(form.userAId), dateA: form.dateA, userBId: Number(form.userBId), dateB: form.dateB,
  });

  const handlePreview = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      setPreview((await previewDayOffSwap(payload())).data);
    } catch (err) {
      showError(errorText(err, 'Gagal memuat pratinjau'));
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    setBusy(true);
    try {
      const res = await swapDayOff(payload());
      showSuccess(res.message || 'Libur berhasil ditukar');
      reset();
      onSaved?.();
    } catch (err) {
      showError(errorText(err, 'Gagal menukar libur. Muat ulang halaman untuk melihat jadwal terbaru'));
    } finally {
      setBusy(false);
    }
  };

  const personField = (id, label, key, dateKey, options, extra = {}) => (
    <div>
      <label htmlFor={id} className={labelClass}>{label}</label>
      <select id={id} required value={form[key]} disabled={busy || loading || (key === 'userBId' && !form.userAId)}
        onChange={(e) => update({ [key]: e.target.value, [dateKey]: '', ...extra })} className={fieldClass}>
        <option value="">{loading ? 'Memuat pegawai...' : '-- Pilih Pegawai --'}</option>
        {options.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.positions.join(', ')})</option>)}
      </select>
    </div>
  );

  const dateField = (id, userId, key) => {
    const dates = datesOf(userId);
    return (
      <div>
        <label htmlFor={id} className={labelClass}>Hari Liburnya</label>
        <select id={id} required value={form[key]} disabled={busy || loading || !userId}
          onChange={(e) => update({ [key]: e.target.value })} className={fieldClass}>
          <option value="">{userId && !loading && !dates.length ? 'Tidak ada hari libur mendatang' : '-- Pilih Tanggal --'}</option>
          {dates.map((d) => <option key={d} value={d}>{formatDay(d)}</option>)}
        </select>
      </div>
    );
  };

  return (
    <>
      <button
        type="button"
        onClick={() => (hasDrafts
          ? showError('Simpan atau buang dulu perubahan jadwal yang masih di antrean')
          : setOpen(true))}
        className="px-3 py-2 bg-amber-600 text-white rounded-lg hover:bg-amber-700 text-sm font-medium shadow-sm transition-colors inline-flex items-center gap-1.5"
      >
        <ArrowLeftRight className="w-4 h-4" />
        Tukar Libur
      </button>

      <Modal isOpen={open} onClose={() => { if (!busy) reset(); }} title="Tukar Libur" size="lg">
        <form onSubmit={handlePreview} className="space-y-4">
          <p className="text-sm text-gray-600 dark:text-gray-400">
            Shift dan jobdesk pegawai yang menjadi libur otomatis pindah ke yang menggantikan.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {personField('swap-user-a', 'Pegawai', 'userAId', 'dateA', people, { userBId: '', dateB: '' })}
            {dateField('swap-date-a', form.userAId, 'dateA')}
            {personField('swap-user-b', 'Ditukar Dengan', 'userBId', 'dateB', partners)}
            {dateField('swap-date-b', form.userBId, 'dateB')}
          </div>

          {preview && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 border-t border-gray-200 dark:border-gray-700 pt-4 text-sm text-gray-800 dark:text-gray-100">
              {preview.days.map((d) => (
                <div key={d.date} className="rounded-lg border border-gray-200 dark:border-gray-700 p-3 space-y-1">
                  <p className="font-semibold">{formatDay(d.date)}</p>
                  <p><b>{d.offUserName}</b> libur</p>
                  <p><b>{d.workUserName}</b> masuk {d.shiftName}</p>
                  <p className="text-gray-600 dark:text-gray-400">
                    Jobdesk: {d.jobdesk || `belum ada, karena ${d.offUserName} juga belum punya jobdesk hari itu`}
                  </p>
                </div>
              ))}
            </div>
          )}

          <div className="pt-2 flex justify-end gap-2 border-t border-gray-200 dark:border-gray-700">
            <Button variant="secondary" onClick={reset} disabled={busy}>Batal</Button>
            {preview
              ? <Button key="apply" onClick={handleApply} loading={busy}>Tukar Libur</Button>
              : <Button key="preview" type="submit" loading={busy}>Lihat Pratinjau</Button>}
          </div>
        </form>
      </Modal>
    </>
  );
};

export default DayOffSwapPanel;
