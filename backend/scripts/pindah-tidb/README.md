# Rencana pindah database produksi: Aiven → TiDB

Semua langkah bisa dari HP (browser), kecuali kalau disebut lain.
**Jangan pernah menempel DATABASE_URL atau password di chat.** URL hanya diisi di
TiDB Cloud, Vercel, dan GitHub Secrets.

## Cara yang dipilih

Struktur tabel di TiDB dibangun dari migration repo (`prisma migrate deploy`), lalu
**hanya data** yang disalin dari Aiven. Alasannya:

- Struktur ini sudah teruji di cluster preview TiDB hari ini (setelah perbaikan kolom
  foto dan `notes`), jadi tidak ada kejutan tipe kolom.
- Kalau Aiven ternyata punya kolom yang pernah diubah manual, penyalinan berhenti
  dengan pesan jelas, bukan diam-diam salah.
- `_prisma_migrations` di TiDB terisi sendiri oleh migrate deploy, jadi build Vercel
  berikutnya langsung "No pending migrations".

Penyalinan jalan di **GitHub Actions** (workflow "Pindah database ke TiDB"), jadi tidak
perlu komputer. Aiven hanya dibaca. Workflow menolak jalan kalau target sudah berisi
data, kalau ada baris lebih dari 5,5 MB (TiDB menolak baris di atas 6 MiB), atau kalau
migration di Aiven tidak sama dengan repo. Setelah menyalin, jumlah baris dan checksum
tiap tabel dibandingkan. Repo ini publik, jadi skrip tidak mencetak isi data atau
kredensial dan tidak mengunggah file dump.

## A. Persiapan (sekali)

1. **Cek region fungsi Vercel**: Vercel → project → Settings → Functions → Function Region.
   Database sebaiknya satu region dengan fungsi, karena tiap request menjalankan
   beberapa query. Paling cepat untuk pengguna di Makassar: Vercel Singapore (sin1) +
   TiDB Singapore.
2. **Buat cluster TiDB produksi baru** (jangan pakai cluster preview): TiDB Cloud →
   Create → Starter, nama `absensi-prod`, region AWS Singapore kalau ada (kalau tidak,
   samakan dengan region Vercel), spending limit $0.
3. Di **SQL Editor** cluster itu, jalankan: `CREATE DATABASE absensi;`
4. **Connect → Prisma → Generate Password**. Pastikan URL berakhir `/absensi?sslaccept=strict`.
5. **Isi GitHub Secrets** (github.com di browser, mode desktop → repo → Settings →
   Secrets and variables → Actions → New repository secret):
   - `AIVEN_DATABASE_URL`: DATABASE_URL produksi yang sekarang (dari Vercel, atau dari
     konsol Aiven dengan user yang sama + `?sslaccept=strict`)
   - `TIDB_PREVIEW_DATABASE_URL`: URL cluster `absensi-preview` (sama dengan Vercel Preview)
   - `TIDB_PROD_DATABASE_URL`: URL cluster `absensi-prod` dari langkah 4
6. Merge PR yang berisi workflow ini (workflow baru bisa dipicu setelah ada di `main`).

## B. Latihan di preview (wajib sebelum produksi)

7. SQL Editor cluster **preview**: jalankan `DROP DATABASE absensi;`, lalu (Run terpisah)
   `CREATE DATABASE absensi;`. Data tes preview hilang, tidak apa-apa.
8. GitHub → Actions → **Pindah database ke TiDB** → Run workflow: target `preview`,
   mode `cek`. Semua langkah harus hijau. Kalau Aiven menolak koneksi dari GitHub,
   cek IP allowlist di konsol Aiven.
9. Jalankan lagi: target `preview`, mode `salin`. Di akhir log semua tabel harus `cocok`.
   Untuk target preview, workflow otomatis mematikan kirim WhatsApp dan notifikasi push
   di salinan, supaya tes tidak mengirim pesan ke grup atau HP karyawan.
10. Buka link preview Vercel (misalnya dari PR mana pun) dan tes dengan akun asli:
    login admin dan karyawan, riwayat absensi lama dan fotonya muncul, halaman admin
    (karyawan, jadwal, rekap, pengaturan lokasi), lalu absen masuk dan pulang di kafe
    (radius dan koordinat ikut tersalin, jadi absen di luar kafe akan ditolak, itu tanda bagus).
11. Setelah puas, kosongkan lagi database preview (langkah 7) supaya data asli (foto,
    hash password) tidak tinggal di preview.

## C. Hari pindah (saat kafe tutup)

**Waktu: mulai pukul 00.05 WITA**, sekitar 30 menit. Alasannya: kafe tutup 23.00,
absen pulang paling cepat 20.00 sehingga semua absen pulang sudah masuk sebelum tengah
malam, dan cron laporan harian 23.55 WITA sudah selesai jalan di Aiven. Pilih malam
sebelum hari yang tidak terlalu sibuk, supaya ada waktu cek dan (kalau perlu) balik ke
Aiven sebelum kafe buka.

12. Kabari staf: jangan buka aplikasi absensi sampai diberi tahu.
13. Actions → Run workflow: target `produksi`, mode `cek`. Harus hijau.
14. Run workflow: target `produksi`, mode `salin`, konfirmasi `PINDAH`. Semua tabel `cocok`.
    Mulai saat ini, apa pun yang masuk ke Aiven tidak ikut pindah, makanya staf tidak
    boleh absen dulu.
15. Vercel → Settings → Environment Variables → `DATABASE_URL` (Production saja) →
    ganti dengan URL `absensi-prod`. (Kalau mau pindah region fungsi ke Singapore,
    lakukan sekarang juga.)
16. Vercel → Deployments → deployment produksi terbaru → Redeploy. Log build harus
    menunjukkan "No pending migrations to apply".
17. Cek aplikasi live: login admin, riwayat absensi lama dan foto ada, pengaturan lokasi
    sama, jadwal hari ini ada. Kalau bisa, satu orang tes absen masuk di kafe.
18. Kabari staf aplikasi bisa dipakai lagi.

## D. Kalau ada masalah (rollback)

- Aiven **tidak diubah sama sekali**. Untuk kembali: ganti `DATABASE_URL` Production di
  Vercel ke URL Aiven lagi (URL-nya selalu ada di konsol Aiven), lalu Redeploy.
- Absen yang masuk ke TiDB setelah pindah tidak ada di Aiven. Jadi putuskan balik atau
  tidak **sebelum shift pertama** kalau bisa.
- Biarkan Aiven jalan minimal 2 minggu setelah pindah sukses, baru dimatikan.

## E. Setelah sukses

- Hapus secret `AIVEN_DATABASE_URL` dan `TIDB_PROD_DATABASE_URL` dari GitHub.
- Pantau pemakaian Request Units di dasbor TiDB minggu pertama. Kuota gratis 50 juta RU
  per bulan dan 5 GiB per cluster; dengan spending limit $0, kalau kuota habis cluster
  diperlambat, bukan ditagih. Foto base64 yang sering dibuka paling banyak makan kuota.

## Untuk pengembang

Skrip: `pindah.sh` (logika) dan `buat-cnf.js` (ubah DATABASE_URL jadi file opsi mysql,
password tidak muncul di command line atau log). Sudah diuji MySQL 8 → MySQL 8 lokal
dengan foto base64 ±2,7 MB per kolom, karakter khusus, dan emoji.
