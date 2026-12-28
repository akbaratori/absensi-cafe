-- Pegawai part time: gaji bulanan tetap, denda telat flat, potongan bila tidak
-- masuk melebihi 4 kali sebulan, dan masa kontrak.
--
-- ADITIF: semua pegawai lama otomatis FULL_TIME sehingga perhitungannya tidak
-- berubah.
ALTER TABLE `users`
    ADD COLUMN `employment_type` VARCHAR(191) NOT NULL DEFAULT 'FULL_TIME',
    ADD COLUMN `monthly_salary` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `late_penalty_flat` INTEGER NOT NULL DEFAULT 5000,
    ADD COLUMN `excess_off_penalty` INTEGER NOT NULL DEFAULT 10000,
    ADD COLUMN `contract_start` DATE NULL,
    ADD COLUMN `contract_end` DATE NULL;
