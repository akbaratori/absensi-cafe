import { useState, useEffect, useMemo } from "react";
import Modal from "../shared/Modal";
import Button from "../shared/Button";
import Input from "../shared/Input";
import { useAuth } from "../../contexts/AuthContext";
import { createOffDayRequest } from "../../services/offDayService";
import { getAllSchedules, getUserSchedule } from "../../services/scheduleService";
import { showSuccess, showError } from "../../hooks/useToast";
import { toWitaDateKey, witaDateKeyOffset, witaMonthRange, witaMonthRangeOf } from "../../utils/dateKey";

// Bulan ini sampai akhir bulan depan. Satu bulan saja tidak cukup: di akhir bulan
// tidak ada lagi hari libur mendatang yang bisa dipilih.
const scheduleRange = () => {
  const { start, end } = witaMonthRangeOf();
  const nextMonth = witaDateKeyOffset(1, `${end}T00:00:00+08:00`).slice(0, 7);
  return { start, end: witaMonthRange(nextMonth).end };
};

const OffDayRequestModal = ({ onClose, onSuccess }) => {
  const { user } = useAuth();
  const [loading, setLoading] = useState(false);
  // Mode pengajuan: 'PAIR' = tukar dengan rekan, 'SOLO' = pindah hari libur
  // mandiri tanpa rekan (langsung menunggu persetujuan Admin).
  const [mode, setMode] = useState("PAIR");
  const solo = mode === "SOLO";
  const [formData, setFormData] = useState({
    targetUserId: "",
    offDate: "",
    workDate: "",
    reason: "",
  });
  const [potentialTargets, setPotentialTargets] = useState([]);
  const [loadingTargets, setLoadingTargets] = useState(false);
  
  // Jadwal user bulan ini — dipakai untuk daftar hari libur pemohon
  const [myMonthSchedule, setMyMonthSchedule] = useState([]);
  const [loadingSchedule, setLoadingSchedule] = useState(true);

  // Jadwal target bulan ini — dipakai untuk daftar hari libur target (workDate)
  const [targetMonthSchedule, setTargetMonthSchedule] = useState([]);
  const [loadingTargetSchedule, setLoadingTargetSchedule] = useState(false);

  const [validation, setValidation] = useState({
    offDate: { isValid: null, message: "" },
    workDate: { isValid: null, message: "" }
  });

  const handleChange = (e) => {
    const { name, value } = e.target;
    if (name === "targetUserId") {
      setFormData(prev => ({ ...prev, targetUserId: value, workDate: "" }));
    } else {
      setFormData(prev => ({ ...prev, [name]: value }));
    }
  };

  // Pergantian mode mereset pilihan rekan & tanggal pengganti karena makna
  // workDate berbeda: PAIR = hari libur rekan; SOLO = hari kerja Anda sendiri.
  const handleModeSwitch = (nextMode) => {
    if (nextMode === mode) return;
    setMode(nextMode);
    setFormData(prev => ({ ...prev, targetUserId: "", workDate: "" }));
  };

  const getDayName = (i) => ["Minggu","Senin","Selasa","Rabu","Kamis","Jumat","Sabtu"][i];
  const getDayNameFromDate = (s) => {
    if (!s) return "";
    const [y,m,d] = s.split("-").map(Number);
    return getDayName(new Date(y, m-1, d).getDay());
  };

  // Normalisasi tanggal dari API (ISO string atau Date) ke format YYYY-MM-DD
  const toDateStr = (val) => {
    if (!val) return "";
    if (typeof val === "string") return val.slice(0, 10);
    return toWitaDateKey(val);
  };

  // Backend membalas { success:false, error:{ code, message } } — pesan penolakan
  // sebenarnya ada di error.message, bukan data.message. Fallback ke pesan
  // jaringan kalau backend tidak bisa dihubungi.
  const toErrorMessage = (err) => {
    if (!err?.response) return "Tidak dapat menghubungi server. Coba lagi.";
    const payload = err.response.data;
    return (
      payload?.error?.message ||
      payload?.message ||
      (typeof payload === "string" ? payload : "") ||
      "Gagal mengirim permintaan"
    );
  };

  // Ambil jadwal pemohon bulan ini untuk menentukan hari libur pemohon
  useEffect(() => {
    const fetchMySchedule = async () => {
      if (!user) return;
      setLoadingSchedule(true);
      try {
        const { start: startDate, end: endDate } = scheduleRange();
        const res = await getUserSchedule(user.id, startDate, endDate);
        const raw = res.data?.data || res.data || [];
        setMyMonthSchedule(Array.isArray(raw) ? raw : []);
      } catch {
        setMyMonthSchedule([]);
      } finally {
        setLoadingSchedule(false);
      }
    };
    fetchMySchedule();
  }, [user]);

  // Hari libur aktual pemohon (isOffDay: true)
  const myOffDays = myMonthSchedule
    .filter(s => s.isOffDay)
    .map(s => toDateStr(s.date))
    .filter(d => d > toWitaDateKey())
    .sort();

  // Hari kerja pemohon
  const myWorkDays = myMonthSchedule
    .filter(s => !s.isOffDay)
    .map(s => toDateStr(s.date));

  // Fetch rekan kerja yang terjadwal MASUK (bekerja) di offDate yang dipilih
  // Hanya relevan untuk mode PAIR — mode SOLO tidak memakai rekan tujuan.
  useEffect(() => {
    const fetchTargets = async () => {
      if (solo || !formData.offDate || !user) {
        setPotentialTargets([]);
        return;
      }
      setLoadingTargets(true);
      try {
        const res = await getAllSchedules({ startDate: formData.offDate, endDate: formData.offDate });
        const all = res.data?.data || res.data || [];
        setPotentialTargets(
          (Array.isArray(all) ? all : [])
            .filter(s => s.userId !== user.id && !s.isOffDay)
            .map(s => ({ userId: s.userId, fullName: s.user?.fullName || String(s.userId), shiftName: s.shift?.name || "Shift" }))
        );
        setFormData(prev => ({ ...prev, targetUserId: "", workDate: "" }));
      } catch {
        setPotentialTargets([]);
      } finally {
        setLoadingTargets(false);
      }
    };
    const t = setTimeout(fetchTargets, 300);
    return () => clearTimeout(t);
  }, [formData.offDate, user, solo]);

  // Ambil jadwal rekan kerja terpilih untuk menentukan hari libur rekan pengganti
  useEffect(() => {
    const fetchTargetSchedule = async () => {
      if (!formData.targetUserId) {
        setTargetMonthSchedule([]);
        return;
      }
      setLoadingTargetSchedule(true);
      try {
        const { start: startDate, end: endDate } = scheduleRange();
        const res = await getUserSchedule(formData.targetUserId, startDate, endDate);
        const raw = res.data?.data || res.data || [];
        setTargetMonthSchedule(Array.isArray(raw) ? raw : []);
      } catch {
        setTargetMonthSchedule([]);
      } finally {
        setLoadingTargetSchedule(false);
      }
    };
    fetchTargetSchedule();
  }, [formData.targetUserId]);

  // Hari libur rekan terpilih (hanya hari di mana rekan libur)
  const targetOffDays = targetMonthSchedule
    .filter(s => s.isOffDay)
    .map(s => toDateStr(s.date))
    .filter(d => d > toWitaDateKey())
    .sort();

  // Mode SOLO: hari kerja pemohon sendiri di masa depan yang akan dijadikan libur baru
  const soloWorkDayOptions = useMemo(() => {
    const t = new Date();
    t.setHours(0, 0, 0, 0);
    return myWorkDays
      .filter((d) => {
        const [y, m, dd] = d.split("-").map(Number);
        const chosen = new Date(y, m - 1, dd);
        return chosen > t && d !== formData.offDate;
      })
      .sort();
  }, [myWorkDays, formData.offDate]);

  const selectedTargetName = potentialTargets.find(t => String(t.userId) === String(formData.targetUserId))?.fullName || "Rekan Kerja";

  // Validasi real-time berdasarkan jadwal aktual
  useEffect(() => {
    if (loadingSchedule) return;
    const today = new Date(); today.setHours(0,0,0,0);
    const v = {
      offDate: { isValid: null, message: "" },
      workDate: { isValid: null, message: "" }
    };

    if (formData.offDate) {
      const [y,m,d] = formData.offDate.split("-").map(Number);
      const chosen = new Date(y, m-1, d);
      if (chosen <= today) {
        v.offDate = { isValid: false, message: "Tanggal harus setelah hari ini" };
      } else if (myOffDays.length > 0 && !myOffDays.includes(formData.offDate)) {
        v.offDate = { isValid: false, message: `Tanggal ${formData.offDate} bukan hari libur Anda. Pilih salah satu dari jadwal libur Anda.` };
      } else if (myOffDays.length === 0 && myMonthSchedule.length > 0) {
        v.offDate = { isValid: null, message: "Tidak ada hari libur mendatang di jadwal Anda" };
      } else {
        v.offDate = { isValid: true, message: `Valid: ${getDayNameFromDate(formData.offDate)} — hari libur Anda` };
      }
    }

    if (formData.workDate) {
      const [y,m,d] = formData.workDate.split("-").map(Number);
      const chosen = new Date(y, m-1, d);
      if (chosen <= today) {
        v.workDate = { isValid: false, message: "Tanggal harus setelah hari ini" };
      } else if (solo && myWorkDays.length > 0 && !myWorkDays.includes(formData.workDate)) {
        v.workDate = { isValid: false, message: `Tanggal ${formData.workDate} bukan hari kerja Anda. Pilih salah satu hari kerja terjadwal Anda.` };
      } else if (!solo && targetOffDays.length > 0 && !targetOffDays.includes(formData.workDate)) {
        v.workDate = { isValid: false, message: `Tanggal ${formData.workDate} bukan hari libur ${selectedTargetName}. Pilih salah satu hari libur rekan pengganti.` };
      } else if (myOffDays.includes(formData.workDate)) {
        v.workDate = { isValid: false, message: "Anda juga libur pada tanggal ini. Pilih hari di mana Anda terjadwal masuk bekerja." };
      } else if (formData.offDate && formData.workDate === formData.offDate) {
        v.workDate = { isValid: false, message: "Tanggal ganti libur tidak boleh sama dengan tanggal libur Anda" };
      } else {
        v.workDate = solo
          ? { isValid: true, message: `Valid: ${getDayNameFromDate(formData.workDate)} — Anda masuk hari ini & akan dipindah menjadi libur` }
          : { isValid: true, message: `Valid: ${getDayNameFromDate(formData.workDate)} — saat ini ${selectedTargetName} libur & Anda masuk` };
      }
    }

    setValidation(v);
  }, [formData.offDate, formData.workDate, myOffDays, myWorkDays, targetOffDays, selectedTargetName, loadingSchedule, myMonthSchedule.length, solo]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    // SOLO tidak butuh rekan tujuan — hanya offDate + workDate (milik sendiri).
    const targetMissing = !solo && !formData.targetUserId;
    if (targetMissing || !formData.offDate || !formData.workDate) {
      showError("Lengkapi semua field yang wajib diisi");
      return;
    }
    if (validation.offDate.isValid === false || validation.workDate.isValid === false) {
      showError("Perbaiki kesalahan pada form sebelum submit");
      return;
    }
    setLoading(true);
    try {
      await createOffDayRequest({
        ...(solo ? { mode: "SOLO" } : { targetUserId: Number(formData.targetUserId) }),
        offDate: formData.offDate,
        workDate: formData.workDate,
        reason: formData.reason,
      });
      showSuccess(solo ? "Permintaan pindah libur berhasil dikirim!" : "Permintaan tukar libur berhasil dikirim!");
      onSuccess?.();
      onClose();
    } catch (err) {
      showError(toErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const formatDateID = (s) => {
    if (!s) return "-";
    const [y,m,d] = s.split("-").map(Number);
    const names = ["Jan","Feb","Mar","Apr","Mei","Jun","Jul","Agu","Sep","Okt","Nov","Des"];
    return `${getDayNameFromDate(s)}, ${d} ${names[m-1]} ${y}`;
  };

  return (
    <Modal isOpen={true} onClose={onClose} title={solo ? "Ajukan Pindah Hari Libur" : "Ajukan Tukar Hari Libur"}>
      <form onSubmit={handleSubmit} className="space-y-4">

        {/* Mode toggle: PAIR vs SOLO */}
        <div className="flex rounded-lg bg-gray-100 dark:bg-gray-800 p-1">
          <button
            type="button"
            onClick={() => handleModeSwitch("PAIR")}
            className={`flex-1 rounded-md py-1.5 text-sm font-medium transition-all ${
              !solo ? "bg-white dark:bg-gray-700 text-primary-600 dark:text-primary-400 shadow-sm" : "text-gray-600 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200"
            }`}
          >
            👥 Tukar Dengan Rekan
          </button>
          <button
            type="button"
            onClick={() => handleModeSwitch("SOLO")}
            className={`flex-1 rounded-md py-1.5 text-sm font-medium transition-all ${
              solo ? "bg-white dark:bg-gray-700 text-primary-600 dark:text-primary-400 shadow-sm" : "text-gray-600 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200"
            }`}
          >
            📆 Pindah Mandiri
          </button>
        </div>

        {/* Info & Pilihan: Hari Libur Pemohon */}
        <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-xl p-4">
          <p className="text-sm font-semibold text-blue-800 dark:text-blue-200 mb-2">
            📅 1. Pilih Jadwal Libur Anda yang Ingin {solo ? "Dipindahkan" : "Ditukar"}
          </p>
          {loadingSchedule ? (
            <p className="text-xs text-blue-600 dark:text-blue-400 animate-pulse">Memuat jadwal...</p>
          ) : myOffDays.length === 0 ? (
            <p className="text-xs text-gray-500 dark:text-gray-400 italic">Tidak ada hari libur mendatang sampai akhir bulan depan.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {myOffDays.map(d => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setFormData(prev => ({ ...prev, offDate: d }))}
                  className={`inline-flex items-center px-2.5 py-1.5 rounded-lg text-xs font-medium transition-all ${
                    formData.offDate === d
                      ? "bg-blue-600 text-white shadow"
                      : "bg-blue-100 dark:bg-blue-800 text-blue-800 dark:text-blue-200 hover:bg-blue-200 dark:hover:bg-blue-700"
                  }`}
                >
                  🏖️ {formatDateID(d)}
                </button>
              ))}
            </div>
          )}
          {formData.offDate && (
            <p className={`text-xs mt-2 ${
              validation.offDate.isValid === false ? "text-red-500" :
              validation.offDate.isValid === true ? "text-green-600 dark:text-green-400 font-medium" : "text-gray-500"
            }`}>
              {validation.offDate.isValid === false ? "❌" : validation.offDate.isValid === true ? "✅" : "ℹ️"} {validation.offDate.message}
            </p>
          )}
        </div>

        {/* Pilih Rekan Kerja yang Masuk di offDate — hanya mode PAIR */}
        {!solo && formData.offDate && (
          <div>
            <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
              2. Pilih Rekan Kerja Pengganti (yang masuk di tanggal libur Anda) <span className="text-red-500">*</span>
            </label>
            {loadingTargets ? (
              <p className="text-xs text-gray-500 animate-pulse">Mencari rekan yang masuk pada tanggal tersebut...</p>
            ) : potentialTargets.length === 0 ? (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                ⚠️ Tidak ada rekan yang terjadwal masuk pada tanggal ini.
              </p>
            ) : (
              <select
                name="targetUserId"
                value={formData.targetUserId}
                onChange={handleChange}
                className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                required
              >
                <option value="">-- Pilih rekan kerja --</option>
                {potentialTargets.map(t => (
                  <option key={t.userId} value={t.userId}>
                    {t.fullName} ({t.shiftName})
                  </option>
                ))}
              </select>
            )}
          </div>
        )}

        {/* Pilihan Hari Libur Pengganti: mode PAIR → libur rekan; SOLO → hari kerja sendiri */}
        {(solo ? formData.offDate : formData.targetUserId) && (
          <div className="bg-purple-50 dark:bg-purple-900/20 border border-purple-200 dark:border-purple-700 rounded-xl p-4">
            <p className="text-sm font-semibold text-purple-800 dark:text-purple-200 mb-2">
              {solo
                ? `📆 2. Pilih Hari Kerja Anda yang Akan Dijadikan Libur`
                : `🔄 3. Pilih Jadwal Libur ${selectedTargetName} (Hari Libur Pengganti Anda)`}
            </p>
            {solo ? (
              // ── Mode SOLO: daftar hari kerja pemohon sendiri sebagai kandidat libur baru ──
              soloWorkDayOptions.length === 0 ? (
                <p className="text-xs text-amber-600 dark:text-amber-400 italic">
                  Tidak ada hari kerja mendatang yang bisa dijadikan libur.
                </p>
              ) : (
                <div className="flex flex-wrap gap-2 max-h-36 overflow-y-auto">
                  {soloWorkDayOptions.map(d => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setFormData(prev => ({ ...prev, workDate: d }))}
                      className={`inline-flex items-center px-2.5 py-1.5 rounded-lg text-xs font-medium transition-all ${
                        formData.workDate === d
                          ? "bg-purple-600 text-white shadow"
                          : "bg-purple-100 dark:bg-purple-800 text-purple-800 dark:text-purple-200 hover:bg-purple-200 dark:hover:bg-purple-700"
                      }`}
                    >
                      💼 {formatDateID(d)}
                    </button>
                  ))}
                </div>
              )
            ) : loadingTargetSchedule ? (
              <p className="text-xs text-purple-600 dark:text-purple-400 animate-pulse">Memuat jadwal libur {selectedTargetName}...</p>
            ) : targetOffDays.length === 0 ? (
              <p className="text-xs text-amber-600 dark:text-amber-400 italic">
                {selectedTargetName} tidak memiliki hari libur mendatang sampai akhir bulan depan.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2 max-h-36 overflow-y-auto">
                {targetOffDays.map(d => {
                  const isRequesterAlsoOff = myOffDays.includes(d);
                  return (
                    <button
                      key={d}
                      type="button"
                      disabled={isRequesterAlsoOff}
                      onClick={() => setFormData(prev => ({ ...prev, workDate: d }))}
                      className={`inline-flex items-center px-2.5 py-1.5 rounded-lg text-xs font-medium transition-all ${
                        formData.workDate === d
                          ? "bg-purple-600 text-white shadow"
                          : isRequesterAlsoOff
                          ? "bg-gray-200 dark:bg-gray-800 text-gray-400 cursor-not-allowed line-through"
                          : "bg-purple-100 dark:bg-purple-800 text-purple-800 dark:text-purple-200 hover:bg-purple-200 dark:hover:bg-purple-700"
                      }`}
                    >
                      🏖️ {formatDateID(d)} {isRequesterAlsoOff ? "(Anda juga libur)" : ""}
                    </button>
                  );
                })}
              </div>
            )}
            {formData.workDate && (
              <p className={`text-xs mt-2 ${
                validation.workDate.isValid === false ? "text-red-500" :
                validation.workDate.isValid === true ? "text-green-600 dark:text-green-400 font-medium" : "text-gray-500"
              }`}>
                {validation.workDate.isValid === false ? "❌" : validation.workDate.isValid === true ? "✅" : "ℹ️"} {validation.workDate.message}
              </p>
            )}
            <p className="text-xs text-purple-600 dark:text-purple-400 mt-2">
              {solo ? (
                <>Pada tanggal ini Anda <strong>masuk kerja</strong>; setelah disetujui Admin tanggal ini menjadi <strong>libur</strong>, dan hari libur lama Anda menjadi hari kerja.</>
              ) : (
                <>Pada tanggal ini, <strong>{selectedTargetName}</strong> akan masuk dan <strong>Anda</strong> libur menggantikannya.</>
              )}
            </p>
          </div>
        )}

        {/* Alasan */}
        <div>
          <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">Alasan</label>
          <textarea
            name="reason"
            value={formData.reason}
            onChange={handleChange}
            rows={3}
            placeholder="Tuliskan alasan pengajuan tukar libur..."
            className="w-full px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white text-sm focus:outline-none focus:ring-2 focus:ring-primary-500 resize-none"
          />
        </div>

        {/* Ringkasan */}
        {formData.offDate && formData.workDate && (solo || formData.targetUserId) && (
          <div className="bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-700 rounded-xl p-4 text-sm">
            <p className="font-semibold text-amber-800 dark:text-amber-200 mb-2">
              {solo ? "📋 Ringkasan Pindah Hari Libur (Tanpa Rekan)" : "📋 Ringkasan Pertukaran Libur"}
            </p>
            {solo ? (
              <ul className="space-y-1 text-amber-700 dark:text-amber-300 text-xs">
                <li>🏖️ <strong>{formatDateID(formData.offDate)}</strong>: hari libur Anda saat ini — setelah disetujui menjadi <strong>hari kerja Anda</strong>.</li>
                <li>💼 <strong>{formatDateID(formData.workDate)}</strong>: hari kerja Anda saat ini — setelah disetujui menjadi <strong>hari libur Anda</strong>.</li>
                <li>👤 Tanpa rekan — hanya perlu <strong>persetujuan Admin</strong>, tidak ada rekan yang ditunjuk.</li>
              </ul>
            ) : (
              <ul className="space-y-1 text-amber-700 dark:text-amber-300 text-xs">
                <li>🏖️ <strong>{formatDateID(formData.offDate)}</strong>: Anda <strong>masuk</strong> menggantikan <strong>{selectedTargetName}</strong>, <strong>{selectedTargetName}</strong> libur.</li>
                <li>💼 <strong>{formatDateID(formData.workDate)}</strong>: Anda <strong>libur</strong>, <strong>{selectedTargetName}</strong> masuk menggantikan Anda.</li>
                <li>👤 Berlaku setelah disetujui <strong>{selectedTargetName}</strong> dan <strong>Admin</strong>.</li>
              </ul>
            )}
          </div>
        )}

        <div className="flex gap-3 pt-2">
          <Button type="button" variant="outline" className="flex-1" onClick={onClose} disabled={loading}>
            Batal
          </Button>
          <Button
            type="submit"
            variant="primary"
            className="flex-1"
            loading={loading}
            disabled={loading || (!solo && !formData.targetUserId) || !formData.offDate || !formData.workDate || validation.offDate.isValid === false || validation.workDate.isValid === false}
          >
            Kirim Permintaan
          </Button>
        </div>
      </form>
    </Modal>
  );
};

export default OffDayRequestModal;
