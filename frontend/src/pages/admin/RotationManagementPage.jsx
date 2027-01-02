import { useState, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';
import rotationService from '../../services/rotationService';
import MonthlyBackupModal from '../../components/admin/MonthlyBackupModal';
import SwapShiftModal from '../../components/admin/SwapShiftModal';
import { getUsers } from '../../services/adminService';
import { getAllShifts, updateShift } from '../../services/shiftService';
import { formatMonth, monthOptions } from '../../utils/months';
import { LoadingSpinner } from '../../components/shared/Loading';
import ManualOffDayPanel from '../../components/admin/ManualOffDayPanel';

// ─── Helper ───────────────────────────────────────────────────────────────────
const getUserName = (u) => u?.name || u?.fullName || u?.username || `User ${u?.id || '?'}`;

/** Senin (YYYY-MM-DD) dari minggu yang memuat `d`, memakai kalender lokal. */
const mondayISO = (d) => {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  x.setDate(x.getDate() - (x.getDay() === 0 ? 6 : x.getDay() - 1));
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

/** Senin berikutnya (YYYY-MM-DD), untuk pratinjau "minggu depan". */
const nextMondayISO = () => {
  const x = new Date();
  x.setDate(x.getDate() + 7);
  return mondayISO(x);
};

/** Bulan berjalan 'YYYY-MM' — dipakai membedakan edit roster live vs bulan depan. */
const currentMonthISO = () => {
  const n = new Date();
  return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}`;
};

/**
 * Geser tanggal ISO sebanyak `n` hari.
 * Memakai UTC supaya sama dengan cara modal "Ubah Shift" menghitung hari —
 * kalau memakai waktu lokal, "1 s/d 7" bisa bergeser sehari di zona WITA.
 */
const addDaysISO = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** Jumlah hari dalam rentang ISO (termasuk kedua ujung). 0 bila rentang tidak sah. */
const countDaysISO = (startISO, endISO) => {
  if (!startISO || !endISO) return 0;
  const a = new Date(`${startISO}T00:00:00Z`).getTime();
  const b = new Date(`${endISO}T00:00:00Z`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b) || b < a) return 0;
  return Math.floor((b - a) / 86400000) + 1;
};

/** Daftar tanggal ISO dalam rentang (termasuk kedua ujung). */
const listDaysISO = (startISO, endISO) => {
  const out = [];
  const total = countDaysISO(startISO, endISO);
  for (let i = 0; i < total; i++) out.push(addDaysISO(startISO, i));
  return out;
};

/**
 * Senin (YYYY-MM-DD) dari minggu yang memuat `iso`, DIHITUNG DI UTC.
 *
 * Sengaja UTC, bukan lokal: backend menghitung minggu dengan getMonday versi
 * UTC, jadi kalau di sini memakai waktu lokal, di zona WITA (UTC+8) "Senin"
 * bisa bergeser sehari dan minggu yang digenerate jadi minggu yang salah.
 * Pola yang sama sudah dipakai modal "Ubah Shift" (addDaysISO).
 */
const mondayOfISO = (iso) => {
  const d = new Date(`${iso}T00:00:00Z`);
  const day = d.getUTCDay(); // 0=Sun, 1=Mon
  d.setUTCDate(d.getUTCDate() - (day === 0 ? 6 : day - 1));
  return d.toISOString().slice(0, 10);
};

/** Semua Senin yang minggunya beririsan dengan bulan `month` ('YYYY-MM'). */
const mondaysOverlappingMonth = (month) => {
  const [y, m] = month.split('-').map(Number);
  const firstMonday = mondayOfISO(`${month}-01`);
  const lastDayISO = `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;

  const mondays = [];
  for (let cur = firstMonday; cur <= lastDayISO; cur = addDaysISO(cur, 7)) {
    mondays.push(cur);
  }
  return mondays;
};

function getDaysInMonth(year, month) {
  const result = [];
  const days = new Date(year, month, 0).getDate();
  for (let d = 1; d <= days; d++) {
    const str = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    result.push(str);
  }
  return result;
}

// ─── Step Indicator ───────────────────────────────────────────────────────────
const STEPS = [
  { no: 1, icon: '🏗️', label: 'Buat Posisi' },
  { no: 2, icon: '👥', label: 'Atur Roster' },
  { no: 3, icon: '🏖️', label: 'Atur Libur' },
  { no: 4, icon: '📅', label: 'Generate Jadwal' },
  { no: 5, icon: '🔴', label: 'Tangani Kekurangan' },
];

function StepIndicator({ currentStep }) {
  return (
    <div className="flex items-center gap-0 mb-6 overflow-x-auto pb-1">
      {STEPS.map((s, i) => (
        <div key={s.no} className="flex items-center min-w-0">
          <div className={`flex flex-col items-center px-3 py-2 rounded-xl border-2 transition-all min-w-[80px] ${
            s.no === currentStep
              ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300'
              : s.no < currentStep
              ? 'border-green-400 bg-green-50 dark:bg-green-900/20 text-green-700 dark:text-green-400'
              : 'border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-gray-400 dark:text-gray-500'
          }`}>
            <span className="text-lg">{s.no < currentStep ? '✅' : s.icon}</span>
            <span className="text-xs font-medium text-center leading-tight mt-0.5 whitespace-nowrap">{s.label}</span>
          </div>
          {i < STEPS.length - 1 && (
            <div className={`h-0.5 w-6 flex-shrink-0 ${s.no < currentStep ? 'bg-green-400' : 'bg-gray-200 dark:bg-gray-700'}`} />
          )}
        </div>
      ))}
    </div>
  );
}

// ─── Shift part time ──────────────────────────────────────────────────────────
const PART_TIME_SHIFT = 3;
const PART_TIME_HOURS = { startTime: '17:00', endTime: '23:00' };

// ─── Monthly Calendar with understaffed highlights ────────────────────────────
function MonthCalendar({ month, understaffed, roster, users, positionId, onAssignBackup, monthSchedule, onEditDate }) {
  if (!month) return null;
  const [y, m] = month.split('-').map(Number);
  const days = getDaysInMonth(y, m);
  const firstDow = new Date(y, m - 1, 1).getDay(); // 0=Sun
  const understaffedMap = {};
  for (const u of (understaffed || [])) {
    if (!understaffedMap[u.date]) understaffedMap[u.date] = [];
    understaffedMap[u.date].push(u);
  }

  // Build per-date schedule map from the generated monthly schedule.
  // Skip off-day (libur) entries so they are not shown in the calendar.
  const scheduleMap = {};
  for (const s of (monthSchedule || [])) {
    if (s.isOffDay) continue;
    if (!scheduleMap[s.date]) scheduleMap[s.date] = [];
    scheduleMap[s.date].push(s);
  }

  // Build calendar grid (Mon-first)
  // Shift so Monday=0
  const offset = (firstDow + 6) % 7;
  const cells = Array(offset).fill(null).concat(days);
  while (cells.length % 7 !== 0) cells.push(null);
  const weeks = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));

  const today = new Date().toISOString().split('T')[0];

  const nameMap = {};
  for (const r of (roster || [])) {
    if (r.user) nameMap[r.userId] = getUserName(r.user);
  }
  for (const u of (users || [])) nameMap[u.id] = getUserName(u);
  const resolveName = (id) => nameMap[id] || `#${id}`;

  return (
    <div>
      <div className="grid grid-cols-7 mb-1">
        {['Sen','Sel','Rab','Kam','Jum','Sab','Min'].map((h) => (
          <div key={h} className="text-center text-xs font-medium text-gray-500 dark:text-gray-400 py-1">{h}</div>
        ))}
      </div>
      {/* Keterangan cara pakai: tanpa ini kalender terlihat seperti tampilan
          baca-saja, padahal setiap tanggal bisa diklik untuk mengubah shift. */}
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
        {weeks.map((week, wi) => (
          <div key={wi} className="grid grid-cols-7 border-b border-gray-100 dark:border-gray-800 last:border-0">
            {week.map((dateStr, di) => {
              if (!dateStr) return <div key={di} className="min-h-[60px] bg-gray-50 dark:bg-gray-900/20" />;
              const day = parseInt(dateStr.split('-')[2]);
              const isToday = dateStr === today;
              const issues = understaffedMap[dateStr] || [];
              const hasIssue = issues.length > 0;
              const assignments = scheduleMap[dateStr] || [];

              return (
                <div
                  key={di}
                  onClick={() => onEditDate && onEditDate(dateStr)}
                  className={`min-h-[60px] p-1.5 border-r border-gray-100 dark:border-gray-800 last:border-0 flex flex-col gap-0.5 cursor-pointer hover:bg-blue-50 dark:hover:bg-blue-900/10
                    ${isToday ? 'ring-2 ring-inset ring-blue-500' : ''}
                    ${hasIssue ? 'bg-red-50 dark:bg-red-900/20' : 'bg-white dark:bg-gray-800'}
                  `}
                >
                  <span className={`text-xs font-semibold ${
                    isToday ? 'text-blue-600 dark:text-blue-400'
                    : hasIssue ? 'text-red-600 dark:text-red-400'
                    : 'text-gray-700 dark:text-gray-300'
                  }`}>{day}</span>
                  {issues.map((issue, ii) => (
                    <div key={ii} className="text-[9px] leading-tight text-red-600 dark:text-red-400 font-medium">
                      S{issue.shiftNumber} -{issue.missing}
                    </div>
                  ))}
                  {assignments.map((a, ai) => {
                    const name = a.user ? getUserName(a.user) : resolveName(a.userId);
                    // shiftNumber bisa null bila baris override lama menunjuk
                    // shiftId yang tidak ada di tabel shifts (bug lama menulis
                    // `shiftId = shiftNumber`). Tampilkan "?" supaya jelas perlu
                    // dibetulkan, bukan mencetak "Snull".
                    const label = a.isOffDay ? 'OFF' : (a.shiftNumber ? `S${a.shiftNumber}` : '?');
                    const isManual = a.isManualOverride;
                    return (
                      <div
                        key={ai}
                        className={`text-[9px] leading-tight truncate ${
                          a.isOffDay
                            ? 'text-gray-400 dark:text-gray-500'
                            : a.shiftNumber === 1
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : a.shiftNumber === PART_TIME_SHIFT
                            ? 'text-amber-600 dark:text-amber-400'
                            : 'text-indigo-600 dark:text-indigo-400'
                        }`}
                        title={`${name} — ${label}${isManual ? ' (manual)' : ''}`}
                      >
                        {name} · {label}{isManual ? ' ✎' : ''}
                      </div>
                    );
                  })}
                  {assignments.length === 0 && !hasIssue && (
                    <div className="text-[9px] text-gray-300 dark:text-gray-600">—</div>
                  )}
                  {hasIssue && (
                    <button
                      onClick={(e) => { e.stopPropagation(); onAssignBackup(dateStr, issues); }}
                      className="mt-auto text-[9px] bg-red-100 dark:bg-red-900/40 hover:bg-red-200 dark:hover:bg-red-900/60 text-red-700 dark:text-red-300 rounded px-1 py-0.5 font-medium w-full text-center"
                    >
                      + Backup
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ))}
      </div>
      <div className="flex items-center gap-4 mt-2 text-xs text-gray-500 dark:text-gray-400 flex-wrap">
        <span className="flex items-center gap-1"><span className="w-3 h-3 bg-red-100 dark:bg-red-900/40 rounded border border-red-200 dark:border-red-800 inline-block" /> Kekurangan staff</span>
        <span className="flex items-center gap-1 text-blue-600 dark:text-blue-400">S1 = Shift 1, S2 = Shift 2, S3 = part time, angka = kurang berapa orang</span>
        <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400">✎ = diubah manual oleh admin</span>
      </div>
      {/* Petunjuk ini penting: tanpa keterangan, kalender terlihat seperti
          tampilan baca-saja padahal tiap tanggal bisa diklik untuk ganti shift. */}
      <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
        💡 <b>Klik tanggal mana pun</b> untuk memindahkan shift pegawai hari itu (S1 / S2 / S3 / OFF).
        Perubahan disimpan langsung, ditandai ✎, dan <b>tidak tertimpa</b> saat generate ulang.
      </p>
    </div>
  );
}

// ─── Backup Assign Modal ───────────────────────────────────────────────────────
// "issues" berasal dari generate: { date, shiftNumber, missing, offUsers }
// So we ask admin to pick: (1) who is absent from that shift's roster, (2) who will backup
function BackupModal({ date, issues, roster, users, positionId, monthSchedule, onClose, onSaved }) {
  // Per shift: { absentUserId, backupUserId }
  const [assignments, setAssignments] = useState({});
  const [saving, setSaving] = useState(false);

  // Build name lookup
  const nameMap = {};
  for (const r of (roster || [])) {
    if (r.user) nameMap[r.userId] = getUserName(r.user);
  }
  for (const u of (users || [])) nameMap[u.id] = getUserName(u);
  const resolveName = (id) => nameMap[id] || `#${id}`;

  // Pegawai shift itu pada tanggal ini: yang libur dulu, lalu yang terjadwal
  // masuk (bila mendadak absen). Bukan dari roster, karena shift berganti tiap minggu.
  const absentOptions = (issue) => [...new Set([
    ...(issue.offUsers || []),
    ...(monthSchedule || [])
      .filter((s) => s.date === date && !s.isOffDay && s.shiftNumber === issue.shiftNumber)
      .map((s) => s.userId),
  ])];
  const rosterIdSet = new Set((roster || []).map((r) => r.userId));

  // Candidates for backup: all non-admin users
  const allCandidates = (users || []).filter((u) => u.role !== 'ADMIN');

  const setField = (shiftNum, field, value) => {
    setAssignments((prev) => ({
      ...prev,
      [shiftNum]: { ...(prev[shiftNum] || {}), [field]: value },
    }));
  };

  const handleSave = async () => {
    const entries = Object.entries(assignments).filter(
      ([, v]) => v?.absentUserId && v?.backupUserId
    );
    if (!entries.length) {
      return toast.error('Lengkapi pilihan pegawai absen dan backup untuk minimal 1 shift');
    }
    setSaving(true);
    try {
      for (const [shiftNum, v] of entries) {
        await rotationService.createBackup({
          date,
          absentUserId: parseInt(v.absentUserId),
          backupUserId: parseInt(v.backupUserId),
          absentPositionId: positionId,
          shiftNumber: Number(shiftNum),
          notes: `Backup shift ${shiftNum}`,
        });
      }
      toast.success('Backup berhasil disimpan');
      onSaved();
      onClose();
    } catch (err) {
      toast.error('Gagal simpan backup: ' + (err.response?.data?.message || err.message));
    } finally {
      setSaving(false);
    }
  };

  const fmt = (iso) => {
    // iso might be "YYYY-MM-DD" — parse as UTC to avoid timezone shift
    const [y, mo, d] = iso.split('-').map(Number);
    return new Date(Date.UTC(y, mo - 1, d)).toLocaleDateString('id-ID', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
    });
  };

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl w-full max-w-lg max-h-[85vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200 dark:border-gray-700">
          <div>
            <h2 className="font-semibold text-gray-800 dark:text-gray-100">Tugaskan Backup</h2>
            <p className="text-xs text-gray-500 mt-0.5">{fmt(date)}</p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-xl">✕</button>
        </div>
        <div className="px-5 py-4 space-y-4">
          {issues.map((issue) => {
            const absentIds = absentOptions(issue);
            const cur = assignments[issue.shiftNumber] || {};
            // Exclude selected absent user from backup candidates
            const backupCandidates = allCandidates.filter((u) => String(u.id) !== String(cur.absentUserId));
            return (
              <div key={issue.shiftNumber} className="p-4 bg-red-50 dark:bg-red-900/20 rounded-xl border border-red-200 dark:border-red-800 space-y-3">
                <div className="text-sm font-semibold text-red-700 dark:text-red-300">
                  Shift {issue.shiftNumber} — Kekurangan {issue.missing} orang
                </div>

                {/* Siapa yang absen */}
                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
                    Siapa yang absen / libur?
                  </label>
                  {absentIds.length === 0 ? (
                    <p className="text-xs text-gray-400 italic">Belum ada pegawai di shift {issue.shiftNumber} pada tanggal ini</p>
                  ) : (
                    <select
                      value={cur.absentUserId || ''}
                      onChange={(e) => setField(issue.shiftNumber, 'absentUserId', e.target.value)}
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
                    >
                      <option value="">-- Pilih pegawai yang absen --</option>
                      {absentIds.map((id) => (
                        <option key={id} value={id}>
                          {resolveName(id)}{issue.offUsers?.includes(id) ? ' (libur)' : ''}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                {/* Siapa yang backup */}
                <div>
                  <label className="block text-xs font-medium text-gray-600 dark:text-gray-300 mb-1">
                    Siapa yang menggantikan (backup)?
                  </label>
                  <select
                    value={cur.backupUserId || ''}
                    onChange={(e) => setField(issue.shiftNumber, 'backupUserId', e.target.value)}
                    disabled={!cur.absentUserId}
                    className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100 disabled:opacity-50"
                  >
                    <option value="">-- Pilih pegawai backup --</option>
                    {backupCandidates.map((u) => (
                      <option key={u.id} value={u.id}>
                        {getUserName(u)}{rosterIdSet.has(u.id) ? ' (roster)' : ' (luar posisi)'}
                      </option>
                    ))}
                  </select>
                  {!cur.absentUserId && (
                    <p className="text-xs text-gray-400 mt-1">Pilih pegawai absen dulu</p>
                  )}
                </div>
              </div>
            );
          })}
        </div>
        <div className="flex justify-end gap-2 px-5 py-4 border-t border-gray-200 dark:border-gray-700">
          <button onClick={onClose} className="px-4 py-2 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-sm hover:bg-gray-200 dark:hover:bg-gray-600">
            Batal
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700 disabled:opacity-50 font-medium"
          >
            {saving ? 'Menyimpan...' : 'Simpan Backup'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Modal Edit Hasil Generate (per tanggal) ──────────────────────────────────
function EditScheduleModal({ date, assignments, roster, onClose, onSave, onReset }) {
  const [savingId, setSavingId] = useState(null);

  const assignmentMap = new Map((assignments || []).map((a) => [a.userId, a]));
  const rosterUsers = roster.map((r) => {
    const a = assignmentMap.get(r.userId);
    return {
      userId: r.userId,
      name: getUserName(r.user),
      shiftNumber: a ? a.shiftNumber : r.shiftNumber,
      isOffDay: a ? a.isOffDay : false,
      isManualOverride: a ? a.isManualOverride : false,
    };
  });

  const handleSet = async (userId, shiftNumber) => {
    setSavingId(userId);
    try {
      await onSave(date, userId, shiftNumber);
    } finally {
      setSavingId(null);
    }
  };

  const handleReset = async (userId) => {
    setSavingId(userId);
    try {
      await onReset(date, userId);
    } finally {
      setSavingId(null);
    }
  };

  const prettyDate = new Date(date + 'T00:00:00').toLocaleDateString('id-ID', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-6 w-full max-w-md max-h-[85vh] overflow-y-auto">
        <div className="flex items-center justify-between mb-4">
          <h3 className="font-semibold text-gray-800 dark:text-gray-100">
            Edit Jadwal — {prettyDate}
          </h3>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-xl leading-none">
            ×
          </button>
        </div>

        <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
          Klik <b>S1</b> / <b>S2</b> / <b>S3</b> (part time) untuk memindah shift pegawai pada tanggal ini, atau <b>OFF</b> untuk
          meliburkan. Perubahan disimpan langsung, ditandai ✎ (manual), dan <b>tidak tertimpa</b> saat
          generate ulang. Tekan <b>Auto</b> untuk membatalkan dan kembali ke jadwal rotasi otomatis.
        </p>

        {rosterUsers.length === 0 ? (
          <div className="text-sm text-gray-500 dark:text-gray-400 text-center py-8">
            Roster masih kosong. Isi roster posisi terlebih dahulu.
          </div>
        ) : (
          <div className="space-y-2">
            {rosterUsers.map((ru) => (
              <div
                key={ru.userId}
                className="flex items-center gap-2 p-2 rounded-lg border border-gray-200 dark:border-gray-700"
              >
                <div className="flex-1 min-w-0">
                  <div className="text-sm text-gray-800 dark:text-gray-100 truncate">
                    {ru.name}
                  </div>
                  <div className="text-[10px] text-gray-400 dark:text-gray-500">
                    {ru.isManualOverride ? 'Manual ✎' : 'Generate'}
                  </div>
                </div>

                <div className="flex items-center gap-1">
                  <button
                    onClick={() => handleSet(ru.userId, 1)}
                    disabled={savingId === ru.userId}
                    className={`px-2 py-1 text-xs rounded font-medium border ${
                      !ru.isOffDay && ru.shiftNumber === 1
                        ? 'bg-emerald-600 text-white border-emerald-600'
                        : 'text-emerald-600 border-emerald-300 hover:bg-emerald-50 dark:border-emerald-700'
                    } disabled:opacity-50`}
                  >
                    S1
                  </button>
                  <button
                    onClick={() => handleSet(ru.userId, 2)}
                    disabled={savingId === ru.userId}
                    className={`px-2 py-1 text-xs rounded font-medium border ${
                      !ru.isOffDay && ru.shiftNumber === 2
                        ? 'bg-indigo-600 text-white border-indigo-600'
                        : 'text-indigo-600 border-indigo-300 hover:bg-indigo-50 dark:border-indigo-700'
                    } disabled:opacity-50`}
                  >
                    S2
                  </button>
                  <button
                    onClick={() => handleSet(ru.userId, PART_TIME_SHIFT)}
                    disabled={savingId === ru.userId}
                    className={`px-2 py-1 text-xs rounded font-medium border ${
                      !ru.isOffDay && ru.shiftNumber === PART_TIME_SHIFT
                        ? 'bg-amber-600 text-white border-amber-600'
                        : 'text-amber-600 border-amber-300 hover:bg-amber-50 dark:border-amber-700'
                    } disabled:opacity-50`}
                  >
                    S3
                  </button>
                  <button
                    onClick={() => handleSet(ru.userId, 0)}
                    disabled={savingId === ru.userId}
                    className={`px-2 py-1 text-xs rounded font-medium border ${
                      ru.isOffDay
                        ? 'bg-gray-500 text-white border-gray-500'
                        : 'text-gray-500 border-gray-300 hover:bg-gray-50 dark:border-gray-600'
                    } disabled:opacity-50`}
                  >
                    OFF
                  </button>
                  {ru.isManualOverride && (
                    <button
                      onClick={() => handleReset(ru.userId)}
                      disabled={savingId === ru.userId}
                      className="px-2 py-1 text-xs rounded font-medium border border-amber-300 text-amber-600 hover:bg-amber-50 dark:border-amber-700 disabled:opacity-50"
                      title="Batalkan perubahan manual, kembalikan ke jadwal rotasi otomatis"
                    >
                      Auto
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="mt-4 flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-sm hover:bg-gray-300 dark:hover:bg-gray-600 font-medium"
          >
            Tutup
          </button>
        </div>
      </div>
    </div>
  );
}

// ─── Modal Ubah Shift Pegawai (rentang tanggal) ────────────────────────────────
// Jalur cepat dari panel Roster: satu pegawai, satu shift tujuan, satu rentang
// tanggal. Kenapa perlu, padahal kalender sudah bisa diklik per tanggal:
//   - memindahkan seseorang untuk sepekan berarti 6-7 klik di kalender, dan
//     mudah ada satu hari yang terlewat;
//   - panel roster hanya menampilkan siapa di S1/S2 (baca-saja), jadi admin
//     tidak punya cara "pindahkan Budi ke Shift 2 minggu depan" sekali jalan.
//
// Menulis lewat endpoint rotasi yang SAMA dengan klik tanggal di kalender
// (`PUT /rotation/:id/schedule-assignment`), sehingga:
//   - barisnya bertanda `isManualOverride` → tidak tertimpa saat generate ulang;
//   - `temporaryDepartment` tetap diisi sesuai posisi (penting untuk Dapur, lihat
//     catatan di RotationService.setScheduleAssignment) — endpoint
//     `/schedules/user-shift-range` mengosongkan kolom itu;
//   - jobdesk/stasiun yang sudah tersimpan untuk hari itu tidak dihapus.
// Satu tanggal = satu request, jadi jumlah hari ditampilkan sebelum menyimpan.
function ShiftRangeModal({ positionName, roster, defaultStart, defaultEnd, onClose, onSave }) {
  const [userId, setUserId] = useState('');
  const [mode, setMode] = useState('1'); // '1' | '2' | '3' (part time) | '0' (libur) | 'auto'
  const [startDate, setStartDate] = useState(defaultStart || '');
  const [endDate, setEndDate] = useState(defaultEnd || '');
  const [saving, setSaving] = useState(false);

  const dayCount = countDaysISO(startDate, endDate);
  const selected = roster.find((r) => String(r.userId) === String(userId));
  const targetLabel = mode === 'auto'
    ? 'kembali ke rotasi otomatis'
    : mode === '0'
    ? 'libur (OFF)'
    : `Shift ${mode}`;

  const submit = async (e) => {
    e.preventDefault();
    if (!userId) return toast.error('Pilih pegawai dulu');
    if (!dayCount) return toast.error('Rentang tanggal belum benar');
    setSaving(true);
    try {
      await onSave({ userId: Number(userId), mode, startDate, endDate });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <form
        onSubmit={submit}
        className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-6 w-full max-w-md max-h-[85vh] overflow-y-auto"
      >
        <div className="flex items-center justify-between mb-3">
          <h3 className="font-semibold text-gray-800 dark:text-gray-100">
            Ubah Shift Pegawai — {positionName}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-xl leading-none"
          >
            ×
          </button>
        </div>

        <p className="text-xs text-gray-500 dark:text-gray-400 mb-4">
          Pilih pegawai, shift tujuan, lalu rentang tanggalnya. Perubahan disimpan langsung, ditandai
          <b> manual ✎</b>, dan <b>tidak tertimpa</b> saat generate ulang. Pilih <b>Auto</b> untuk
          membatalkan dan kembali ke jadwal rotasi.
        </p>

        {roster.length === 0 ? (
          <div className="text-sm text-gray-500 dark:text-gray-400 text-center py-8">
            Roster masih kosong. Isi roster posisi terlebih dahulu.
          </div>
        ) : (
          <div className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">
                Pegawai
              </label>
              <select
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
              >
                <option value="">-- Pilih pegawai --</option>
                {roster.map((r) => (
                  <option key={r.userId} value={r.userId}>
                    {getUserName(r.user)}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">
                Shift Tujuan
              </label>
              <select
                value={mode}
                onChange={(e) => setMode(e.target.value)}
                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
              >
                <option value="1">Shift 1</option>
                <option value="2">Shift 2</option>
                <option value="3">Shift 3 (part time)</option>
                <option value="0">Libur (OFF)</option>
                <option value="auto">Auto — ikut rotasi otomatis</option>
              </select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">
                  Dari Tanggal
                </label>
                <input
                  type="date"
                  value={startDate}
                  onChange={(e) => setStartDate(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
                />
              </div>
              <div>
                <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">
                  Sampai Tanggal
                </label>
                <input
                  type="date"
                  value={endDate}
                  min={startDate}
                  onChange={(e) => setEndDate(e.target.value)}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
                />
              </div>
            </div>

            {/* Ringkasan ini penting: satu kali simpan bisa mengubah puluhan hari,
                jadi admin harus tahu berapa hari dan menjadi apa SEBELUM klik. */}
            <div className="text-xs text-gray-600 dark:text-gray-300 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-3">
              {dayCount > 0 ? (
                <>
                  <b>{dayCount} hari</b> akan diubah
                  {selected ? ` untuk ${getUserName(selected.user)}` : ''} menjadi{' '}
                  <b>{targetLabel}</b>.
                </>
              ) : (
                'Rentang tanggal belum lengkap.'
              )}
            </div>

            <p className="text-[11px] text-amber-600 dark:text-amber-400">
              Hari yang masih bertanda libur di panel “Atur Hari Libur” tetap dihitung libur saat
              pembagian jobdesk. Hapus dulu tanda liburnya bila pegawai memang masuk.
            </p>
          </div>
        )}

        <div className="mt-4 flex justify-end gap-2 border-t border-gray-200 dark:border-gray-700 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-gray-200 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-sm hover:bg-gray-300 dark:hover:bg-gray-600 font-medium"
          >
            Batal
          </button>
          <button
            type="submit"
            disabled={saving || roster.length === 0}
            className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700 font-medium disabled:opacity-50"
          >
            {saving ? 'Menyimpan...' : 'Simpan'}
          </button>
        </div>
      </form>
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────
export default function RotationManagementPage() {
  const [positions, setPositions] = useState([]);
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedPosition, setSelectedPosition] = useState(null);
  const [roster, setRoster] = useState([]);
  const [jobdesks, setJobdesks] = useState([]);        // daftar jobdesk posisi terpilih
  const [newJobdesk, setNewJobdesk] = useState('');    // input jobdesk baru
  const [month, setMonth] = useState(() => {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  });
  const [understaffed, setUnderstaffed] = useState(null); // null = belum generate, [] = sudah generate & tidak ada masalah
  const [generating, setGenerating] = useState(false);
  const [genProgress, setGenProgress] = useState(null); // { done, total } saat generate per-minggu

  // Modals
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [newPosition, setNewPosition] = useState({ name: '', shift1Capacity: 2, shift2Capacity: 3, scheduleAllWorking: false });
  const [rosterModal, setRosterModal] = useState(false);
  const [editModal, setEditModal] = useState(false);
  const [editForm, setEditForm] = useState({ name: '', shift1Capacity: 2, shift2Capacity: 3, scheduleAllWorking: false });
  const [backupModal, setBackupModal] = useState(null); // { date, issues }
  const [monthSchedule, setMonthSchedule] = useState([]); // hasil generate bulanan (per tanggal per user)
  const [editDate, setEditDate] = useState(null); // tanggal yang sedang diedit (string YYYY-MM-DD)
  const [previewWeek, setPreviewWeek] = useState(() => mondayISO(new Date())); // Senin minggu pratinjau
  const [rosterDraft, setRosterDraft] = useState([]); // urutan rotasi di modal (belum disimpan)
  const [monthlyBackupModal, setMonthlyBackupModal] = useState(false);
  const [swapShiftModal, setSwapShiftModal] = useState(false); // modal "Tukar Shift" (rolling tetap)
  const [shift3, setShift3] = useState(null); // baris "Shift 3" di menu Shift; null = belum ada
  const [shiftRangeModal, setShiftRangeModal] = useState(false); // modal "Ubah Shift" (rentang tanggal)

  // State editor roster BULANAN: draft yang diedit di modal "Atur Roster".
  // editRosterMonth === null -> edit roster live bulan berjalan;
  // selain itu -> edit/simpan snapshot roster untuk bulan tersebut.
  const [editRoster, setEditRoster] = useState([]);
  const [editRosterMonth, setEditRosterMonth] = useState(null);
  const [editRosterIsSnapshot, setEditRosterIsSnapshot] = useState(false);
  // Snapshot roster untuk bulan yang sedang DIBUKA (di panel), dipakai indikator.
  const [monthRosterSnapshot, setMonthRosterSnapshot] = useState(null);

  // Current step detection
  const currentStep = !positions.length ? 1
    : !selectedPosition ? 1
    : !roster.length ? 2
    : selectedPosition && roster.length ? ((understaffed && understaffed.length) ? 5 : 4)
    : 3;

  const fetchPositions = useCallback(async () => {
    try {
      // rotationService.listPositions() mengembalikan axios response (response, bukan response.data)
      // Struktur: response.data = { success, data: [...], message }
      const res = await rotationService.listPositions();
      setPositions(res.data?.data || res.data || []);
    } catch (err) {
      // Jangan tampilkan toast error saat halaman pertama load jika hanya masalah sementara
      console.error('Gagal memuat posisi:', err);
      setPositions([]);
    }
  }, []);

  const fetchUsers = useCallback(async () => {
    try {
      // getUsers di adminService mengembalikan response.data langsung (bukan axios response)
      // Struktur: { success, data: { users: [...], pagination: {...} } }
      const data = await getUsers({ limit: 200 });
      setUsers(data?.data?.users || data?.users || []);
    } catch (err) {
      // Jangan tampilkan toast error saat halaman pertama load jika hanya masalah sementara
      console.error('Gagal memuat user:', err);
      setUsers([]);
    }
  }, []);

  const fetchShift3 = useCallback(async () => {
    try {
      const { data } = await getAllShifts();
      setShift3((data || []).find((s) => /^shift\s*3\b/i.test(s.name.trim())) || null);
    } catch (err) {
      console.error('Gagal memuat shift:', err);
    }
  }, []);

  useEffect(() => {
    (async () => {
      setLoading(true);
      await Promise.all([fetchPositions(), fetchUsers(), fetchShift3()]);
      setLoading(false);
    })();
  }, [fetchPositions, fetchUsers, fetchShift3]);

  const openPosition = useCallback(async (pos) => {
    setSelectedPosition(pos);
    setUnderstaffed(null);
    setMonthSchedule([]);
    setEditDate(null);
    setRoster(
      (pos.rosters || []).map((r) => ({ ...r }))
    );
    setJobdesks((pos.jobdesks || []).map((j) => ({ name: j.name, isHeavy: !!j.isHeavy })));
    try {
      const res = await rotationService.getPosition(pos.id, previewWeek);
      setSelectedPosition(res.data.data);
      setRoster(
        (res.data.data.rosters || []).map((r) => ({ ...r }))
      );
      setJobdesks((res.data.data.jobdesks || []).map((j) => ({ name: j.name, isHeavy: !!j.isHeavy })));
    } catch {
      toast.error('Gagal memuat detail posisi');
    }
  }, [previewWeek]);

  // Muat jadwal bulanan yang SUDAH ADA begitu posisi/bulan berubah.
  //
  // KENAPA ini penting: sebelumnya `monthSchedule` hanya diisi setelah admin
  // menekan "Generate Jadwal" (atau setelah menekan S1/S2 di modal). Akibatnya
  // membuka halaman lalu klik tanggal -> kalender kosong, dan modal edit cuma
  // menampilkan shift roster bawaan. Admin menyimpulkan "tidak bisa ganti shift",
  // padahal penyebabnya data bulan itu belum pernah dimuat ke state.
  //
  // Sekarang override manual yang tersimpan langsung terlihat tanpa perlu
  // generate ulang — dan mengklik tanggal selalu bisa dipakai untuk mengubah
  // shift pegawai mana pun di posisi ini.
  useEffect(() => {
    if (!selectedPosition?.id || !month) {
      setMonthSchedule([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await rotationService.getMonthSchedule(selectedPosition.id, month);
        if (!cancelled) setMonthSchedule(res.data?.data || []);
      } catch {
        if (!cancelled) setMonthSchedule([]);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedPosition?.id, month]);

  // Muat snapshot roster bulan yang sedang dibuka (untuk indikator "roster
  // kustom"). Bulan berjalan tidak punya snapshot -> null. Bulan lain yang
  // belum disimpan snapshot -> array kosong [].
  useEffect(() => {
    if (!selectedPosition?.id || !month || month === currentMonthISO()) {
      setMonthRosterSnapshot(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await rotationService.getRosterMonth(selectedPosition.id, month);
        if (!cancelled) setMonthRosterSnapshot(res.data?.data?.roster || []);
      } catch {
        if (!cancelled) setMonthRosterSnapshot([]);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedPosition?.id, month]);

  // Simpan daftar jobdesk posisi terpilih ke server (array {name, isHeavy}).
  const saveJobdesks = async (list) => {
    if (!selectedPosition) return;
    try {
      const res = await rotationService.setJobdesks(selectedPosition.id, list);
      setJobdesks((res.data.data || []).map((j) => ({ name: j.name, isHeavy: !!j.isHeavy })));
      toast.success('Daftar jobdesk disimpan. Generate ulang jadwal untuk menerapkan rotasi jobdesk.');
    } catch (err) {
      toast.error('Gagal menyimpan jobdesk: ' + (err.response?.data?.message || err.message));
    }
  };

  const addJobdesk = () => {
    const v = newJobdesk.trim();
    if (!v) return;
    if (jobdesks.some((j) => j.name === v)) { toast.error('Jobdesk sudah ada'); return; }
    const next = [...jobdesks, { name: v, isHeavy: false }];
    setJobdesks(next);
    setNewJobdesk('');
    saveJobdesks(next);
  };

  const removeJobdesk = (name) => {
    const next = jobdesks.filter((j) => j.name !== name);
    setJobdesks(next);
    saveJobdesks(next);
  };

  const toggleHeavy = (name) => {
    const next = jobdesks.map((j) => (j.name === name ? { ...j, isHeavy: !j.isHeavy } : j));
    setJobdesks(next);
    saveJobdesks(next);
  };

  const handleCreatePosition = async (e) => {
    e.preventDefault();
    try {
      const res = await rotationService.createPosition({
        name: newPosition.name,
        shift1Capacity: Number(newPosition.shift1Capacity),
        shift2Capacity: Number(newPosition.shift2Capacity),
        scheduleAllWorking: !!newPosition.scheduleAllWorking,
      });
      toast.success('Posisi berhasil dibuat');
      setShowCreateModal(false);
      setNewPosition({ name: '', shift1Capacity: 2, shift2Capacity: 3, scheduleAllWorking: false });
      await fetchPositions();
      // Auto-select new position
      if (res.data?.data) openPosition(res.data.data);
    } catch (err) {
      toast.error('Gagal membuat posisi: ' + (err.response?.data?.message || err.message));
    }
  };

  const handleEditPosition = async (e) => {
    e.preventDefault();
    try {
      await rotationService.updatePosition(editModal.id, {
        name: editForm.name,
        shift1Capacity: Number(editForm.shift1Capacity),
        shift2Capacity: Number(editForm.shift2Capacity),
        scheduleAllWorking: !!editForm.scheduleAllWorking,
      });
      toast.success('Posisi berhasil diperbarui');
      setEditModal(false);
      fetchPositions();
      if (selectedPosition?.id === editModal.id) {
        openPosition({ ...editModal, ...editForm, shift1Capacity: Number(editForm.shift1Capacity), shift2Capacity: Number(editForm.shift2Capacity) });
      }
    } catch (err) {
      toast.error('Gagal memperbarui: ' + (err.response?.data?.message || err.message));
    }
  };

  const handleDeletePosition = async (pos) => {
    if (!window.confirm(`Hapus posisi "${pos.name}"?`)) return;
    try {
      await rotationService.deletePosition(pos.id);
      toast.success('Posisi dihapus');
      if (selectedPosition?.id === pos.id) { setSelectedPosition(null); setRoster([]); setUnderstaffed(null); }
      fetchPositions();
    } catch (err) {
      toast.error('Gagal hapus: ' + (err.response?.data?.message || err.message));
    }
  };

  /**
   * Buka "Atur Roster" untuk satu bulan:
   * - bulan berjalan tanpa roster kustom -> edit roster berjalan;
   * - selain itu -> edit roster kustom bulan itu (awalnya salinan roster berjalan).
   *
   * Anggota yang belum punya pilihan diisi dari pembagian Senin pertama bulan
   * itu, supaya menyimpan tanpa mengubah apa pun tidak mengacak shift.
   */
  const openRosterEditor = async (targetMonth = month) => {
    if (!selectedPosition || !targetMonth) return;
    try {
      const res = await rotationService.getPosition(selectedPosition.id, undefined, targetMonth);
      const { rosters, rosterIsSnapshot, rotationPreview } = res.data.data;
      setEditRoster(rosters.map((r) => ({
        userId: r.userId,
        user: r.user,
        shiftNumber: r.shiftNumber,
        rosterShift: r.rosterShift
          || (isPartTimeUser(r.userId) ? PART_TIME_SHIFT : rotationPreview.shift1UserIds.includes(r.userId) ? 1 : 2),
      })));
      setEditRosterIsSnapshot(rosterIsSnapshot);
      setEditRosterMonth(targetMonth === currentMonthISO() && !rosterIsSnapshot ? null : targetMonth);
      setMonth(targetMonth);
      setRosterModal(true);
    } catch (err) {
      toast.error('Gagal memuat roster: ' + (err.response?.data?.error?.message || err.message));
    }
  };

  const handleSaveRoster = async () => {
    try {
      // Urutan di modal dipakai untuk antrian jobdesk, jadi jangan diurutkan ulang.
      const entries = editRoster.map((r) => ({
        userId: r.userId,
        shiftNumber: r.rosterShift,
        rosterShift: r.rosterShift,
      }));

      if (editRosterMonth) {
        // Simpan snapshot roster untuk BULAN yang dibuka — hanya menyentuh
        // tabel bulanan, tidak mengubah roster bulan berjalan.
        await rotationService.saveRosterMonth(selectedPosition.id, editRosterMonth, entries);
        toast.success(`Roster bulan ${editRosterMonth} disimpan. Generate Jadwal untuk menerapkannya.`);
      } else {
        await rotationService.setRoster(selectedPosition.id, entries);
        toast.success('Roster disimpan. Generate Jadwal untuk menerapkannya.');
      }
      setRosterModal(false);
      openPosition(selectedPosition);
      if (editRosterMonth) setMonthRosterSnapshot(editRoster);
    } catch (err) {
      toast.error('Gagal simpan roster: ' + (err.response?.data?.message || err.message));
    }
  };

  /**
   * Hapus snapshot roster untuk bulan yang sedang diedit. Setelah dihapus,
   * generate bulan itu kembali memakai roster bulan berjalan (perilaku lama).
   */
  const handleDeleteRosterMonth = async () => {
    if (!editRosterMonth) return;
    if (!window.confirm(`Hapus roster kustom untuk bulan ${editRosterMonth}? Generate bulan itu akan kembali memakai roster bulan berjalan.`)) return;
    try {
      await rotationService.deleteRosterMonth(selectedPosition.id, editRosterMonth);
      toast.success(`Roster kustom ${editRosterMonth} dihapus`);
      setRosterModal(false);
      setMonthRosterSnapshot([]);
      openPosition(selectedPosition);
    } catch (err) {
      toast.error('Gagal hapus roster bulan: ' + (err.response?.data?.message || err.message));
    }
  };

  /**
   * Generate jadwal bulanan — TAPI per minggu, satu request tiap minggu.
   *
   * KENAPA BUKAN SATU REQUEST `generate-month`:
   * generate-month mengerjakan semua minggu dalam bulan secara berurutan di
   * satu request: ± 135 query ke database remote (Aiven). Di Vercel satu
   * function di-kill pada 60 s, jadi request itu berakhir 504 dan admin tidak
   * pernah menerima hasilnya. Satu minggu (± 27 query) selesai sekitar 2–7 s,
   * aman. Jadi loop-nya dipindah ke sini dan admin melihat progres per minggu.
   *
   * Yang perlu dijaga: request berurutan (bukan paralel). Tiap minggu mengubah
   * `RotationState`, dan minggu berikutnya melanjutkan rotasi dari state itu —
   * kalau dikirim bersamaan, hasilnya bisa tidak sesuai urutan.
   */
  const handleGenerateMonth = async () => {
    if (!month) return toast.error('Pilih bulan');
    if (!selectedPosition) return toast.error('Pilih posisi');

    const mondays = mondaysOverlappingMonth(month);
    setGenerating(true);
    setGenProgress({ done: 0, total: mondays.length });

    const understaffedAll = [];
    const failedWeeks = [];

    try {
      for (let i = 0; i < mondays.length; i++) {
        // Mutasi state SEBELUM await supaya label progres menunjuk minggu
        // yang sedang dikerjakan, bukan yang barusan selesai.
        setGenProgress({ done: i, total: mondays.length });
        try {
          const res = await rotationService.generateWeekWithCheck(
            selectedPosition.id,
            mondays[i],
            month,
          );
          understaffedAll.push(...(res.data?.data?.understaffed || []));
        } catch (err) {
          failedWeeks.push(mondays[i]);
          console.error('Generate minggu', mondays[i], err);
        }
      }

      // Muat ulang jadwal bulanan apa pun yang terjadi: minggu-minggu yang
      // berhasil sudah tersimpan di server, jadi admin tetap melihat hasilnya.
      try {
        const schedRes = await rotationService.getMonthSchedule(selectedPosition.id, month);
        setMonthSchedule(schedRes.data?.data || []);
      } catch {
        setMonthSchedule([]);
      }

      setUnderstaffed(understaffedAll);

      if (failedWeeks.length === mondays.length) {
        toast.error('Gagal generate: seluruh minggu gagal diproses');
      } else if (failedWeeks.length) {
        toast.error(
          `Sebagian minggu gagal (${failedWeeks.length} dari ${mondays.length}). Coba generate ulang.`,
          { duration: 6000 },
        );
      } else if (understaffedAll.length) {
        toast(`⚠️ Jadwal dibuat, tapi ada ${understaffedAll.length} shift kekurangan staff`, {
          icon: '⚠️',
          duration: 5000,
        });
      } else {
        toast.success('Jadwal bulan berhasil dibuat, tidak ada kekurangan!');
      }
    } catch (err) {
      toast.error('Gagal generate: ' + (err.response?.data?.error?.message || err.response?.data?.message || err.message));
    } finally {
      setGenerating(false);
      setGenProgress(null);
    }
  };

  const handleEditDate = (date) => setEditDate(date);

  const handleSaveEdit = async (date, userId, shiftNumber) => {
    try {
      await rotationService.setScheduleAssignment(selectedPosition.id, {
        date,
        userId,
        shiftNumber,
      });
      toast.success('Penugasan diperbarui');
      const res = await rotationService.getMonthSchedule(selectedPosition.id, month);
      setMonthSchedule(res.data?.data || []);
    } catch (err) {
      toast.error('Gagal menyimpan: ' + (err.response?.data?.message || err.message));
    }
  };

  const handleResetOverride = async (date, userId) => {
    try {
      await rotationService.removeScheduleAssignment(selectedPosition.id, { date, userId });
      toast.success('Override dihapus, jadwal generate dipulihkan');
      const res = await rotationService.getMonthSchedule(selectedPosition.id, month);
      setMonthSchedule(res.data?.data || []);
    } catch (err) {
      toast.error('Gagal menghapus override: ' + (err.response?.data?.message || err.message));
    }
  };

  /**
   * Ubah shift SATU pegawai untuk RENTANG tanggal dari panel roster.
   *
   * Dikerjakan satu tanggal = satu request (bukan endpoint rentang di
   * /schedules) karena hanya jalur rotasi ini yang mengisi
   * `temporaryDepartment` sesuai posisi. Kolom itu WAJIB untuk Dapur: distaff
   * yang ditandai departemen lain akan dilewati saat distribusi jobdesk kitchen
   * (lihat catatan panjang di RotationService.setScheduleAssignment).
   *
   * `mode === 'auto'` = batalkan override, kembali ke hasil rotasi otomatis.
   * Kegagalan di tengah rentang tidak menghentikan sisa hari: yang sudah
   * tersimpan tetap tersimpan dan jumlahnya dilaporkan apa adanya, supaya admin
   * tahu hari mana yang perlu diulang alih-alih menebak.
   */
  const handleSaveShiftRange = async ({ userId, mode, startDate, endDate }) => {
    if (!selectedPosition) return;
    const days = listDaysISO(startDate, endDate);
    if (!days.length) return toast.error('Rentang tanggal belum benar');
    // Satu hari = satu request. Batas ini menjaga admin tidak tanpa sengaja
    // mengirim ratusan request (mis. rentang setahun) dari salah pilih tanggal.
    if (days.length > 62) return toast.error('Rentang terlalu panjang (maks. 62 hari). Perpendek rentangnya.');

    let ok = 0;
    const failed = [];
    for (const date of days) {
      try {
        if (mode === 'auto') {
          await rotationService.removeScheduleAssignment(selectedPosition.id, { date, userId });
        } else {
          await rotationService.setScheduleAssignment(selectedPosition.id, {
            date,
            userId,
            shiftNumber: mode === '0' ? 0 : Number(mode),
          });
        }
        ok += 1;
      } catch {
        failed.push(date);
      }
    }

    const person = getUserName(roster.find((r) => r.userId === userId)?.user);
    const what = mode === 'auto' ? 'dikembalikan ke rotasi otomatis' : mode === '0' ? 'diliburkan' : `dipindah ke Shift ${mode}`;

    if (failed.length === 0) {
      toast.success(`${person}: ${ok} hari ${what}`);
      setShiftRangeModal(false);
    } else if (ok === 0) {
      toast.error(`Gagal menyimpan ${failed.length} hari. Coba lagi.`);
    } else {
      toast.error(`${ok} hari tersimpan, ${failed.length} hari gagal (${failed[0]}${failed.length > 1 ? ', …' : ''})`);
    }

    // Muat ulang hasil bulanan dari server supaya kalender menampilkan apa yang
    // BENAR-BENAR tersimpan, bukan tebakan dari state lokal.
    try {
      const res = await rotationService.getMonthSchedule(selectedPosition.id, month);
      setMonthSchedule(res.data?.data || []);
    } catch {
      // Gagal memuat ulang bukan alasan menggagalkan penyimpanan yang sudah sukses.
    }
  };

  /** Muat ulang roster, pratinjau, dan kalender setelah "Tukar Shift". */
  const handleShiftSwapped = async ({ scope, shortages }) => {
    await openPosition(selectedPosition);
    setUnderstaffed(shortages);
    try {
      const res = await rotationService.getMonthSchedule(selectedPosition.id, month);
      setMonthSchedule(res.data?.data || []);
      if (scope === 'MONTH' && month !== currentMonthISO()) {
        const snap = await rotationService.getRosterMonth(selectedPosition.id, month);
        setMonthRosterSnapshot(snap.data?.data?.roster || []);
      }
    } catch {
      toast.error('Shift sudah ditukar, tapi tampilan gagal dimuat ulang. Segarkan halaman.');
    }
  };

  const isPartTimeUser = (userId) => users.find((u) => u.id === userId)?.employmentType === 'PART_TIME';

  const addToRoster = (user) => {
    if (editRoster.find((r) => r.userId === user.id)) return toast.error('User sudah ada di roster');
    const countOf = (n) => editRoster.filter((r) => r.rosterShift === n).length;
    const rosterShift = isPartTimeUser(user.id) ? PART_TIME_SHIFT : countOf(1) <= countOf(2) ? 1 : 2;
    setEditRoster([...editRoster, { userId: user.id, user, rosterShift }]);
  };
  const removeFromRoster = (userId) => setEditRoster(editRoster.filter((r) => r.userId !== userId));
  const setRosterShift = (userId, rosterShift) =>
    setEditRoster(editRoster.map((r) => (r.userId === userId ? { ...r, rosterShift } : r)));
  // Semua pegawai rolling mulai di shift yang sama → shift satunya kosong tiap minggu.
  const rollingRoster = editRoster.filter((r) => r.rosterShift !== PART_TIME_SHIFT);
  const allSameStart = rollingRoster.length > 1 && rollingRoster.every((r) => r.rosterShift === rollingRoster[0].rosterShift);
  const shift3WrongHours = shift3 && (shift3.startTime !== PART_TIME_HOURS.startTime || shift3.endTime !== PART_TIME_HOURS.endTime);

  const fixShift3Hours = async () => {
    try {
      await updateShift(shift3.id, PART_TIME_HOURS);
      await fetchShift3();
      toast.success('Jam Shift 3 diubah menjadi 17:00–23:00');
    } catch (err) {
      toast.error('Gagal mengubah jam Shift 3: ' + (err.response?.data?.error?.message || err.message));
    }
  };
  const moveRoster = (idx, dir) => {
    const next = [...editRoster];
    const target = idx + dir;
    if (target < 0 || target >= next.length) return;
    [next[idx], next[target]] = [next[target], next[idx]];
    setEditRoster(next);
  };

  // Pratinjau rotasi minggu ini / minggu depan (dihitung di backend dengan rumus
  // yang sama seperti generate, jadi tidak ada risiko rumus UI ≠ rumus server).
  useEffect(() => {
    if (!selectedPosition) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await rotationService.getPosition(selectedPosition.id, previewWeek);
        if (cancelled) return;
        setSelectedPosition(res.data.data);
        setRoster((res.data.data.rosters || []).map((r) => ({ ...r })));
      } catch {
        /* biarkan detail lama bila gagal */
      }
    })();
    return () => { cancelled = true; };
  }, [previewWeek, selectedPosition?.id]);

  if (loading) return <LoadingSpinner />;

  // Pembagian Shift 1/2 yang BENAR-BENAR berlaku pada minggu pratinjau, dihitung
  // backend. Tidak memakai `roster.shiftNumber` karena kolom itu tidak dipakai
  // saat generate (lihat RotationService.generateWeek).
  const rotationPreview = selectedPosition?.rotationPreview;
  const inShift = (ids) => roster.filter((r) => (ids || []).includes(r.userId));
  const shift1Roster = inShift(rotationPreview?.shift1UserIds);
  const shift2Roster = inShift(rotationPreview?.shift2UserIds);
  const shift3Roster = inShift(rotationPreview?.shift3UserIds);

  return (
    <div className="p-4 md:p-6 max-w-6xl mx-auto">
      {/* ─── Header ─── */}
      <div className="flex items-center justify-between mb-4">
        <h1 className="text-xl font-bold text-gray-800 dark:text-gray-100">Manajemen Posisi & Rotasi</h1>
        <button
          onClick={() => setShowCreateModal(true)}
          className="px-4 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 text-sm font-medium"
        >
          + Buat Posisi
        </button>
      </div>

      {/* ─── Step Indicator ─── */}
      <StepIndicator currentStep={currentStep} />

      <div className="grid grid-cols-1 lg:grid-cols-4 gap-4">
        {/* ─── Left: Daftar Posisi ─── */}
        <div className="lg:col-span-1">
          <div className="bg-white dark:bg-gray-800 rounded-xl shadow p-4 sticky top-4">
            <h2 className="font-semibold text-gray-700 dark:text-gray-200 mb-3 text-sm flex items-center gap-2">
              <span className="w-5 h-5 bg-blue-600 text-white text-xs rounded-full flex items-center justify-center font-bold">1</span>
              Pilih Posisi
            </h2>
            {positions.length === 0 ? (
              <div className="text-center py-6">
                <p className="text-gray-400 text-sm mb-3">Belum ada posisi</p>
                <button
                  onClick={() => setShowCreateModal(true)}
                  className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700"
                >
                  + Buat Posisi
                </button>
              </div>
            ) : (
              <ul className="space-y-1.5">
                {positions.map((pos) => (
                  <li key={pos.id}>
                    <button
                      onClick={() => openPosition(pos)}
                      className={`w-full text-left px-3 py-2.5 rounded-xl border-2 transition-all ${
                        selectedPosition?.id === pos.id
                          ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/30'
                          : 'border-gray-200 dark:border-gray-700 hover:border-blue-300 dark:hover:border-blue-700'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-medium text-sm text-gray-800 dark:text-gray-100">{pos.name}</span>
                        <div className="flex gap-1">
                          <button
                            onClick={(e) => { e.stopPropagation(); setEditForm({ name: pos.name, shift1Capacity: pos.shift1Capacity, shift2Capacity: pos.shift2Capacity, scheduleAllWorking: !!pos.scheduleAllWorking }); setEditModal(pos); }}
                            className="p-1 text-gray-400 hover:text-blue-500 rounded"
                          >✏️</button>
                          <button
                            onClick={(e) => { e.stopPropagation(); handleDeletePosition(pos); }}
                            className="p-1 text-gray-400 hover:text-red-500 rounded"
                          >🗑️</button>
                        </div>
                      </div>
                      <div className="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
                        {pos.scheduleAllWorking
                          ? `S1: ${Math.ceil((pos.rosters?.length || 0) / 2)} org · S2: ${Math.floor((pos.rosters?.length || 0) / 2)} org (otomatis, ${pos.rosters?.length || 0} staff)`
                          : `S1: ${pos.shift1Capacity} org · S2: ${pos.shift2Capacity} org`}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        {/* ─── Right: Detail ─── */}
        <div className="lg:col-span-3 space-y-4">
          {!selectedPosition ? (
            <div className="bg-white dark:bg-gray-800 rounded-xl shadow p-10 text-center">
              <div className="text-5xl mb-3">🏗️</div>
              <p className="text-gray-500 dark:text-gray-400">Pilih atau buat posisi di kiri untuk memulai</p>
            </div>
          ) : (
            <>
              {/* ─── STEP 2: Roster ─── */}
              <div className="bg-white dark:bg-gray-800 rounded-xl shadow p-4">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold text-gray-700 dark:text-gray-200 text-sm flex items-center gap-2">
                    <span className="w-5 h-5 bg-green-600 text-white text-xs rounded-full flex items-center justify-center font-bold">2</span>
                    Roster — {selectedPosition.name}
                    <span className="text-xs font-normal text-gray-500">({roster.length} anggota)</span>
                    {monthRosterSnapshot && monthRosterSnapshot.length > 0 && (
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300"
                        title={`Bulan ${month} memakai roster kustom (tersimpan terpisah, tidak mengubah roster bulan berjalan)`}>
                        roster kustom {month}
                      </span>
                    )}
                    {Array.isArray(monthRosterSnapshot) && monthRosterSnapshot.length === 0 && (
                      <span className="text-[10px] font-normal px-1.5 py-0.5 rounded-full bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400"
                        title={`Bulan ${month} belum punya roster kustom — generate akan memakai roster bulan berjalan`}>
                        ikut roster berjalan
                      </span>
                    )}
                  </h2>
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    <button
                      onClick={() => (month ? setSwapShiftModal(true) : toast.error('Pilih bulan dulu'))}
                      disabled={generating || !roster.length}
                      className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 text-xs font-medium disabled:opacity-50"
                      title="Tukar semua pegawai Shift 1 dengan Shift 2, rolling mingguan tetap jalan"
                    >
                      ⇄ Tukar Shift
                    </button>
                    <button
                      onClick={() => setShiftRangeModal(true)}
                      className="px-3 py-1.5 bg-blue-600 text-white rounded-lg hover:bg-blue-700 text-xs font-medium"
                      title="Ubah shift satu pegawai untuk beberapa tanggal sekaligus"
                    >
                      🔁 Ubah Shift
                    </button>
                    <button
                      onClick={() => (month ? setMonthlyBackupModal(true) : toast.error('Pilih bulan dulu'))}
                      className="px-3 py-1.5 bg-amber-600 text-white rounded-lg hover:bg-amber-700 text-xs font-medium"
                      title="Pilih pegawai backup untuk hari libur posisi ini selama sebulan"
                    >
                      🤝 Backup
                    </button>
                    <button
                      onClick={() => openRosterEditor()}
                      className="px-3 py-1.5 bg-green-600 text-white rounded-lg hover:bg-green-700 text-xs font-medium"
                    >
                      ✏️ Atur Roster
                    </button>
                  </div>
                </div>

                {roster.length === 0 ? (
                  <div className="p-4 bg-amber-50 dark:bg-amber-900/20 rounded-lg border border-amber-200 dark:border-amber-700 text-center">
                    <p className="text-amber-700 dark:text-amber-300 text-sm">Belum ada anggota roster. Klik "Atur Roster" untuk menambahkan pegawai.</p>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 gap-3">
                    <div className="p-3 bg-blue-50 dark:bg-blue-900/20 rounded-lg border border-blue-200 dark:border-blue-700">
                      <div className="text-xs font-semibold text-blue-700 dark:text-blue-300 mb-2">
                        Shift 1 minggu ini ({shift1Roster.length}{selectedPosition.scheduleAllWorking
                          ? `/${selectedPosition.rotationPreview?.shift1Count ?? '-'} otomatis`
                          : `/${selectedPosition.shift1Capacity} slot`})
                      </div>
                      {shift1Roster.length === 0 ? (
                        <p className="text-xs text-gray-400">Kosong</p>
                      ) : shift1Roster.map((r, i) => (
                        <div key={r.userId} className="text-sm text-gray-700 dark:text-gray-200 py-0.5">
                          {i + 1}. {getUserName(r.user) || `User ${r.userId}`}
                        </div>
                      ))}
                    </div>
                    <div className="p-3 bg-purple-50 dark:bg-purple-900/20 rounded-lg border border-purple-200 dark:border-purple-700">
                      <div className="text-xs font-semibold text-purple-700 dark:text-purple-300 mb-2">
                        Shift 2 minggu ini ({shift2Roster.length}{selectedPosition.scheduleAllWorking
                          ? `/${selectedPosition.rotationPreview?.shift2Count ?? '-'} otomatis`
                          : `/${selectedPosition.shift2Capacity} slot`})
                      </div>
                      {shift2Roster.length === 0 ? (
                        <p className="text-xs text-gray-400">Kosong</p>
                      ) : shift2Roster.map((r, i) => (
                        <div key={r.userId} className="text-sm text-gray-700 dark:text-gray-200 py-0.5">
                          {i + 1}. {getUserName(r.user) || `User ${r.userId}`}
                        </div>
                      ))}
                    </div>
                    {shift3Roster.length > 0 && (
                      <div className="col-span-2 p-3 bg-amber-50 dark:bg-amber-900/20 rounded-lg border border-amber-200 dark:border-amber-700">
                        <div className="text-xs font-semibold text-amber-700 dark:text-amber-300 mb-2">
                          Shift 3 part time — tetap ({shift3Roster.length})
                        </div>
                        {shift3Roster.map((r, i) => (
                          <div key={r.userId} className="text-sm text-gray-700 dark:text-gray-200 py-0.5">
                            {i + 1}. {getUserName(r.user) || `User ${r.userId}`}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Pembagian di atas adalah hasil rotasi otomatis untuk minggu
                    pratinjau. Tanpa keterangan ini admin mengira daftar S1/S2
                    bersifat tetap dan tidak tahu bisa dipindah. */}
                <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-2">
                  Pembagian di atas hasil rolling minggu {previewWeek}. Untuk memindahkan
                  pegawai ke shift lain, pakai <b>🔁 Ubah Shift</b> (bisa beberapa tanggal sekaligus)
                  atau klik tanggal di kalender di bawah.
                </p>
              </div>

              {/* ─── Pratinjau rotasi (minggu ini / depan) ─── */}
              <div className="bg-white dark:bg-gray-800 rounded-xl shadow p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                  <h2 className="font-semibold text-gray-700 dark:text-gray-200 text-sm flex items-center gap-2">
                    <span className="w-5 h-5 bg-indigo-500 text-white text-xs rounded-full flex items-center justify-center font-bold">🔄</span>
                    Pratinjau Rotasi
                  </h2>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setPreviewWeek(mondayISO(new Date()))}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium ${previewWeek === mondayISO(new Date()) ? 'bg-indigo-600 text-white' : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300'}`}
                    >
                      Minggu ini
                    </button>
                    <button
                      type="button"
                      onClick={() => setPreviewWeek(nextMondayISO())}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium ${previewWeek !== mondayISO(new Date()) ? 'bg-indigo-600 text-white' : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300'}`}
                    >
                      Minggu depan
                    </button>
                  </div>
                </div>
                <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
                  Shift 1 dan Shift 2 bertukar tiap Senin, dimulai dari pilihan di Atur Roster pada Senin pertama
                  bulan itu. Part time selalu di Shift 3. Berikut hasilnya untuk minggu {previewWeek}:
                </p>
                <div className="grid grid-cols-2 gap-3">
                  <div className="p-3 rounded-lg border border-blue-200 dark:border-blue-700 bg-blue-50 dark:bg-blue-900/20">
                    <div className="text-xs font-semibold text-blue-700 dark:text-blue-300 mb-1.5">Shift 1</div>
                    {(selectedPosition.rotationPreview?.shift1UserIds || []).length === 0 ? (
                      <p className="text-xs text-gray-400">Kosong</p>
                    ) : (
                      (selectedPosition.rotationPreview?.shift1UserIds || []).map((uid, i) => (
                        <div key={uid} className="text-sm text-gray-700 dark:text-gray-200 py-0.5">
                          {i + 1}. {getUserName(roster.find((r) => r.userId === uid)?.user) }
                        </div>
                      ))
                    )}
                  </div>
                  <div className="p-3 rounded-lg border border-purple-200 dark:border-purple-700 bg-purple-50 dark:bg-purple-900/20">
                    <div className="text-xs font-semibold text-purple-700 dark:text-purple-300 mb-1.5">Shift 2</div>
                    {(selectedPosition.rotationPreview?.shift2UserIds || []).length === 0 ? (
                      <p className="text-xs text-gray-400">Kosong</p>
                    ) : (
                      (selectedPosition.rotationPreview?.shift2UserIds || []).map((uid, i) => (
                        <div key={uid} className="text-sm text-gray-700 dark:text-gray-200 py-0.5">
                          {i + 1}. {getUserName(roster.find((r) => r.userId === uid)?.user) }
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>

              {/* ─── Jobdesk (rotasi harian) ─── */}
              <div className="bg-white dark:bg-gray-800 rounded-xl shadow p-4">
                <h2 className="font-semibold text-gray-700 dark:text-gray-200 text-sm flex items-center gap-2 mb-1">
                  <span className="w-5 h-5 bg-amber-500 text-white text-xs rounded-full flex items-center justify-center font-bold">🍳</span>
                  Jobdesk (rotasi harian)
                  <span className="text-xs font-normal text-gray-400">(opsional — mis. Kitchen)</span>
                </h2>
                <p className="text-xs text-gray-500 dark:text-gray-400 mb-3">
                  Jika diisi, setiap hari sistem menugaskan jobdesk ke staff yang masuk secara bergilir (tidak ada yang jobdesknya sama terus). Tampil di Jadwal Lengkap &amp; salin teks. Kosongkan untuk posisi tanpa jobdesk.
                </p>
                <div className="flex gap-2 mb-2">
                  <input
                    type="text"
                    value={newJobdesk}
                    onChange={(e) => setNewJobdesk(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addJobdesk(); } }}
                    placeholder="Contoh: Main Cook, Support/Snack, Checker/Stock"
                    className="flex-1 px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
                  />
                  <button type="button" onClick={addJobdesk}
                    className="px-3 py-2 bg-amber-500 text-white rounded-lg hover:bg-amber-600 text-sm font-medium">+ Tambah</button>
                </div>
                {jobdesks.length === 0 ? (
                  <p className="text-xs text-gray-400">Belum ada jobdesk — posisi ini tampil tanpa label jobdesk.</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {jobdesks.map((j) => (
                      <span key={j.name} className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium ${j.isHeavy ? 'bg-red-100 dark:bg-red-900/40 text-red-800 dark:text-red-200' : 'bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-200'}`}>
                        {j.name}
                        <button type="button" onClick={() => toggleHeavy(j.name)}
                          className={`px-1.5 rounded-full text-[10px] font-bold ${j.isHeavy ? 'bg-red-500 text-white' : 'bg-gray-300 dark:bg-gray-600 text-gray-700 dark:text-gray-200'}`}
                          title="Jobdesk berat: pemegangnya tidak boleh rangkap jobdesk lain (mis. Main Cook)">
                          {j.isHeavy ? 'BERAT' : 'berat?'}
                        </button>
                        <button type="button" onClick={() => removeJobdesk(j.name)}
                          className="text-amber-500 hover:text-red-500 font-bold leading-none" title="Hapus">✕</button>
                      </span>
                    ))}
                  </div>
                )}
                {jobdesks.length > 0 && (
                  <p className="text-[11px] text-gray-400 mt-2">
                    Semua jobdesk akan terisi setiap hari (staff bisa rangkap jika staff &lt; jumlah jobdesk). Jobdesk <b>BERAT</b> (mis. Main Cook) tidak boleh dirangkap dengan jobdesk lain.
                  </p>
                )}
              </div>

              {/* ─── STEP 3: Libur Manual ─── */}
              <div className="bg-white dark:bg-gray-800 rounded-xl shadow p-4">
                <h2 className="font-semibold text-gray-700 dark:text-gray-200 text-sm flex items-center gap-2 mb-1">
                  <span className="w-5 h-5 bg-orange-500 text-white text-xs rounded-full flex items-center justify-center font-bold">3</span>
                  Atur Hari Libur
                  <span className="text-xs font-normal text-gray-400">(maks. 4x/bulan per pegawai)</span>
                </h2>
                {roster.length === 0 ? (
                  <p className="text-xs text-gray-400 py-2">Isi roster terlebih dahulu (langkah 2)</p>
                ) : (
                  <ManualOffDayPanel roster={roster} />
                )}
              </div>

              {/* ─── STEP 4 & 5: Generate + Kalender ─── */}
              <div className="bg-white dark:bg-gray-800 rounded-xl shadow p-4">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold text-gray-700 dark:text-gray-200 text-sm flex items-center gap-2">
                    <span className="w-5 h-5 bg-indigo-600 text-white text-xs rounded-full flex items-center justify-center font-bold">4</span>
                    Generate Jadwal Bulanan
                  </h2>
                </div>

                <div className="flex flex-wrap items-end gap-3 mb-4">
                  <div>
                    <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">Bulan</label>
                    <input
                      type="month"
                      value={month}
                      onChange={(e) => setMonth(e.target.value)}
                      className="px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
                    />
                  </div>
                  <button
                    onClick={handleGenerateMonth}
                    disabled={generating || !roster.length}
                    className="px-5 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 text-sm font-medium disabled:opacity-50 flex items-center gap-2"
                  >
                    {generating
                      ? <><span className="animate-spin">⟳</span> {genProgress ? `Minggu ${Math.min(genProgress.done + 1, genProgress.total)}/${genProgress.total}...` : 'Memproses...'}</>
                      : '📅 Generate Jadwal'}
                  </button>
                  {!roster.length && (
                    <span className="text-xs text-amber-600 dark:text-amber-400">⚠️ Isi roster dulu</span>
                  )}
                  {generating && genProgress && (
                    <span className="text-xs text-gray-500 dark:text-gray-400">
                      Dikerjakan per minggu agar tidak melewati batas waktu server — jangan tutup halaman ini.
                    </span>
                  )}
                </div>

                {/* Calendar */}
                <MonthCalendar
                  month={month}
                  understaffed={understaffed}
                  roster={roster}
                  users={users}
                  positionId={selectedPosition.id}
                  onAssignBackup={(date, issues) => setBackupModal({ date, issues })}
                  monthSchedule={monthSchedule}
                  onEditDate={handleEditDate}
                />

                {/* Understaffed summary */}
                {understaffed && understaffed.length > 0 && (
                  <div className="mt-4 p-4 bg-red-50 dark:bg-red-900/20 rounded-xl border border-red-200 dark:border-red-800">
                    <div className="flex items-center gap-2 mb-3">
                      <span className="text-red-500 text-lg">⚠️</span>
                      <div>
                        <p className="text-sm font-semibold text-red-700 dark:text-red-300">
                          {understaffed.length} shift kekurangan staff
                        </p>
                        <p className="text-xs text-red-500 dark:text-red-400">
                          Klik tombol "+ Backup" pada tanggal merah di kalender untuk menugaskan pengganti
                        </p>
                      </div>
                    </div>
                    <div className="space-y-1 max-h-40 overflow-y-auto">
                      {understaffed.map((u, i) => {
                        const nameMap = {};
                        for (const r of roster) { if (r.user) nameMap[r.userId] = getUserName(r.user); }
                        for (const us of users) nameMap[us.id] = getUserName(us);
                        return (
                          <div key={i} className="flex items-center justify-between text-xs bg-white dark:bg-gray-800 rounded-lg px-3 py-1.5">
                            <span className="text-gray-700 dark:text-gray-300">
                              📅 {new Date(u.date).toLocaleDateString('id-ID', { day: 'numeric', month: 'short' })} — Shift {u.shiftNumber}
                            </span>
                            <span className="text-red-600 dark:text-red-400 font-medium">-{u.missing} orang</span>
                            <button
                              onClick={() => setBackupModal({ date: u.date, issues: understaffed.filter((x) => x.date === u.date) })}
                              className="px-2 py-0.5 bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300 rounded font-medium hover:bg-red-200 dark:hover:bg-red-900/60"
                            >
                              + Backup
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}

                {understaffed !== null && understaffed.length === 0 && month && (
                  <div className="mt-3 p-3 bg-green-50 dark:bg-green-900/20 rounded-lg border border-green-200 dark:border-green-700 text-sm text-green-700 dark:text-green-300">
                    ✅ Tidak ada kekurangan staff bulan ini.
                  </div>
                )}
                {understaffed === null && month && (
                  <div className="mt-3 p-3 bg-gray-50 dark:bg-gray-700/30 rounded-lg border border-gray-200 dark:border-gray-700 text-sm text-gray-500 dark:text-gray-400">
                    📅 Klik "Generate Jadwal" untuk memeriksa kekurangan staff bulan ini.
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {/* ─── Modal Buat Posisi ─── */}
      {showCreateModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-6 w-full max-w-md">
            <h2 className="text-lg font-semibold mb-4 text-gray-800 dark:text-gray-100">Buat Posisi Baru</h2>
            <form onSubmit={handleCreatePosition} className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">Nama Posisi</label>
                <input
                  type="text" required value={newPosition.name}
                  onChange={(e) => setNewPosition({ ...newPosition, name: e.target.value })}
                  placeholder="Contoh: Bar, Kitchen, Kasir"
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
                />
              </div>
              {newPosition.scheduleAllWorking ? (
                <div className="p-3 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg text-xs text-blue-700 dark:text-blue-300">
                  Formasi <span className="font-medium">otomatis</span> mengikuti jumlah staff: Shift 1 = jumlah staff dibagi 2 dibulatkan ke atas, sisanya Shift 2.
                  Contoh — 4 staff: 2/2 (tukar penuh tiap Senin), 5 staff: 3/2 (1 orang bertahan tiap Senin).
                  Kolom kapasitas tidak dipakai pada mode ini.
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">Kapasitas Shift 1</label>
                    <input type="number" min="1" required value={newPosition.shift1Capacity}
                      onChange={(e) => setNewPosition({ ...newPosition, shift1Capacity: e.target.value })}
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">Kapasitas Shift 2</label>
                    <input type="number" min="1" required value={newPosition.shift2Capacity}
                      onChange={(e) => setNewPosition({ ...newPosition, shift2Capacity: e.target.value })}
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100" />
                  </div>
                </div>
              )}
              <label className="flex items-start gap-2 text-sm text-gray-700 dark:text-gray-300 cursor-pointer select-none">
                <input type="checkbox" checked={!!newPosition.scheduleAllWorking}
                  onChange={(e) => setNewPosition({ ...newPosition, scheduleAllWorking: e.target.checked })}
                  className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600" />
                <span>
                  <span className="font-medium">Jadwalkan semua yang tidak libur</span>
                  <span className="block text-xs text-gray-500 dark:text-gray-400">Formasi fleksibel: jumlah orang per shift dihitung otomatis dari jumlah staff (4 staff → 2/2, 5 staff → 3/2). Semua anggota roster yang tidak libur tetap dijadwalkan. Cocok untuk Kitchen/Dapur.</span>
                </span>
              </label>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setShowCreateModal(false)} className="px-4 py-2 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-sm">Batal</button>
                <button type="submit" className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700 font-medium">Buat Posisi</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ─── Modal Edit Posisi ─── */}
      {editModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-6 w-full max-w-md">
            <h2 className="text-lg font-semibold mb-4 text-gray-800 dark:text-gray-100">Edit Posisi: {editModal.name}</h2>
            <form onSubmit={handleEditPosition} className="space-y-4">
              <div>
                <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">Nama Posisi</label>
                <input type="text" required value={editForm.name}
                  onChange={(e) => setEditForm({ ...editForm, name: e.target.value })}
                  className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100" />
              </div>
              {editForm.scheduleAllWorking ? (
                <div className="p-3 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-700 rounded-lg text-xs text-blue-700 dark:text-blue-300">
                  Formasi <span className="font-medium">otomatis</span> mengikuti jumlah staff
                  {selectedPosition?.id === editModal.id && selectedPosition?.rosters?.length
                    ? ` — saat ini ${selectedPosition.rosters.length} staff: Shift 1 = ${Math.ceil(selectedPosition.rosters.length / 2)}, Shift 2 = ${Math.floor(selectedPosition.rosters.length / 2)}`
                    : ''}.
                  Contoh — 4 staff: 2/2 (tukar penuh tiap Senin), 5 staff: 3/2 (1 orang bertahan tiap Senin).
                  Kolom kapasitas tidak dipakai pada mode ini.
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">Kapasitas Shift 1</label>
                    <input type="number" min="1" required value={editForm.shift1Capacity}
                      onChange={(e) => setEditForm({ ...editForm, shift1Capacity: e.target.value })}
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">Kapasitas Shift 2</label>
                    <input type="number" min="1" required value={editForm.shift2Capacity}
                      onChange={(e) => setEditForm({ ...editForm, shift2Capacity: e.target.value })}
                      className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100" />
                  </div>
                </div>
              )}
              <label className="flex items-start gap-2 text-sm text-gray-700 dark:text-gray-300 cursor-pointer select-none">
                <input type="checkbox" checked={!!editForm.scheduleAllWorking}
                  onChange={(e) => setEditForm({ ...editForm, scheduleAllWorking: e.target.checked })}
                  className="mt-0.5 h-4 w-4 rounded border-gray-300 text-blue-600" />
                <span>
                  <span className="font-medium">Jadwalkan semua yang tidak libur</span>
                  <span className="block text-xs text-gray-500 dark:text-gray-400">Formasi fleksibel: jumlah orang per shift dihitung otomatis dari jumlah staff (4 staff → 2/2, 5 staff → 3/2). Semua anggota roster yang tidak libur tetap dijadwalkan. Cocok untuk Kitchen/Dapur.</span>
                </span>
              </label>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setEditModal(false)} className="px-4 py-2 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-sm">Batal</button>
                <button type="submit" className="px-4 py-2 bg-blue-600 text-white rounded-lg text-sm hover:bg-blue-700 font-medium">Simpan</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ─── Modal Atur Roster ─── */}
      {rosterModal && (
        <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-4">
          <div className="bg-white dark:bg-gray-800 rounded-2xl shadow-xl p-6 w-full max-w-lg max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-lg font-semibold text-gray-800 dark:text-gray-100">
                Atur Roster — {selectedPosition?.name}
              </h2>
              <button onClick={() => setRosterModal(false)} className="text-gray-400 hover:text-gray-600 text-xl">✕</button>
            </div>

            <label className="block mb-3 text-sm font-medium text-gray-600 dark:text-gray-300">
              Bulan
              <select
                value={editRosterMonth || month}
                onChange={(e) => openRosterEditor(e.target.value)}
                className="mt-1 block w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm font-normal bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
              >
                {monthOptions(editRosterMonth || month).map((m) => <option key={m} value={m}>{formatMonth(m)}</option>)}
              </select>
            </label>

            {editRosterMonth && (
              <p className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-lg p-2 mb-3">
                Roster ini hanya untuk <b>{formatMonth(editRosterMonth)}</b> dan <b>tidak mengubah</b> bulan lain.
              </p>
            )}

            {!editRosterMonth && (
              <p className="text-xs text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-2 mb-3">
                Roster berjalan: dipakai juga oleh <b>bulan berikutnya</b> yang belum punya roster sendiri.
              </p>
            )}

            <ul className="text-xs text-gray-500 dark:text-gray-400 mb-4 list-disc pl-4 space-y-0.5">
              <li><b>Shift 1 / 2 rolling</b>: shift di Senin pertama bulan itu, lalu bertukar tiap Senin.</li>
              <li><b>Shift 3 part time</b>: selalu Shift 3, tidak ikut rolling.</li>
              <li>Berlaku setelah jadwal di-generate.</li>
            </ul>

            {/* Tambah user */}
            <div className="mb-4">
              <label className="block text-sm font-medium text-gray-600 dark:text-gray-300 mb-1">Tambah Pegawai</label>
              <select
                defaultValue=""
                onChange={(e) => {
                  const uid = Number(e.target.value);
                  const user = users.find((u) => u.id === uid);
                  if (user) addToRoster(user);
                  e.target.value = '';
                }}
                className="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 rounded-lg text-sm bg-white dark:bg-gray-700 text-gray-800 dark:text-gray-100"
              >
                <option value="" disabled>Pilih pegawai untuk ditambahkan...</option>
                {users.filter((u) => u.role !== 'ADMIN').map((u) => {
                  const inRoster = editRoster.some((r) => r.userId === u.id);
                  return (
                    <option key={u.id} value={u.id} disabled={inRoster}>
                      {getUserName(u)}{inRoster ? ' ✓ Sudah di roster' : ''}
                    </option>
                  );
                })}
              </select>
            </div>

            {/* Daftar roster */}
            <div className="mb-4">
              <div className="flex items-center justify-between mb-2">
                <span className="text-sm font-medium text-gray-600 dark:text-gray-300">Anggota ({editRoster.length})</span>
                {editRoster.length > 0 && (
                  <button onClick={() => setEditRoster([])} className="text-xs text-red-500 hover:text-red-700">Hapus Semua</button>
                )}
              </div>
              {editRoster.length === 0 ? (
                <p className="text-gray-400 text-sm text-center py-4">Belum ada anggota</p>
              ) : (
                <ul className="space-y-1.5">
                  {editRoster.map((r, idx) => (
                    <li key={r.userId} className="flex flex-wrap items-center justify-between gap-2 bg-gray-50 dark:bg-gray-700 rounded-lg px-3 py-2">
                      <span className="text-sm text-gray-700 dark:text-gray-200 flex items-center gap-2 min-w-0">
                        <span className="w-5 h-5 shrink-0 bg-gray-300 dark:bg-gray-600 text-gray-700 dark:text-gray-200 rounded-full text-xs flex items-center justify-center">{idx + 1}</span>
                        <span className="truncate">{getUserName(r.user) || `User ${r.userId}`}</span>
                      </span>
                      <div className="flex items-center gap-1 ml-auto">
                        <select
                          aria-label={`Shift ${getUserName(r.user)}`}
                          value={r.rosterShift}
                          onChange={(e) => setRosterShift(r.userId, Number(e.target.value))}
                          className="px-2 py-1 border border-gray-300 dark:border-gray-600 rounded-lg text-xs bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100"
                        >
                          <option value={1}>Shift 1 rolling</option>
                          <option value={2}>Shift 2 rolling</option>
                          <option value={PART_TIME_SHIFT}>Shift 3 part time</option>
                        </select>
                        <button onClick={() => moveRoster(idx, -1)} disabled={idx === 0} className="px-1.5 py-1 text-gray-500 disabled:opacity-30">↑</button>
                        <button onClick={() => moveRoster(idx, 1)} disabled={idx === editRoster.length - 1} className="px-1.5 py-1 text-gray-500 disabled:opacity-30">↓</button>
                        <button onClick={() => removeFromRoster(r.userId)} className="px-1.5 py-1 text-red-500 hover:text-red-700">✕</button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              {allSameStart && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                  ⚠️ Semua pegawai rolling mulai di shift yang sama, jadi tiap minggu salah satu shift kosong.
                </p>
              )}
              {shift3WrongHours && editRoster.some((r) => r.rosterShift === PART_TIME_SHIFT) && (
                <p className="mt-2 text-xs text-amber-700 dark:text-amber-300">
                  ⚠️ Jam {shift3.name} sekarang {shift3.startTime}–{shift3.endTime}, bukan 17:00–23:00.{' '}
                  <button onClick={fixShift3Hours} className="underline font-semibold">Ubah ke 17:00–23:00</button>
                </p>
              )}
            </div>

            <div className="flex justify-end gap-2 border-t border-gray-200 dark:border-gray-700 pt-4">
              {editRosterMonth && editRosterIsSnapshot && (
                <button
                  onClick={handleDeleteRosterMonth}
                  className="px-4 py-2 mr-auto bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-300 border border-red-200 dark:border-red-800 rounded-lg text-sm hover:bg-red-100 dark:hover:bg-red-900/50 font-medium"
                >
                  Hapus roster kustom
                </button>
              )}
              <button onClick={() => setRosterModal(false)} className="px-4 py-2 bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 rounded-lg text-sm">Batal</button>
              <button onClick={handleSaveRoster} className="px-4 py-2 bg-green-600 text-white rounded-lg text-sm hover:bg-green-700 font-medium">
                {editRosterMonth ? `Simpan roster ${formatMonth(editRosterMonth)}` : 'Simpan Roster'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ─── Modal Backup ─── */}
      {backupModal && (
        <BackupModal
          date={backupModal.date}
          issues={backupModal.issues}
          roster={roster}
          users={users}
          positionId={selectedPosition?.id}
          monthSchedule={monthSchedule}
          onClose={() => setBackupModal(null)}
          onSaved={() => {
            // Remove solved understaffed
            setUnderstaffed((prev) => prev.filter((u) => u.date !== backupModal.date));
          }}
        />
      )}

      {/* ─── Modal Backup sebulan ─── */}
      {monthlyBackupModal && selectedPosition && (
        <MonthlyBackupModal
          position={selectedPosition}
          month={month}
          onMonthChange={setMonth}
          candidates={users
            .filter((u) => u.role !== 'ADMIN' && u.isActive !== false && !(monthRosterSnapshot?.length ? monthRosterSnapshot : roster).some((r) => r.userId === u.id))
            .map((u) => ({ id: u.id, name: getUserName(u) }))}
          onClose={() => setMonthlyBackupModal(false)}
          onSaved={(saved) => setUnderstaffed((prev) => prev && prev.filter(
            (u) => !saved.some((s) => s.date === u.date && s.shiftNumber === u.shiftNumber),
          ))}
        />
      )}

      {/* ─── Modal Tukar Shift (rolling tetap) ─── */}
      {swapShiftModal && selectedPosition && (
        <SwapShiftModal
          position={selectedPosition}
          month={month}
          onMonthChange={setMonth}
          onClose={() => setSwapShiftModal(false)}
          onSwapped={handleShiftSwapped}
        />
      )}

      {/* ─── Modal Ubah Shift (rentang tanggal) ─── */}
      {shiftRangeModal && (
        <ShiftRangeModal
          positionName={selectedPosition?.name}
          roster={roster}
          // Default = minggu pratinjau yang sedang ditampilkan panel Roster,
          // supaya admin tidak perlu mengetik tanggal dari nol.
          defaultStart={previewWeek}
          defaultEnd={addDaysISO(previewWeek, 6)}
          onClose={() => setShiftRangeModal(false)}
          onSave={handleSaveShiftRange}
        />
      )}

      {/* ─── Modal Edit Hasil Generate (per tanggal) ─── */}
      {editDate && (
        <EditScheduleModal
          date={editDate}
          assignments={(monthSchedule || []).filter((s) => s.date === editDate)}
          roster={roster}
          onClose={() => setEditDate(null)}
          onSave={handleSaveEdit}
          onReset={handleResetOverride}
        />
      )}
    </div>
  );
}
