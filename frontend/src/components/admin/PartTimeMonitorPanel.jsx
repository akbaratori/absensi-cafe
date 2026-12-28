import { useEffect, useState } from 'react';
import { UserCheck } from 'lucide-react';
import Card from '../shared/Card';
import { getPartTimeSummary } from '../../services/adminService';

const SP_CLASS = {
    1: 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/40 dark:text-yellow-300',
    2: 'bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300',
    3: 'bg-red-600 text-white',
};

const contractText = (e) => {
    if (e.contractDaysLeft == null) return 'Kontrak: tanpa batas';
    if (e.contractDaysLeft < 0) return `Kontrak berakhir ${e.contractEnd}`;
    if (e.contractDaysLeft === 0) return 'Kontrak berakhir hari ini';
    return `Kontrak s/d ${e.contractEnd} (${e.contractDaysLeft} hari lagi)`;
};

/**
 * Pantauan pegawai part time bulan ini: telat, Surat Peringatan, jatah libur,
 * dan masa kontrak. Hanya peringatan; keputusan tetap di admin.
 * Tidak tampil bila belum ada pegawai part time.
 */
const PartTimeMonitorPanel = () => {
    const [employees, setEmployees] = useState([]);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        getPartTimeSummary()
            .then((res) => setEmployees(res?.data || []))
            .catch((err) => {
                console.error('Failed to fetch part-time summary:', err);
                setFailed(true);
            });
    }, []);

    if (failed) {
        return <p className="text-sm text-red-600 dark:text-red-400">Gagal memuat pantauan pegawai part time.</p>;
    }
    if (!employees.length) return null;

    return (
        <Card className="p-4">
            <h2 className="flex items-center gap-2 font-semibold text-gray-900 dark:text-white mb-3">
                <UserCheck className="w-5 h-5 text-teal-600" />
                Pegawai Part Time — bulan ini
            </h2>
            <ul className="divide-y divide-gray-100 dark:divide-gray-700">
                {employees.map((e) => (
                    <li key={e.userId} className="py-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-600 dark:text-gray-300">
                        <span className="font-medium text-gray-900 dark:text-white">{e.fullName}</span>
                        {e.warningLevel > 0 && (
                            <span className={`px-2 py-0.5 rounded-full text-xs font-bold ${SP_CLASS[e.warningLevel]}`}>
                                SP {e.warningLevel}{e.warningLevel === 3 ? ' — berhenti kerja' : ''}
                            </span>
                        )}
                        <span>Telat {e.lateCount}x</span>
                        <span className={e.offDays > e.offQuota ? 'font-semibold text-red-600 dark:text-red-400' : ''}>
                            Tidak masuk {e.offDays}/{e.offQuota}
                        </span>
                        <span className={e.contractDaysLeft != null && e.contractDaysLeft <= 7 ? 'font-semibold text-amber-600 dark:text-amber-400' : ''}>
                            {contractText(e)}
                        </span>
                    </li>
                ))}
            </ul>
        </Card>
    );
};

export default PartTimeMonitorPanel;
