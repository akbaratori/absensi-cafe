import { useEffect, useState } from 'react';
import { getUsers } from '../../services/adminService';
import { getAllSchedules } from '../../services/scheduleService';

const DAYS = ['Min', 'Sen', 'Sel', 'Rab', 'Kam', 'Jum', 'Sab'];

const datesBetween = (start, end) => {
    const out = [];
    const cur = new Date(`${start}T00:00:00Z`);
    const last = new Date(`${end}T00:00:00Z`);
    while (cur <= last) {
        out.push(cur.toISOString().slice(0, 10));
        cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return out;
};

/**
 * Jadwal pegawai part time. Mereka tidak ikut rotasi posisi, jadi tidak muncul
 * di tabel posisi; jadwalnya diisi lewat tombol "Ubah Shift Pegawai".
 * Tidak tampil bila belum ada pegawai part time.
 */
const PartTimeScheduleTable = ({ start, end, reloadKey }) => {
    const [state, setState] = useState({ users: [], byCell: {}, error: false });

    useEffect(() => {
        if (!start || !end) return undefined;
        let active = true;
        (async () => {
            try {
                const res = await getUsers({ limit: 500, status: 'active', role: 'EMPLOYEE' });
                const users = (res?.data?.users || []).filter((u) => u.employmentType === 'PART_TIME');
                const byCell = {};
                if (users.length) {
                    const sched = await getAllSchedules({ startDate: start, endDate: end });
                    for (const s of sched.data?.data || []) {
                        byCell[`${s.userId}_${String(s.date).slice(0, 10)}`] = s;
                    }
                }
                if (active) setState({ users, byCell, error: false });
            } catch (err) {
                console.error('Failed to fetch part-time schedule:', err);
                if (active) setState({ users: [], byCell: {}, error: true });
            }
        })();
        return () => { active = false; };
    }, [start, end, reloadKey]);

    if (state.error) {
        return <p className="mt-6 text-sm text-red-600 dark:text-red-400">Gagal memuat jadwal part time.</p>;
    }
    if (!state.users.length) return null;

    const dates = datesBetween(start, end);
    return (
        <div className="mt-8 bg-white dark:bg-gray-800 rounded-xl shadow p-4">
            <h2 className="font-semibold text-gray-800 dark:text-gray-100">Part Time</h2>
            <p className="text-xs text-gray-500 dark:text-gray-400 mb-3 print:hidden">
                Tidak ikut rotasi. Isi jadwal lewat tombol &quot;Ubah Shift Pegawai&quot;; hari tanpa jadwal (—) tidak bisa dipakai absen.
            </p>
            <div className="overflow-x-auto">
                <table className="min-w-full text-xs">
                    <thead>
                        <tr>
                            <th className="px-2 py-1 text-left text-gray-600 dark:text-gray-300">Nama</th>
                            {dates.map((d) => (
                                <th key={d} className="px-2 py-1 text-center font-medium text-gray-600 dark:text-gray-300 whitespace-nowrap">
                                    {DAYS[new Date(`${d}T00:00:00Z`).getUTCDay()]} {Number(d.slice(8))}
                                </th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {state.users.map((u) => (
                            <tr key={u.id} className="border-t border-gray-100 dark:border-gray-700">
                                <td className="px-2 py-2 font-medium text-gray-900 dark:text-white whitespace-nowrap">{u.fullName}</td>
                                {dates.map((d) => {
                                    const s = state.byCell[`${u.id}_${d}`];
                                    if (!s) return <td key={d} className="px-2 py-2 text-center text-gray-400">—</td>;
                                    if (s.isOffDay) return <td key={d} className="px-2 py-2 text-center font-semibold text-red-600 dark:text-red-400">OFF</td>;
                                    return (
                                        <td key={d} title={s.shift?.name} className="px-2 py-2 text-center text-gray-700 dark:text-gray-200 whitespace-nowrap">
                                            {s.shift ? <>{s.shift.startTime}<br />{s.shift.endTime}</> : '?'}
                                        </td>
                                    );
                                })}
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
};

export default PartTimeScheduleTable;
