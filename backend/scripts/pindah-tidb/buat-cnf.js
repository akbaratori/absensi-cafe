// Ubah DATABASE_URL (mysql://user:pass@host:port/db?...) jadi file opsi mysql client.
// Password tidak pernah dicetak; host/user/password didaftarkan sebagai mask di log GitHub Actions.
// Pakai: node buat-cnf.js <NAMA_ENV> <file-keluaran.cnf> <ssl-mode> [ssl-ca]
const fs = require('fs');

const [envName, outFile, sslMode, sslCa] = process.argv.slice(2);
const raw = (process.env[envName] || '').trim();
if (!raw) {
  console.error(`Secret ${envName} kosong atau belum diisi.`);
  process.exit(1);
}

let url;
try {
  url = new URL(raw);
} catch {
  console.error(`Secret ${envName} bukan URL yang valid (harus mysql://user:pass@host:port/namadb).`);
  process.exit(1);
}
if (url.protocol !== 'mysql:') {
  console.error(`Secret ${envName} harus diawali mysql://`);
  process.exit(1);
}

const user = decodeURIComponent(url.username);
const password = decodeURIComponent(url.password);
const host = url.hostname;
const port = url.port || '3306';
const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
if (!database) {
  console.error(`Secret ${envName} tidak punya nama database di akhir URL.`);
  process.exit(1);
}
if (['sys', 'mysql', 'information_schema', 'performance_schema'].includes(database.toLowerCase())) {
  console.error(`Secret ${envName} menunjuk database sistem "${database}". Pakai database sendiri, misalnya absensi.`);
  process.exit(1);
}

if (process.env.GITHUB_ACTIONS) {
  for (const v of [user, password, host, raw]) {
    if (v) console.log(`::add-mask::${v}`);
  }
}

const q = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const lines = [
  '[client]',
  `host=${q(host)}`,
  `port=${port}`,
  `user=${q(user)}`,
  `password=${q(password)}`,
  `ssl-mode=${sslMode}`,
];
if (sslCa) lines.push(`ssl-ca=${q(sslCa)}`);

fs.writeFileSync(outFile, lines.join('\n') + '\n', { mode: 0o600 });
fs.writeFileSync(`${outFile}.db`, database, { mode: 0o600 });
fs.writeFileSync(`${outFile}.host`, `${host}:${port}`, { mode: 0o600 });
