import { useState } from 'react';
import { Download, Search, DollarSign, Calendar } from 'lucide-react';
import Card from '../../components/shared/Card';
import Button from '../../components/shared/Button';
import Input from '../../components/shared/Input';
import api from '../../services/api';
import { toWitaDateKey, witaMonthRangeOf } from '../../utils/dateKey';

const formatCurrency = (amount) => {
    return new Intl.NumberFormat('id-ID', {
        style: 'currency',
        currency: 'IDR',
        minimumFractionDigits: 0,
    }).format(amount);
};

const isPartTime = (item) => item.employmentType === 'PART_TIME';

const rateText = (item) =>
    isPartTime(item) ? `${formatCurrency(item.monthlySalary)} / bulan` : formatCurrency(item.hourlyRate);

/** Rincian gaji part time: gaji pokok, potongan, dan status SP. */
const PartTimeDetail = ({ item }) => {
    if (!isPartTime(item)) return null;
    return (
        <div className="mt-1 text-xs font-normal text-gray-500 dark:text-gray-400 space-y-0.5">
            <p>Part Time · gaji {formatCurrency(item.baseSalary)}{item.isProrated ? ` (${item.totalWorkingDays} hari × ${formatCurrency(item.dailyRate)}, maks. gaji bulanan)` : ''}</p>
            {item.lateDeduction > 0 && <p>Telat {item.lateCount}x: -{formatCurrency(item.lateDeduction)}</p>}
            {item.excessOffDeduction > 0 && <p>Lebih libur {item.excessOffDays} hari: -{formatCurrency(item.excessOffDeduction)}</p>}
            {item.warningLevel > 0 && <p className="font-semibold text-red-600 dark:text-red-400">SP {item.warningLevel}</p>}
        </div>
    );
};

const PayrollPage = () => {
    const [loading, setLoading] = useState(false);
    const [data, setData] = useState([]);
    const [filters, setFilters] = useState({
        startDate: witaMonthRangeOf().start,
        endDate: toWitaDateKey(),
    });

    const handleSearch = async (e) => {
        e.preventDefault();
        setLoading(true);
        try {
            const response = await api.get('/payroll', { params: filters });
            setData(response.data.data);
        } catch (error) {
            console.error('Failed to fetch payroll:', error);
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="space-y-6">
            <div className="flex items-center justify-between">
                <div>
                    <h1 className="text-2xl font-bold text-gray-900 dark:text-white flex items-center gap-2">
                        <DollarSign className="text-green-600" />
                        Estimasi Gaji (Payroll)
                    </h1>
                    <p className="text-gray-600 dark:text-gray-400 mt-1">
                        Hitung perkiraan gaji karyawan berdasarkan jam kerja
                    </p>
                </div>
            </div>

            <Card className="p-4">
                <form onSubmit={handleSearch} className="flex flex-col md:flex-row gap-4 items-end">
                    <div className="w-full md:w-auto">
                        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                            Dari Tanggal
                        </label>
                        <Input
                            type="date"
                            value={filters.startDate}
                            onChange={(e) => setFilters({ ...filters, startDate: e.target.value })}
                            required
                        />
                    </div>
                    <div className="w-full md:w-auto">
                        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                            Sampai Tanggal
                        </label>
                        <Input
                            type="date"
                            value={filters.endDate}
                            onChange={(e) => setFilters({ ...filters, endDate: e.target.value })}
                            required
                        />
                    </div>
                    <Button type="submit" loading={loading} icon={Search}>
                        Hitung Gaji
                    </Button>
                </form>
            </Card>

            {data.length > 0 ? (
                <Card className="overflow-hidden">
                    {/* Desktop table */}
                    <div className="hidden md:block overflow-x-auto">
                        <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                            <thead className="bg-gray-50 dark:bg-gray-800">
                                <tr>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                                        Nama Karyawan
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                                        Total Hari
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                                        Total Jam
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                                        Terlambat
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                                        Rate
                                    </th>
                                    <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">
                                        Estimasi Gaji
                                    </th>
                                </tr>
                            </thead>
                            <tbody className="bg-white dark:bg-gray-900 divide-y divide-gray-200 dark:divide-gray-800">
                                {data.map((item) => (
                                    <tr key={item.userId} className="hover:bg-gray-50 dark:hover:bg-gray-800/50">
                                        <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900 dark:text-white">
                                            {item.fullName}
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                                            {item.totalWorkingDays}
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                                            {item.totalHours}
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-sm text-red-500">
                                            {item.lateCount > 0 ? `${item.lateCount}x` : '-'}
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                                            {rateText(item)}
                                        </td>
                                        <td className="px-6 py-4 whitespace-nowrap text-sm font-bold text-green-600 dark:text-green-400">
                                            {formatCurrency(isPartTime(item) ? item.netSalary : item.baseSalary)}
                                            <PartTimeDetail item={item} />
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>

                    {/* Mobile cards */}
                    <div className="block md:hidden divide-y divide-gray-200 dark:divide-gray-700">
                        {data.map((item) => (
                            <div key={item.userId} className="p-4 space-y-2">
                                <div className="flex items-center justify-between">
                                    <p className="text-sm font-medium text-gray-900 dark:text-white">{item.fullName}</p>
                                    <p className="text-sm font-bold text-green-600 dark:text-green-400">
                                        {formatCurrency(isPartTime(item) ? item.netSalary : item.baseSalary)}
                                    </p>
                                </div>
                                <PartTimeDetail item={item} />
                                <div className="grid grid-cols-2 gap-2 text-xs text-gray-500 dark:text-gray-400">
                                    <p>Total Hari: <span className="font-medium text-gray-700 dark:text-gray-300">{item.totalWorkingDays}</span></p>
                                    <p>Total Jam: <span className="font-medium text-gray-700 dark:text-gray-300">{item.totalHours}</span></p>
                                    <p>Rate: <span className="font-medium text-gray-700 dark:text-gray-300">{rateText(item)}</span></p>
                                    <p>Terlambat: <span className="font-medium text-red-500">{item.lateCount > 0 ? `${item.lateCount}x` : '-'}</span></p>
                                </div>
                            </div>
                        ))}
                    </div>
                </Card>
            ) : (
                !loading && (
                    <div className="text-center py-12 bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700">
                        <div className="w-16 h-16 bg-gray-100 dark:bg-gray-700 rounded-full flex items-center justify-center mx-auto mb-4">
                            <Calendar className="w-8 h-8 text-gray-400" />
                        </div>
                        <h3 className="text-lg font-medium text-gray-900 dark:text-white">Belum ada data</h3>
                        <p className="text-gray-500 dark:text-gray-400 mt-1">
                            Silakan pilih rentang tanggal dan klik "Hitung Gaji"
                        </p>
                    </div>
                )
            )}
        </div>
    );
};

export default PayrollPage;
