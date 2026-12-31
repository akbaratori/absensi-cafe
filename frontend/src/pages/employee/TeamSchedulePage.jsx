import { useEffect, useMemo, useState } from 'react';
import { CalendarRange, ChevronLeft, ChevronRight } from 'lucide-react';
import { useAuth } from '../../contexts/AuthContext';
import rotationService from '../../services/rotationService';
import { LoadingSpinner } from '../../components/shared/Loading';
import { toWitaDateKey } from '../../utils/dateKey';
import { getUsersOnDayWithOffDay, getOffRowsOnDay, getBackupsOnDay, getBackupJobdesk, getShiftNumbers } from '../../utils/teamSchedule';

const addDays = (dateISO, days) => {
    const d = new Date(`${dateISO}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
};
const mondayOf = (dateISO) => addDays(dateISO, -((new Date(`${dateISO}T00:00:00Z`).getUTCDay() + 6) % 7));
const formatDate = (dateISO, options) =>
    new Date(`${dateISO}T00:00:00Z`).toLocaleDateString('id-ID', { ...options, timeZone: 'UTC' });

/** Isi satu posisi pada satu tanggal, siap ditampilkan. */
const buildDay = ({ position, schedule }, dateISO, offDaySet, backups) => {
    const dayBackups = backups.filter((b) => b.date === dateISO);
    const shifts = getShiftNumbers(schedule).map((n) => ({
        number: n,
        ...getUsersOnDayWithOffDay(schedule, dateISO, n, offDaySet, dayBackups, position.id),
    }));
    return {
        shifts,
        off: getOffRowsOnDay(schedule, dateISO, offDaySet, dayBackups).map((s) => ({ userId: s.userId, name: s.user.fullName })),
        backups: getBackupsOnDay(schedule, dateISO, dayBackups, position.id)
            .map((b) => ({ ...b, jobdesk: b.outgoing ? null : getBackupJobdesk(schedule, b, dateISO) })),
    };
};

const Name = ({ isMe, children }) => (
    <span className={isMe ? 'font-bold text-primary-700 dark:text-primary-300' : 'text-gray-800 dark:text-gray-200'}>
        {children}{isMe && ' (Anda)'}
    </span>
);

const Jobdesk = ({ children }) => (
    <span className="px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 text-xs">
        {children}
    </span>
);

const Empty = () => <span className="text-gray-400 dark:text-gray-500">—</span>;

/** Pegawai satu shift: yang masuk, lalu yang dipindah / digantikan (dicoret). */
const ShiftPeople = ({ shift, dateISO, myId, shiftById }) => {
    const moved = [
        ...shift.movedToOtherShift.map((u) => ({ ...u, to: `Shift ${u.targetShift}` })),
        ...shift.absent.map((u) => ({ ...u, to: u.backupName })),
    ];
    if (!shift.working.length && !moved.length) return <Empty />;
    return (
        <ul className="space-y-1.5">
            {shift.working.map((u) => {
                const time = shiftById.get(u.userSchedulesByDate?.[dateISO]?.shiftId);
                return (
                    <li key={u.userId} className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                        <Name isMe={u.userId === myId}>{u.name}</Name>
                        {time && <span className="text-xs text-gray-500 dark:text-gray-400">{time.startTime}–{time.endTime}</span>}
                        {u.jobdesk && <Jobdesk>{u.jobdesk}</Jobdesk>}
                        {u.swapInfo && (
                            <span className="text-xs text-purple-700 dark:text-purple-300">⇄ tukar dengan {u.swapInfo.withUserName}</span>
                        )}
                    </li>
                );
            })}
            {moved.map((u) => (
                <li key={`moved-${u.userId}`} className="text-xs text-gray-500 dark:text-gray-400">
                    <span className="line-through">{u.name}</span>{u.to && ` → ${u.to}`}
                </li>
            ))}
        </ul>
    );
};

const OffPeople = ({ people, myId }) => (people.length === 0 ? <Empty /> : (
    <ul className="space-y-1">
        {people.map((p) => <li key={p.userId}><Name isMe={p.userId === myId}>{p.name}</Name></li>)}
    </ul>
));

const BackupPeople = ({ backups, myId }) => (backups.length === 0 ? <Empty /> : (
    <ul className="space-y-1.5">
        {backups.map((b) => (
            <li key={b.id} className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <Name isMe={b.backupUserId === myId}>{b.backupUser?.fullName || `#${b.backupUserId}`}</Name>
                {b.outgoing && (
                    <span className="px-1.5 py-0.5 rounded bg-purple-100 dark:bg-purple-900/40 text-purple-800 dark:text-purple-300 text-xs">
                        Backup di {b.absentPosition?.name || 'posisi lain'}
                    </span>
                )}
                <span className="text-xs text-gray-500 dark:text-gray-400">
                    menggantikan {b.absentUser?.fullName || `#${b.absentUserId}`} · Shift {b.shiftNumber}
                </span>
                {b.jobdesk && <Jobdesk>{b.jobdesk}</Jobdesk>}
            </li>
        ))}
    </ul>
));

const PartTimeDay = ({ day, shiftById }) => {
    if (!day) return <Empty />;
    if (day.isOffDay) return <span className="text-orange-700 dark:text-orange-400">Libur</span>;
    const shift = shiftById.get(day.shiftId);
    return shift ? <span className="whitespace-nowrap">{shift.startTime}–{shift.endTime}</span> : <span>Masuk</span>;
};

const Section = ({ title, children }) => (
    <section className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden">
        <h2 className="px-4 py-3 font-semibold text-gray-900 dark:text-white border-b border-gray-200 dark:border-gray-700">{title}</h2>
        {children}
    </section>
);

const Row = ({ label, children }) => (
    <div className="flex gap-3 px-4 py-3 text-sm">
        <div className="w-16 flex-shrink-0 font-medium text-gray-600 dark:text-gray-400">{label}</div>
        <div className="min-w-0 flex-1">{children}</div>
    </div>
);

const WeekTable = ({ dates, today, firstLabel, rows }) => (
    <div className="overflow-x-auto">
        <table className="w-full min-w-[1000px] text-sm">
            <thead>
                <tr className="bg-gray-50 dark:bg-gray-700/50 text-gray-600 dark:text-gray-300">
                    <th scope="col" className="px-3 py-2 text-left font-medium">{firstLabel}</th>
                    {dates.map((d) => (
                        <th key={d} scope="col" className={`px-3 py-2 text-left font-medium whitespace-nowrap ${d === today ? 'text-primary-700 dark:text-primary-300' : ''}`}>
                            {formatDate(d, { weekday: 'short', day: 'numeric', month: 'short' })}
                        </th>
                    ))}
                </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                {rows.map((row) => (
                    <tr key={row.key}>
                        <th scope="row" className="px-3 py-2 text-left align-top font-medium text-gray-600 dark:text-gray-400 whitespace-nowrap">{row.label}</th>
                        {dates.map((d, i) => (
                            <td key={d} className={`px-3 py-2 align-top text-gray-800 dark:text-gray-200 ${d === today ? 'bg-primary-50/50 dark:bg-primary-900/10' : ''}`}>
                                {row.cell(d, i)}
                            </td>
                        ))}
                    </tr>
                ))}
            </tbody>
        </table>
    </div>
);

/** Jadwal lengkap semua posisi untuk pegawai — hanya baca. */
const TeamSchedulePage = () => {
    const { user } = useAuth();
    const myId = user?.id;
    const today = toWitaDateKey();
    const [selectedDate, setSelectedDate] = useState(today);
    const [view, setView] = useState('day');
    const [reload, setReload] = useState(0);
    const [state, setState] = useState({ loading: true, error: null, data: null });

    const weekStart = mondayOf(selectedDate);
    const dates = useMemo(() => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)), [weekStart]);

    useEffect(() => {
        let active = true; // respons minggu lama diabaikan bila minggu sudah diganti
        setState({ loading: true, error: null, data: null });
        rotationService.getTeamSchedule(weekStart)
            .then((res) => { if (active) setState({ loading: false, error: null, data: res.data.data }); })
            .catch((err) => {
                if (!active) return;
                setState({ loading: false, error: err?.response?.data?.error?.message || 'Gagal memuat jadwal. Periksa koneksi Anda.', data: null });
            });
        return () => { active = false; };
    }, [weekStart, reload]);

    const { data } = state;
    const shiftById = useMemo(() => new Map((data?.shifts || []).map((s) => [s.id, s])), [data]);
    const positions = useMemo(() => {
        if (!data) return [];
        const offDaySet = new Set(data.offDays.map((o) => `${o.userId}_${o.date}`));
        return data.positions.map((p) => ({
            ...p.position,
            hasSchedule: p.schedule.schedules.some((s) => !s.isBackupOnly),
            days: dates.map((d) => buildDay(p, d, offDaySet, data.backups)),
        }));
    }, [data, dates]);
    const dayIndex = dates.indexOf(selectedDate);

    const renderPosition = (p) => {
        if (!p.hasSchedule) {
            return <p className="px-4 py-6 text-sm text-gray-500 dark:text-gray-400">Jadwal minggu ini belum dibuat admin.</p>;
        }
        if (view === 'day') {
            const day = p.days[dayIndex];
            return (
                <div className="divide-y divide-gray-100 dark:divide-gray-700">
                    {day.shifts.map((s) => (
                        <Row key={s.number} label={`Shift ${s.number}`}>
                            <ShiftPeople shift={s} dateISO={selectedDate} myId={myId} shiftById={shiftById} />
                        </Row>
                    ))}
                    {day.backups.length > 0 && <Row label="Backup"><BackupPeople backups={day.backups} myId={myId} /></Row>}
                    <Row label="Libur"><OffPeople people={day.off} myId={myId} /></Row>
                </div>
            );
        }
        const rows = p.days[0].shifts.map(({ number: n }, si) => ({
            key: n,
            label: `Shift ${n}`,
            cell: (d, i) => <ShiftPeople shift={p.days[i].shifts[si]} dateISO={d} myId={myId} shiftById={shiftById} />,
        }));
        if (p.days.some((d) => d.backups.length > 0)) {
            rows.push({ key: 'backup', label: 'Backup', cell: (d, i) => <BackupPeople backups={p.days[i].backups} myId={myId} /> });
        }
        rows.push({ key: 'off', label: 'Libur', cell: (d, i) => <OffPeople people={p.days[i].off} myId={myId} /> });
        return <WeekTable dates={dates} today={today} firstLabel="Shift" rows={rows} />;
    };

    const renderPartTime = () => {
        if (view === 'day') {
            return (
                <ul className="divide-y divide-gray-100 dark:divide-gray-700 text-sm">
                    {data.partTime.map((u) => (
                        <li key={u.userId} className="flex justify-between gap-3 px-4 py-3 text-gray-800 dark:text-gray-200">
                            <Name isMe={u.userId === myId}>{u.fullName}</Name>
                            <PartTimeDay day={u.days[selectedDate]} shiftById={shiftById} />
                        </li>
                    ))}
                </ul>
            );
        }
        const rows = data.partTime.map((u) => ({
            key: u.userId,
            label: <Name isMe={u.userId === myId}>{u.fullName}</Name>,
            cell: (d) => <PartTimeDay day={u.days[d]} shiftById={shiftById} />,
        }));
        return <WeekTable dates={dates} today={today} firstLabel="Nama" rows={rows} />;
    };

    return (
        <div className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                    <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
                        <CalendarRange className="w-6 h-6 text-primary-600" />
                        Jadwal Lengkap
                    </h1>
                    <p className="text-gray-600 dark:text-gray-400 mt-1">Jadwal kerja semua pegawai</p>
                </div>
                <div className="flex bg-gray-100 dark:bg-gray-700 rounded-lg p-1">
                    {[['day', 'Per Hari'], ['week', 'Per Minggu']].map(([key, label]) => (
                        <button key={key} type="button" onClick={() => setView(key)} aria-pressed={view === key}
                            className={`px-3 py-2 rounded-md text-sm font-medium ${view === key
                                ? 'bg-white dark:bg-gray-800 text-primary-700 dark:text-primary-300 shadow-sm'
                                : 'text-gray-600 dark:text-gray-300'}`}>
                            {label}
                        </button>
                    ))}
                </div>
            </div>

            <div className="bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 p-2">
                <div className="flex items-center justify-between gap-2 text-gray-800 dark:text-gray-200">
                    <button type="button" aria-label="Minggu sebelumnya" onClick={() => setSelectedDate(addDays(selectedDate, -7))}
                        className="p-3 rounded-md hover:bg-gray-100 dark:hover:bg-gray-700">
                        <ChevronLeft className="w-5 h-5" />
                    </button>
                    <div className="text-center text-sm font-semibold">
                        {formatDate(dates[0], { day: 'numeric', month: 'short' })} – {formatDate(dates[6], { day: 'numeric', month: 'short', year: 'numeric' })}
                        {selectedDate !== today && (
                            <button type="button" onClick={() => setSelectedDate(today)}
                                className="ml-2 px-2 py-1 text-xs font-medium rounded bg-primary-50 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300">
                                Hari Ini
                            </button>
                        )}
                    </div>
                    <button type="button" aria-label="Minggu berikutnya" onClick={() => setSelectedDate(addDays(selectedDate, 7))}
                        className="p-3 rounded-md hover:bg-gray-100 dark:hover:bg-gray-700">
                        <ChevronRight className="w-5 h-5" />
                    </button>
                </div>
                {view === 'day' && (
                    <div className="grid grid-cols-7 gap-1 mt-1">
                        {dates.map((d) => (
                            <button key={d} type="button" onClick={() => setSelectedDate(d)} aria-pressed={d === selectedDate}
                                aria-label={formatDate(d, { weekday: 'long', day: 'numeric', month: 'long' })}
                                className={`py-2 rounded-lg text-center ${d === selectedDate
                                    ? 'bg-primary-600 text-white'
                                    : d === today
                                        ? 'bg-primary-50 text-primary-700 dark:bg-primary-900/30 dark:text-primary-300'
                                        : 'text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'}`}>
                                <span className="block text-xs">{formatDate(d, { weekday: 'short' })}</span>
                                <span className="block text-base font-semibold">{Number(d.slice(8))}</span>
                            </button>
                        ))}
                    </div>
                )}
            </div>

            {state.loading && <div className="flex justify-center py-16"><LoadingSpinner size="lg" /></div>}
            {state.error && (
                <div role="alert" className="rounded-xl border border-red-200 dark:border-red-700 bg-red-50 dark:bg-red-900/30 p-4 text-sm text-red-700 dark:text-red-300">
                    {state.error}{' '}
                    <button type="button" onClick={() => setReload((n) => n + 1)} className="font-semibold underline">Coba lagi</button>
                </div>
            )}
            {data && (
                <div className={view === 'day' ? 'grid gap-4 lg:grid-cols-2 items-start' : 'space-y-4'}>
                    {positions.length === 0 && data.partTime.length === 0 && (
                        <p className="py-16 text-center text-gray-500 dark:text-gray-400">Belum ada jadwal.</p>
                    )}
                    {positions.map((p) => <Section key={p.id} title={p.name}>{renderPosition(p)}</Section>)}
                    {data.partTime.length > 0 && <Section title="Part Time">{renderPartTime()}</Section>}
                </div>
            )}
        </div>
    );
};

export default TeamSchedulePage;
