-- Sumber record absensi: SELF (pegawai absen sendiri) | ADMIN (dicatat admin).
--
-- Kenapa perlu kolom sendiri, bukan menebak dari `clock_in_location`:
-- admin bisa mengedit record lewat PUT /admin/attendance/:id dan mengubah
-- lokasi, sehingga penanda "Manual oleh admin" hilang dan dashboard pegawai
-- kembali menawarkan tombol absen masuk. Karena `attendance` punya
-- @@unique([user_id, date]), percobaan absen itu berakhir 409
-- DUPLICATE_ATTENDANCE.
--
-- VARCHAR(191) = panjang default String Prisma di MySQL. Jangan dipersempit
-- supaya `prisma migrate diff` tidak melaporkan drift terhadap schema.prisma.
--
-- Aditif dan aman untuk data lama: DEFAULT 'SELF' membuat seluruh baris yang
-- sudah ada otomatis dianggap absen mandiri.
ALTER TABLE `attendance`
  ADD COLUMN `source` VARCHAR(191) NOT NULL DEFAULT 'SELF',
  ADD COLUMN `created_by_admin_id` INTEGER NULL;

CREATE INDEX `attendance_source_idx` ON `attendance`(`source`);
