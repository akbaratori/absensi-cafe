#!/usr/bin/env bash
# Salin data absensi dari database lama (Aiven MySQL) ke TiDB.
#
# Cara kerja (mode "salin"):
#   1. Cek dulu: sumber sudah menjalankan semua migration repo, ukuran data muat,
#      tidak ada baris > 5,5 MB (batas TiDB 6 MiB per baris), dan target masih kosong.
#   2. Bangun struktur tabel di target dengan `prisma migrate deploy` (sama seperti build Vercel).
#   3. Salin DATA saja (tanpa CREATE TABLE, tanpa _prisma_migrations) lewat mysqldump | mysql.
#   4. Bandingkan jumlah baris dan checksum tiap tabel sumber vs target.
#
# Mode "cek" hanya menjalankan langkah 1 dan tidak menulis apa pun ke mana pun.
# Sumber (Aiven) hanya dibaca, di semua mode.
#
# Variabel yang dibutuhkan:
#   SRC_CNF, DST_CNF   file opsi mysql dari buat-cnf.js (beserta file .db dan .host di sebelahnya)
#   MODE               cek | salin
#   DST_URL            DATABASE_URL target untuk prisma (hanya mode salin)
#   SCHEMA             path schema.prisma
#   MIGRATIONS_DIR     path folder prisma/migrations
#   PRISMA             perintah prisma (default: npx --yes prisma@5.7.0)

set -euo pipefail

MODE="${MODE:-cek}"
PRISMA="${PRISMA:-npx --yes prisma@5.7.0}"
MAX_ROW_BYTES=$((5 * 1024 * 1024 + 512 * 1024))   # 5,5 MB, sisakan ruang di bawah 6 MiB
MAX_TOTAL_MB=4096                                 # free tier TiDB Starter 5 GiB per instance

SRC_DB="$(cat "$SRC_CNF.db")"
DST_DB="$(cat "$DST_CNF.db")"

msrc() { mysql --defaults-extra-file="$SRC_CNF" --default-character-set=utf8mb4 --max-allowed-packet=64M --init-command="SET SESSION group_concat_max_len = 1048576" -N -B "$SRC_DB" "$@"; }
mdst() { mysql --defaults-extra-file="$DST_CNF" --default-character-set=utf8mb4 --max-allowed-packet=64M --init-command="SET SESSION group_concat_max_len = 1048576" -N -B "$@"; }
gagal() { echo "::error::$*"; echo "GAGAL: $*" >&2; exit 1; }
judul() { echo; echo "=== $* ==="; }

judul "Mode: $MODE"
if [[ "$MODE" != "cek" && "$MODE" != "salin" ]]; then gagal "MODE harus cek atau salin"; fi

if [[ "$(cat "$SRC_CNF.host")" == "$(cat "$DST_CNF.host")" ]]; then
  gagal "Sumber dan target menunjuk server yang sama. Periksa lagi secret-nya."
fi

judul "Tes koneksi"
msrc -e "SELECT 1" >/dev/null || gagal "Tidak bisa konek ke database sumber (Aiven)."
echo "Sumber (Aiven): tersambung, versi $(msrc -e 'SELECT VERSION()')"
mdst -e "SELECT 1" >/dev/null || gagal "Tidak bisa konek ke database target (TiDB)."
echo "Target (TiDB): tersambung, versi $(mdst -e 'SELECT VERSION()')"

judul "Migration di sumber vs repo"
REPO_MIG="$(find "$MIGRATIONS_DIR" -mindepth 1 -maxdepth 1 -type d -printf '%f\n' | sort)"
SRC_MIG="$(msrc -e "SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name")"
SRC_UNFINISHED="$(msrc -e "SELECT COUNT(*) FROM _prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL")"
if [[ "$SRC_UNFINISHED" != "0" ]]; then gagal "Ada migration yang belum selesai di sumber."; fi
if [[ "$(echo "$SRC_MIG" | sort -u)" != "$REPO_MIG" ]]; then
  echo "Hanya di repo:";   comm -23 <(echo "$REPO_MIG") <(echo "$SRC_MIG" | sort -u) || true
  echo "Hanya di sumber:"; comm -13 <(echo "$REPO_MIG") <(echo "$SRC_MIG" | sort -u) || true
  gagal "Daftar migration sumber tidak sama dengan repo. Deploy main dulu ke produksi sebelum pindah."
fi
echo "Cocok: $(echo "$REPO_MIG" | wc -l) migration."

mapfile -t TABLES < <(msrc -e "SELECT table_name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations' ORDER BY table_name")
[[ ${#TABLES[@]} -gt 0 ]] || gagal "Tidak ada tabel di sumber."
echo "Tabel yang akan disalin: ${#TABLES[@]}"

# Ekspresi panjang total satu baris per tabel (jumlah panjang semua kolom).
row_len_expr() {
  msrc -e "SELECT GROUP_CONCAT(CONCAT('COALESCE(LENGTH(\`', column_name, '\`),0)') SEPARATOR '+') FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = '$1'"
}

judul "Ukuran data dan baris terbesar per tabel"
BIG_FOUND=0
TOTAL_BYTES=0
for t in "${TABLES[@]}"; do
  expr="$(row_len_expr "$t")"
  read -r max sum <<<"$(msrc -e "SELECT COALESCE(MAX($expr), 0), COALESCE(SUM($expr), 0) FROM \`$t\`")"
  TOTAL_BYTES=$((TOTAL_BYTES + sum))
  over="$(msrc -e "SELECT COUNT(*) FROM \`$t\` WHERE ($expr) > $MAX_ROW_BYTES")"
  printf '%-32s terbesar %8s KB  di atas batas: %s\n' "$t" "$((max / 1024))" "$over"
  if [[ "$over" != "0" ]]; then
    BIG_FOUND=1
    if msrc -e "SHOW COLUMNS FROM \`$t\` LIKE 'id'" | grep -q .; then
      echo "  id baris yang terlalu besar: $(msrc -e "SELECT GROUP_CONCAT(id ORDER BY id) FROM (SELECT id FROM \`$t\` WHERE ($expr) > $MAX_ROW_BYTES ORDER BY id LIMIT 20) x")"
    fi
  fi
done
TOTAL_MB=$(( (TOTAL_BYTES + 1048575) / 1048576 ))
echo "Total isi data: ${TOTAL_MB} MB (batas aman ${MAX_TOTAL_MB} MB; indeks menambah sedikit lagi)"
(( TOTAL_MB <= MAX_TOTAL_MB )) || gagal "Data terlalu besar untuk free tier TiDB Starter (5 GiB)."
[[ $BIG_FOUND == 0 ]] || gagal "Ada baris lebih dari 5,5 MB. TiDB menolak baris di atas 6 MiB. Foto di baris itu perlu dikecilkan dulu."

judul "Keadaan target"
DST_EXISTS="$(mdst -e "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name = '$DST_DB'")"
if [[ "$DST_EXISTS" == "0" ]]; then
  echo "Database target belum ada (akan dibuat di mode salin)."
else
  for t in "${TABLES[@]}"; do
    has="$(mdst "$DST_DB" -e "SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '$t'")"
    if [[ "$has" != "0" ]]; then
      n="$(mdst "$DST_DB" -e "SELECT COUNT(*) FROM \`$t\`")"
      [[ "$n" == "0" ]] || gagal "Target sudah berisi data (tabel $t: $n baris). Kosongkan dulu database target (DROP DATABASE lalu CREATE DATABASE)."
    fi
  done
  echo "Database target ada dan masih kosong."
fi

if [[ "$MODE" == "cek" ]]; then
  judul "Selesai (mode cek, tidak ada yang ditulis)"
  exit 0
fi

judul "Bangun struktur tabel di target (prisma migrate deploy)"
mdst -e "CREATE DATABASE IF NOT EXISTS \`$DST_DB\`"
[[ -n "${DST_URL:-}" ]] || gagal "DST_URL kosong."
DATABASE_URL="$DST_URL" $PRISMA migrate deploy --schema="$SCHEMA"

judul "Cocokkan kolom sumber vs target"
for t in "${TABLES[@]}"; do
  src_cols="$(msrc -e "SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = '$t' ORDER BY column_name")"
  dst_cols="$(mdst "$DST_DB" -e "SELECT column_name FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = '$t' ORDER BY column_name")"
  [[ -n "$dst_cols" ]] || gagal "Tabel $t ada di sumber tapi tidak ada di target."
  missing="$(comm -23 <(echo "$src_cols") <(echo "$dst_cols"))"
  [[ -z "$missing" ]] || gagal "Tabel $t punya kolom di sumber yang tidak ada di target: $(echo $missing)"
done
echo "Semua kolom sumber ada di target."

judul "Salin data"
{
  echo "SET FOREIGN_KEY_CHECKS=0;"
  mysqldump --defaults-extra-file="$SRC_CNF" \
    --default-character-set=utf8mb4 \
    --single-transaction --no-create-info --skip-triggers --complete-insert \
    --no-tablespaces --set-gtid-purged=OFF --column-statistics=0 \
    --compact --net-buffer-length=1048576 --max-allowed-packet=64M \
    "$SRC_DB" "${TABLES[@]}"
  echo "SET FOREIGN_KEY_CHECKS=1;"
} | mysql --defaults-extra-file="$DST_CNF" --default-character-set=utf8mb4 --max-allowed-packet=64M "$DST_DB"
echo "Data tersalin."

judul "Verifikasi jumlah baris dan checksum"
SELISIH=0
printf '%-32s %10s %10s  %s\n' "tabel" "aiven" "tidb" "hasil"
for t in "${TABLES[@]}"; do
  cols="$(msrc -e "SELECT GROUP_CONCAT(CONCAT('\`', column_name, '\`') ORDER BY column_name SEPARATOR ',') FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = '$t' AND data_type NOT IN ('float','double')")"
  q="SELECT CONCAT(COUNT(*), ' ', COALESCE(SUM(CRC32(CONCAT_WS('|', $cols))), 0)) FROM \`$t\`"
  read -r n_src c_src <<<"$(msrc -e "$q")"
  read -r n_dst c_dst <<<"$(mdst "$DST_DB" -e "$q")"
  hasil="cocok"
  if [[ "$n_src" != "$n_dst" ]]; then hasil="JUMLAH BEDA"; SELISIH=1
  elif [[ "$c_src" != "$c_dst" ]]; then hasil="ISI BEDA"; SELISIH=1; fi
  printf '%-32s %10s %10s  %s\n' "$t" "$n_src" "$n_dst" "$hasil"
done
[[ $SELISIH == 0 ]] || gagal "Ada tabel yang tidak sama. Jangan ganti DATABASE_URL produksi."

if [[ "${TARGET_KIND:-}" == "preview" ]]; then
  judul "Amankan salinan preview"
  # Salinan preview berisi token WhatsApp dan langganan notifikasi karyawan asli.
  # Matikan supaya tes absen di preview tidak mengirim pesan ke grup atau HP karyawan.
  mdst "$DST_DB" -e "DELETE FROM system_config WHERE \`key\` IN ('waToken', 'waGroupTarget')"
  mdst "$DST_DB" -e "INSERT INTO system_config (\`key\`, \`value\`, updated_at) VALUES ('waSendOnClockIn', 'false', NOW(3)) ON DUPLICATE KEY UPDATE \`value\` = 'false'"
  mdst "$DST_DB" -e "DELETE FROM push_subscriptions"
  echo "Kirim WhatsApp dan notifikasi push dimatikan di database preview."
fi

judul "Selesai: semua tabel cocok"
