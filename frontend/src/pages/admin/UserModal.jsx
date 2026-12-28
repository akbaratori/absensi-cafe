import { useState, useEffect } from 'react';
import Modal from '../../components/shared/Modal';
import Input from '../../components/shared/Input';
import Button from '../../components/shared/Button';
import { showSuccess, showError } from '../../hooks/useToast';
import { getAllShifts } from '../../services/shiftService';
import { createUser, updateUser, getNextEmployeeId } from '../../services/adminService';

const PART_TIME_DEFAULTS = {
    employmentType: 'FULL_TIME',
    monthlySalary: '',
    latePenaltyFlat: 5000,
    excessOffPenalty: 10000,
    contractStart: '',
    contractEnd: '',
};

const partTimeFieldsOf = (user) => ({
    employmentType: user.employmentType || 'FULL_TIME',
    monthlySalary: user.monthlySalary || '',
    latePenaltyFlat: user.latePenaltyFlat ?? PART_TIME_DEFAULTS.latePenaltyFlat,
    excessOffPenalty: user.excessOffPenalty ?? PART_TIME_DEFAULTS.excessOffPenalty,
    contractStart: user.contractStart ? user.contractStart.slice(0, 10) : '',
    contractEnd: user.contractEnd ? user.contractEnd.slice(0, 10) : '',
});

/** Siapkan field kepegawaian sebelum dikirim. Mengubah `data` langsung. */
const applyEmploymentFields = (data) => {
    if (data.employmentType === 'PART_TIME') {
        data.hourlyRate = 0;
        data.offDay = null;
        for (const key of ['monthlySalary', 'latePenaltyFlat', 'excessOffPenalty']) {
            data[key] = parseInt(data[key], 10) || 0;
        }
        return;
    }
    for (const key of Object.keys(PART_TIME_DEFAULTS)) {
        if (key !== 'employmentType') delete data[key];
    }
};

/** `draft`: nilai awal form untuk user baru (mis. disiapkan Tanya AI). */
const UserModal = ({ isOpen, onClose, user = null, draft = null, onSuccess }) => {
    const [loading, setLoading] = useState(false);
    const [shifts, setShifts] = useState([]);
    const [suggestedId, setSuggestedId] = useState('');
    const [existingIds, setExistingIds] = useState([]);
    const [formData, setFormData] = useState({
        username: '',
        password: '',
        fullName: '',
        email: '',
        role: 'EMPLOYEE',
        shiftId: '',
        employeeId: '',
        ...PART_TIME_DEFAULTS,
    });

    useEffect(() => {
        const fetchShifts = async () => {
            try {
                const response = await getAllShifts();
                setShifts(response.data.shifts);
            } catch (error) {
                console.error('Failed to fetch shifts');
            }
        };
        fetchShifts();
    }, []);

    // Fetch next available Employee ID when creating new user
    const fetchNextId = async (role) => {
        try {
            const response = await getNextEmployeeId(role);
            setSuggestedId(response.data.nextId);
            setExistingIds(response.data.existingIds || []);
            return response.data.nextId;
        } catch (error) {
            console.error('Failed to fetch next employee ID');
            return null;
        }
    };

    useEffect(() => {
        if (user) {
            setFormData({
                username: user.username,
                password: '', // Leave blank to keep existing
                fullName: user.fullName,
                email: user.email || '',
                role: user.role,
                shiftId: user.shiftId || '',
                employeeId: user.employeeId || '',
                hourlyRate: user.hourlyRate || 0,
                offDay: user.offDay !== undefined ? user.offDay : 0,
                department: user.department || 'BAR',
                ...partTimeFieldsOf(user),
            });
            setSuggestedId('');
            setExistingIds([]);
        } else {
            setFormData({
                username: '',
                password: '',
                fullName: '',
                email: '',
                role: 'EMPLOYEE',
                shiftId: '',
                employeeId: '',
                hourlyRate: 0,
                offDay: 0,
                department: 'BAR',
                ...PART_TIME_DEFAULTS,
                ...draft,
            });
            // Auto-fetch next ID for new user
            fetchNextId('EMPLOYEE').then((nextId) => {
                if (nextId) {
                    setFormData(prev => ({ ...prev, employeeId: nextId }));
                }
            });
        }
    }, [user, draft, isOpen]);

    const handleChange = (e) => {
        const { name, value } = e.target;

        if (name === 'role' && !user) {
            // Fetch new suggested ID when role changes for new user
            fetchNextId(value).then((nextId) => {
                if (nextId) {
                    setFormData(prev => ({ ...prev, [name]: value, employeeId: nextId }));
                } else {
                    setFormData(prev => ({ ...prev, [name]: value }));
                }
            });
            return;
        }

        setFormData((prev) => ({ ...prev, [name]: value }));
    };

    const handleSubmit = async (e) => {
        e.preventDefault();
        setLoading(true);

        try {
            if (user) {
                // Update existing user
                const dataToUpdate = { ...formData };
                if (!dataToUpdate.password) delete dataToUpdate.password;

                // Sanitize shiftId: empty string -> null
                if (dataToUpdate.shiftId === '' || dataToUpdate.shiftId === undefined) {
                    dataToUpdate.shiftId = null;
                } else {
                    dataToUpdate.shiftId = parseInt(dataToUpdate.shiftId, 10);
                }

                // Ensure hourlyRate is a valid number
                if (dataToUpdate.hourlyRate) {
                    dataToUpdate.hourlyRate = parseInt(dataToUpdate.hourlyRate, 10);
                }
                if (dataToUpdate.offDay !== undefined) {
                    dataToUpdate.offDay = parseInt(dataToUpdate.offDay, 10);
                }

                applyEmploymentFields(dataToUpdate);

                await updateUser(user.id, dataToUpdate);
                showSuccess('User updated successfully');
            } else {
                // Create new user
                const dataToCreate = { ...formData };

                // Sanitize shiftId: empty string -> null
                if (dataToCreate.shiftId === '' || dataToCreate.shiftId === undefined) {
                    dataToCreate.shiftId = null;
                } else {
                    dataToCreate.shiftId = parseInt(dataToCreate.shiftId, 10);
                }

                if (dataToCreate.hourlyRate) {
                    dataToCreate.hourlyRate = parseInt(dataToCreate.hourlyRate, 10);
                }
                if (dataToCreate.offDay !== undefined) {
                    dataToCreate.offDay = parseInt(dataToCreate.offDay, 10);
                }
                applyEmploymentFields(dataToCreate);
                await createUser(dataToCreate);
                showSuccess('User created successfully');
            }
            onSuccess();
            onClose();
        } catch (error) {
            console.error('User creation error:', error);
            const errorData = error.response?.data?.error;
            let message = errorData?.message || 'Failed to save user';

            // If there are detailed validation errors, append them
            if (errorData?.details) {
                const details = Object.values(errorData.details).join(', ');
                message = `${message}: ${details}`;
            }

            showError(message);
        } finally {
            setLoading(false);
        }
    };

    return (
        <Modal
            isOpen={isOpen}
            onClose={onClose}
            title={user ? 'Edit User' : 'Add User'}
        >
            <form onSubmit={handleSubmit} className="space-y-4">
                <Input
                    label="Username"
                    name="username"
                    value={formData.username}
                    onChange={handleChange}
                    required
                    placeholder="johndoe"
                />

                <Input
                    label="Full Name"
                    name="fullName"
                    value={formData.fullName}
                    onChange={handleChange}
                    required
                    placeholder="John Doe"
                />

                <Input
                    label="Email"
                    name="email"
                    type="email"
                    value={formData.email}
                    onChange={handleChange}
                    placeholder="john@example.com"
                />

                <Input
                    label="Password"
                    name="password"
                    type="password"
                    value={formData.password}
                    onChange={handleChange}
                    required={!user}
                    placeholder={user ? 'Leave blank to keep current' : 'Enter password'}
                />

                <div className="grid grid-cols-2 gap-4">
                    <div>
                        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                            Role
                        </label>
                        <select
                            name="role"
                            value={formData.role}
                            onChange={handleChange}
                            className="block w-full rounded-md border-gray-300 shadow-sm focus:border-primary-500 focus:ring-primary-500 sm:text-sm dark:bg-gray-700 dark:border-gray-600 dark:text-white"
                        >
                            <option value="EMPLOYEE">Employee</option>
                            <option value="ADMIN">Admin</option>
                        </select>
                    </div>

                    <div>
                        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                            Departemen
                        </label>
                        <select
                            name="department"
                            value={formData.department}
                            onChange={handleChange}
                            className="block w-full rounded-md border-gray-300 shadow-sm focus:border-primary-500 focus:ring-primary-500 sm:text-sm dark:bg-gray-700 dark:border-gray-600 dark:text-white"
                        >
                            <option value="BAR">Bar</option>
                            <option value="KITCHEN">Kitchen</option>
                        </select>
                    </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                    <div>
                        <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                            Shift Cadangan (Backup)
                        </label>
                        <select
                            name="shiftId"
                            value={formData.shiftId}
                            onChange={handleChange}
                            className="block w-full rounded-md border-gray-300 shadow-sm focus:border-primary-500 focus:ring-primary-500 sm:text-sm dark:bg-gray-700 dark:border-gray-600 dark:text-white"
                        >
                            <option value="">Pilih Shift</option>
                            {shifts.map((shift) => (
                                <option key={shift.id} value={shift.id}>
                                    {shift.name} ({shift.startTime} - {shift.endTime})
                                </option>
                            ))}
                        </select>
                        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                            Digunakan jika belum ada jadwal bulanan.
                        </p>
                    </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                    <div>
                        <Input
                            label="Employee ID"
                            name="employeeId"
                            value={formData.employeeId}
                            onChange={handleChange}
                            placeholder={suggestedId || 'EMP0001'}
                        />
                        {!user && suggestedId && (
                            <p className="mt-1 text-xs text-green-500 dark:text-green-400">
                                ✓ ID berikutnya: <strong>{suggestedId}</strong>
                            </p>
                        )}
                        {existingIds.length > 0 && (
                            <p className="mt-0.5 text-xs text-gray-400 dark:text-gray-500">
                                Sudah terpakai: {existingIds.slice(-5).join(', ')}
                            </p>
                        )}
                    </div>

                    {formData.employmentType !== 'PART_TIME' && (
                        <Input
                            label="Hourly Rate (Gaji/Jam)"
                            name="hourlyRate"
                            type="number"
                            value={formData.hourlyRate}
                            onChange={handleChange}
                            placeholder="0"
                        />
                    )}
                </div>

                <div>
                    <label htmlFor="employmentType" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                        Status Kerja
                    </label>
                    <select
                        id="employmentType"
                        name="employmentType"
                        value={formData.employmentType}
                        onChange={handleChange}
                        className="block w-full rounded-md border-gray-300 shadow-sm focus:border-primary-500 focus:ring-primary-500 sm:text-sm dark:bg-gray-700 dark:border-gray-600 dark:text-white"
                    >
                        <option value="FULL_TIME">Full Time</option>
                        <option value="PART_TIME">Part Time</option>
                    </select>
                </div>

                {formData.employmentType === 'PART_TIME' && (
                    <div className="rounded-lg border border-teal-200 dark:border-teal-800 p-4 space-y-4">
                        <Input
                            label="Gaji Bulanan (Rp)"
                            name="monthlySalary"
                            type="number"
                            min="1"
                            value={formData.monthlySalary}
                            onChange={handleChange}
                            required
                            placeholder="1000000"
                        />
                        <div className="grid grid-cols-2 gap-4">
                            <Input
                                label="Potongan Telat (Rp/kejadian)"
                                name="latePenaltyFlat"
                                type="number"
                                min="0"
                                value={formData.latePenaltyFlat}
                                onChange={handleChange}
                                required
                            />
                            <Input
                                label="Potongan Lebih Libur (Rp/hari)"
                                name="excessOffPenalty"
                                type="number"
                                min="0"
                                value={formData.excessOffPenalty}
                                onChange={handleChange}
                                required
                            />
                            <Input
                                label="Kontrak Mulai"
                                name="contractStart"
                                type="date"
                                value={formData.contractStart}
                                onChange={handleChange}
                                required
                            />
                            <Input
                                label="Kontrak Selesai"
                                name="contractEnd"
                                type="date"
                                min={formData.contractStart}
                                value={formData.contractEnd}
                                onChange={handleChange}
                            />
                        </div>
                        <p className="text-xs text-gray-500 dark:text-gray-400">
                            Jatah libur 4 kali sebulan. Saat memperpanjang, ubah Kontrak Selesai saja supaya
                            gaji bulan lalu tetap terhitung. Part time tidak perlu masuk roster rotasi; isi
                            jadwalnya di Jadwal Lengkap → Ubah Shift Pegawai.
                        </p>
                    </div>
                )}

                <div className="flex justify-end gap-2 mt-6">
                    <Button type="button" variant="outline" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button type="submit" variant="primary" loading={loading}>
                        Save
                    </Button>
                </div>
            </form>
        </Modal>
    );
};

export default UserModal;
