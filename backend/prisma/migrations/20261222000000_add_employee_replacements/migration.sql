-- Catatan penggantian pegawai per posisi: mulai `start_date`, slot rotasi milik
-- `old_user_id` dikerjakan `new_user_id`. `end_date` NULL = permanen.
--
-- ADITIF: hanya menambah tabel. Dibaca generateWeek supaya generate ulang tidak
-- mengembalikan jadwal ke pegawai lama maupun menimpa riwayat sebelum start_date.
--
-- Tanpa FOREIGN KEY: schema memakai relationMode = "prisma".
CREATE TABLE IF NOT EXISTS `employee_replacements` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `position_id` INTEGER NOT NULL,
    `old_user_id` INTEGER NOT NULL,
    `new_user_id` INTEGER NOT NULL,
    `start_date` DATE NOT NULL,
    `end_date` DATE NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `employee_replacements_position_id_start_date_idx`(`position_id`, `start_date`),
    INDEX `employee_replacements_old_user_id_idx`(`old_user_id`),
    INDEX `employee_replacements_new_user_id_idx`(`new_user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
