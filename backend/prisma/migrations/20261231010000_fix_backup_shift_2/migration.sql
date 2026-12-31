-- Koreksi data: backup Shift 2 dari halaman Rotasi dulu tersimpan sebagai
-- Shift 1 (diperbaiki di df2ed99). Barisnya dikenali dari catatan yang ditulis
-- otomatis oleh jendela itu.
--
-- Hanya backup hari ini (WITA) dan seterusnya. Riwayat dan data absensi tidak
-- disentuh. Aman bila dijalankan ulang.
UPDATE `backup_assignments`
SET `shift_number` = 2
WHERE `notes` = 'Backup shift 2'
  AND `shift_number` = 1
  AND `date` >= DATE(DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR));
