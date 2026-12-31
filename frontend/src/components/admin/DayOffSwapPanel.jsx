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
// Pegawai A mengajukan libur di dateB dan melepas liburnya di dateA. Pegawai B
// semula libur di dateB, lalu masuk menggantikan A dan mendapat libur di dateA.
const EMPTY = { userAId: '', dateB: '', userBId: '', dateA: '' };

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
 * "Tukar Libur" — admin mencatat siapa yang mengajukan libur dan siapa yang
 * menggantikan. Shift dan jobdesk yang libur otomatis pindah ke penggantinya.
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

  const requester = people.find((p) => p.id === Number(form.userAId));
  const partners = requester
    ? people.filter((p) => p.id !== requester.id && p.positions.some((name) => requester.positions.includes(name)))
    : [];
  const ownDates = datesOf(form.userAId);
  // Hanya tanggal yang ada rekan sedang libur: dialah yang bisa menggantikan.
  const wantedDates = [...new Set(partners.flatMap((p) => datesOf(p.id)))]
    .filter((d) => !ownDates.includes(d)).sort();
  const replacementsOn = (date) => partners.filter((p) => datesOf(p.id).includes(date));
  const returnDates = ownDates.filter((d) => !datesOf(form.userBId).includes(d));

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

  const field = (id, label, key, options, { disabled, empty, onPick }) => (
    <div>
      <label htmlFor={id} className={labelClass}>{label}</label>
      <select id={id} required value={form[key]} disabled={busy || loading || disabled}
        onChange={(e) => update(onPick(e.target.value))} className={fieldClass}>
        <option value="">{loading ? 'Memuat...' : (!disabled && !options.length ? empty : '-- Pilih --')}</option>
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </div>
  );
  const dayOptions = (dates) => dates.map((d) => ({ value: d, label: formatDay(d) }));
  const personOptions = (list) => list.map((p) => ({ value: p.id, label: `${p.name} (${p.positions.join(', ')})` }));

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
            Jobdesk dan shift yang mengajukan libur otomatis pindah ke yang menggantikan.
          </p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {field('swap-requester', 'Yang Mengajukan Libur', 'userAId', personOptions(people), {
              empty: 'Tidak ada pegawai',
              onPick: (userAId) => ({ ...EMPTY, userAId }),
            })}
            {field('swap-wanted', 'Ingin Libur Tanggal', 'dateB', dayOptions(wantedDates), {
              disabled: !form.userAId,
              empty: 'Tidak ada rekan yang libur, pakai Backup',
              onPick: (dateB) => {
                const options = replacementsOn(dateB);
                return { dateB, userBId: options.length === 1 ? String(options[0].id) : '', dateA: '' };
              },
            })}
            {field('swap-replacement', 'Yang Menggantikan', 'userBId', personOptions(replacementsOn(form.dateB)), {
              disabled: !form.dateB,
              empty: 'Tidak ada',
              onPick: (userBId) => ({ userBId, dateA: '' }),
            })}
            {field('swap-return', 'Pengganti Libur Tanggal', 'dateA', dayOptions(returnDates), {
              disabled: !form.userBId,
              empty: `${requester?.name || 'Pegawai'} tidak punya hari libur untuk ditukar`,
              onPick: (dateA) => ({ dateA }),
            })}
          </div>
          <p className="text-xs text-gray-500 dark:text-gray-400">
            Tanggal yang muncul adalah hari saat rekan satu posisi sedang libur. Sebagai gantinya, pengganti mendapat
            salah satu hari libur milik yang mengajukan.
          </p>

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
