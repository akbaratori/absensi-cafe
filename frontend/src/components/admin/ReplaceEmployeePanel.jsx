import { useEffect, useState } from 'react';
import { AlertTriangle, UserPlus } from 'lucide-react';
import Modal from '../shared/Modal';
import Button from '../shared/Button';
import { getUsers } from '../../services/adminService';
import rotationService from '../../services/rotationService';
import { previewEmployeeReplacement, replaceEmployee } from '../../services/scheduleService';
import { showSuccess, showError } from '../../hooks/useToast';

const fieldClass = 'w-full rounded-md border-gray-300 dark:border-gray-600 dark:bg-gray-700 text-sm disabled:opacity-50';
const labelClass = 'block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1';

/** Tanggal hari ini menurut WITA (UTC+8), sama dengan backend. */
const todayWita = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);

const endOfMonth = (iso) => {
  const [y, m] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};

/** Pesan dari server; errorResponse menaruhnya di `error.message`. */
const errorText = (err, fallback) =>
  err?.response?.data?.error?.message || err?.response?.data?.message || fallback;

const formatDay = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('id-ID', {
  weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC',
});

const initialForm = () => {
  const today = todayWita();
  return {
    oldUserId: '', newUserId: '', startDate: today, endDate: endOfMonth(today), permanent: true, deactivateOld: true,
  };
};

/**
 * "Ganti Pegawai" — pegawai baru mengambil alih jadwal, jobdesk, dan hari libur
 * pegawai lama mulai tanggal tertentu. Selalu lewat pratinjau sebelum disimpan.
 *
 * @param {boolean}  props.hasDrafts - ada perubahan sel yang belum disimpan
 * @param {Function} props.onSaved   - dipanggil setelah berhasil agar halaman memuat ulang
 */
const ReplaceEmployeePanel = ({ hasDrafts = false, onSaved }) => {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(initialForm);
  const [rosterUsers, setRosterUsers] = useState([]);
  const [employees, setEmployees] = useState([]);
  const [loadingLists, setLoadingLists] = useState(false);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);

  // Dimuat ulang tiap kali dibuka: akun pegawai baru sering baru saja dibuat.
  useEffect(() => {
    if (!open) return;
    setLoadingLists(true);
    Promise.all([
      rotationService.listPositions(),
      getUsers({ limit: 500, status: 'active', role: 'EMPLOYEE' }),
    ])
      .then(([posRes, userRes]) => {
        // Pegawai lama diambil dari ROSTER, jadi yang akunnya sudah
        // dinonaktifkan pun masih bisa digantikan.
        const byId = new Map();
        (posRes.data?.data || []).forEach((p) => (p.rosters || []).forEach((r) => {
          const prev = byId.get(r.userId);
          byId.set(r.userId, {
            id: r.userId,
            name: r.user?.fullName || `User #${r.userId}`,
            positions: [...(prev?.positions || []), p.name],
          });
        }));
        setRosterUsers([...byId.values()].sort((a, b) => a.name.localeCompare(b.name)));
        setEmployees(userRes?.data?.users || []);
      })
      .catch(() => showError('Gagal memuat daftar pegawai'))
      .finally(() => setLoadingLists(false));
  }, [open]);

  // Pratinjau hanya berlaku untuk isian yang menghasilkannya.
  const update = (patch) => {
    setForm((f) => {
      const next = { ...f, ...patch };
      if (!next.permanent || next.startDate > todayWita()) next.deactivateOld = false;
      return next;
    });
    setPreview(null);
  };

  const close = () => {
    if (busy) return;
    setOpen(false);
    setPreview(null);
    setForm(initialForm());
  };

  const payload = () => ({
    oldUserId: Number(form.oldUserId),
    newUserId: Number(form.newUserId),
    startDate: form.startDate,
    endDate: form.permanent ? null : form.endDate,
    permanent: form.permanent,
    deactivateOld: form.deactivateOld,
  });

  const handlePreview = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await previewEmployeeReplacement(payload());
      setPreview(res.data);
    } catch (err) {
      showError(errorText(err, 'Gagal memuat pratinjau'));
    } finally {
      setBusy(false);
    }
  };

  const handleApply = async () => {
    setBusy(true);
    try {
      const res = await replaceEmployee(payload());
      showSuccess(res.message || 'Pegawai berhasil diganti');
      setOpen(false);
      setPreview(null);
      setForm(initialForm());
      if (onSaved) onSaved();
    } catch (err) {
      showError(errorText(err, 'Gagal mengganti pegawai. Data tidak berubah, coba lagi'));
    } finally {
      setBusy(false);
    }
  };

  const rosterIds = new Set(rosterUsers.map((u) => u.id));
  const candidates = employees.filter((u) => !rosterIds.has(u.id));
  const canDeactivate = form.permanent && form.startDate <= todayWita();

  return (
    <>
      <button
        type="button"
        onClick={() => (hasDrafts
          ? showError('Simpan atau buang dulu perubahan jadwal yang masih di antrean')
          : setOpen(true))}
        className="px-3 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 text-sm font-medium shadow-sm transition-colors inline-flex items-center gap-1.5"
      >
        <UserPlus className="w-4 h-4" />
        Ganti Pegawai
      </button>

      <Modal isOpen={open} onClose={close} title="Ganti Pegawai" size="lg">
        <form onSubmit={handlePreview} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="replace-old" className={labelClass}>Pegawai Lama</label>
              <select id="replace-old" required value={form.oldUserId} disabled={busy}
                onChange={(e) => update({ oldUserId: e.target.value })} className={fieldClass}>
                <option value="">{loadingLists ? 'Memuat pegawai...' : '-- Pilih Pegawai --'}</option>
                {rosterUsers.map((u) => (
                  <option key={u.id} value={u.id}>{u.name} ({u.positions.join(', ')})</option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="replace-new" className={labelClass}>Pegawai Baru</label>
              <select id="replace-new" required value={form.newUserId} disabled={busy}
                onChange={(e) => update({ newUserId: e.target.value })} className={fieldClass}>
                <option value="">{loadingLists ? 'Memuat pegawai...' : '-- Pilih Pegawai --'}</option>
                {candidates.map((u) => <option key={u.id} value={u.id}>{u.fullName}</option>)}
              </select>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                Hanya pegawai aktif yang belum masuk roster. Buat akunnya dulu bila belum ada.
              </p>
            </div>
            <div>
              <label htmlFor="replace-start" className={labelClass}>Mulai Tanggal</label>
              <input id="replace-start" type="date" required value={form.startDate} disabled={busy}
                onChange={(e) => update({ startDate: e.target.value })} className={fieldClass} />
            </div>
            <div>
              <label htmlFor="replace-end" className={labelClass}>Sampai Tanggal</label>
              {form.permanent ? (
                <input id="replace-end" type="text" value="Seterusnya" disabled readOnly className={fieldClass} />
              ) : (
                <input id="replace-end" type="date" required value={form.endDate} min={form.startDate} disabled={busy}
                  onChange={(e) => update({ endDate: e.target.value })} className={fieldClass} />
              )}
            </div>
          </div>

          <div className="space-y-2 text-sm text-gray-700 dark:text-gray-300">
            <label className="flex items-start gap-2">
              <input type="checkbox" checked={form.permanent} disabled={busy} className="mt-1"
                onChange={(e) => update({ permanent: e.target.checked })} />
              <span>Gantikan permanen, termasuk roster bulan-bulan berikutnya</span>
            </label>
            <label className={`flex items-start gap-2 ${canDeactivate ? '' : 'opacity-50'}`}>
              <input type="checkbox" checked={form.deactivateOld} disabled={busy || !canDeactivate} className="mt-1"
                onChange={(e) => update({ deactivateOld: e.target.checked })} />
              <span>Nonaktifkan akun pegawai lama (tidak bisa login lagi, riwayat tetap tersimpan)</span>
            </label>
          </div>

          {preview && (
            <div className="space-y-3 border-t border-gray-200 dark:border-gray-700 pt-4 text-sm">
              <p className="text-gray-800 dark:text-gray-100">
                <b>{preview.newUserName}</b> menggantikan <b>{preview.oldUserName}</b> di{' '}
                {preview.positions.map((p) => p.name).join(', ')}, mulai {formatDay(preview.startDate)}
                {preview.endDate ? ` sampai ${formatDay(preview.endDate)}` : ' dan seterusnya'}:{' '}
                {preview.workDays} hari kerja, {preview.offDays} hari libur yang sudah terjadwal.
              </p>
              {preview.warnings.length > 0 && (
                <ul className="space-y-1 rounded-lg border border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-800 dark:text-amber-200">
                  {preview.warnings.map((w) => (
                    <li key={w} className="flex gap-2">
                      <AlertTriangle className="w-4 h-4 flex-shrink-0" />
                      <span>{w}</span>
                    </li>
                  ))}
                </ul>
              )}
              {preview.days.length > 0 && (
                <div className="max-h-60 overflow-auto rounded-lg border border-gray-200 dark:border-gray-700">
                  <table className="w-full text-xs text-left text-gray-700 dark:text-gray-200">
                    <thead className="sticky top-0 bg-gray-100 dark:bg-gray-700">
                      <tr>
                        <th className="px-3 py-2">Tanggal</th>
                        <th className="px-3 py-2">Shift</th>
                        <th className="px-3 py-2">Jobdesk</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.days.map((d) => (
                        <tr key={d.date} className="border-t border-gray-100 dark:border-gray-700">
                          <td className="px-3 py-1.5 whitespace-nowrap">{formatDay(d.date)}</td>
                          <td className="px-3 py-1.5">{d.isOffDay ? 'Libur' : d.shiftName || '-'}</td>
                          <td className="px-3 py-1.5">{d.jobdesk || '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          <div className="pt-2 flex justify-end gap-2 border-t border-gray-200 dark:border-gray-700">
            <Button variant="secondary" onClick={close} disabled={busy}>Batal</Button>
            {preview
              ? <Button key="apply" onClick={handleApply} loading={busy}>Ganti Pegawai</Button>
              : <Button key="preview" type="submit" loading={busy}>Lihat Pratinjau</Button>}
          </div>
        </form>
      </Modal>
    </>
  );
};

export default ReplaceEmployeePanel;
