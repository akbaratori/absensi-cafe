-- attendance.notes ditumpuk oleh aplikasi: catatan absen masuk, info shift,
-- info telat, lalu klasifikasi absen pulang. Totalnya bisa lebih dari 191
-- karakter sehingga absen pulang ditolak ("value too long ... Column: notes").
-- Perbesar ke TEXT, sesuai schema.prisma.
ALTER TABLE `attendance` MODIFY COLUMN `notes` TEXT NULL;
