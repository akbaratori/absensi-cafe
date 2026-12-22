-- Riwayat edit (JSON before/after) sering melebihi 191 karakter sehingga gagal
-- tersimpan. Hanya memperlebar kolom; isi yang sudah ada tidak berubah.
ALTER TABLE `audit_logs` MODIFY `details` TEXT NULL;
