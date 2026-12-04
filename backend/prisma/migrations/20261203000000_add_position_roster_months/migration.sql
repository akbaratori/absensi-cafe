-- Snapshot roster per bulan ('YYYY-MM') untuk perencanaan bulan depan secara
-- terpisah dari roster bulan berjalan.
--
-- Table ini ADITIF saja: menulis data di sini TIDAK menyentuh position_rosters,
-- rotation_states, weekly_schedules, user_schedules, maupun attendance.
-- Generate untuk sebuah bulan memakai snapshot bulan itu BILA ada; bulan tanpa
-- snapshot tetap memakai position_rosters live (perilaku lama tidak berubah).
--
-- Kolom `month` disimpan sebagai VARCHAR(191) (panjang default String Prisma di
-- MySQL) supaya `prisma migrate diff` tidak melaporkan drift terhadap schema.
CREATE TABLE IF NOT EXISTS `position_roster_months` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `position_id` INTEGER NOT NULL,
    `month` VARCHAR(191) NOT NULL,
    `user_id` INTEGER NOT NULL,
    `order_index` INTEGER NOT NULL,
    `shift_number` INTEGER NOT NULL DEFAULT 1,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `position_roster_months_position_id_month_user_id_key`(`position_id`, `month`, `user_id`),
    UNIQUE INDEX `position_roster_months_position_id_month_order_index_key`(`position_id`, `month`, `order_index`),
    INDEX `position_roster_months_position_id_month_idx`(`position_id`, `month`),
    INDEX `position_roster_months_user_id_idx`(`user_id`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;