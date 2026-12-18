-- Samakan tipe kolom dengan schema.prisma.
--
-- Migration init membuat foto absensi sebagai VARCHAR(191), padahal schema
-- memakai @db.LongText. Database yang dibangun dari migrations saja (mis. TiDB
-- baru) jadi menolak foto: "value too long for column clock_in_photo".
--
-- Migration 20260903000000_expand_rejection_note juga tidak pernah mengubah
-- rejection_note di shift_swaps dan off_day_requests, karena dua ALTER-nya
-- tertulis di dalam baris komentar.
--
-- LONGTEXT adalah tipe teks terbesar, dan TEXT sesuai schema, jadi di database
-- yang kolomnya sudah benar perintah ini tidak mengubah apa pun.
ALTER TABLE `attendance` MODIFY COLUMN `clock_in_photo` LONGTEXT NULL;
ALTER TABLE `attendance` MODIFY COLUMN `clock_out_photo` LONGTEXT NULL;
ALTER TABLE `shift_swaps` MODIFY COLUMN `rejection_note` TEXT NULL;
ALTER TABLE `off_day_requests` MODIFY COLUMN `rejection_note` TEXT NULL;
