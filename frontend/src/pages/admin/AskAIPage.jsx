import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Database, RotateCcw, Send, Sparkles } from 'lucide-react';
import Card from '../../components/shared/Card';
import Button from '../../components/shared/Button';
import { askAttendance } from '../../services/glmService';

const SUGGESTIONS = [
  'Rekap absen bulan ini: jumlah masuk, terlambat, dan tidak hadir',
  'Siapa yang paling sering terlambat bulan ini?',
  'Bandingkan keterlambatan bulan ini dengan bulan lalu',
  'Siapa saja yang masuk hari ini dan jam berapa?',
];

// Batas yang sama dengan attendanceChatSchema di backend.
const MAX_MESSAGE = 1000;
const MAX_HISTORY = 10;
const MAX_HISTORY_CHARS = 4000;

const num = (v) => Number(v || 0).toLocaleString('id-ID', { maximumFractionDigits: 1 });

const formatDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('id-ID', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
});
const formatPeriod = ({ start, end }) => (start === end ? formatDate(start) : `${formatDate(start)} – ${formatDate(end)}`);

const RECAP_COLUMNS = [
  ['hariMasuk', 'Hari masuk'],
  ['tepatWaktu', 'Tepat waktu'],
  ['terlambat', 'Terlambat'],
  ['menitTerlambat', 'Menit terlambat'],
  ['setengahHari', '½ hari'],
  ['tidakHadir', 'Tidak hadir'],
  ['hariCuti', 'Cuti'],
  ['jamKerja', 'Jam kerja'],
];

const DETAIL_COLUMNS = ['Tanggal', 'Nama', 'Masuk', 'Pulang', 'Status', 'Menit terlambat'];

const TH = 'px-3 py-2 font-medium whitespace-nowrap';
const TD = 'px-3 py-2 whitespace-nowrap tabular-nums';

const RecapTable = ({ source }) => (
  <table className="w-full text-sm">
    <thead className="sticky top-0 bg-gray-50 dark:bg-gray-700 text-gray-600 dark:text-gray-300">
      <tr>
        <th className={`${TH} text-left`}>Pegawai</th>
        {RECAP_COLUMNS.map(([key, label]) => <th key={key} className={`${TH} text-right`}>{label}</th>)}
      </tr>
    </thead>
    <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
      <tr className="font-semibold text-gray-900 dark:text-white">
        <td className={TD}>Total</td>
        {RECAP_COLUMNS.map(([key]) => <td key={key} className={`${TD} text-right`}>{num(source.total[key])}</td>)}
      </tr>
      {source.employees.map((e, i) => (
        <tr key={i} className="text-gray-700 dark:text-gray-300">
          <td className={TD}>{e.nama}</td>
          {RECAP_COLUMNS.map(([key]) => <td key={key} className={`${TD} text-right`}>{num(e[key])}</td>)}
        </tr>
      ))}
    </tbody>
  </table>
);

const DetailTable = ({ source }) => (
  <table className="w-full text-sm">
    <thead className="sticky top-0 bg-gray-50 dark:bg-gray-700 text-gray-600 dark:text-gray-300">
      <tr>{DETAIL_COLUMNS.map((label) => <th key={label} className={`${TH} text-left`}>{label}</th>)}</tr>
    </thead>
    <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
      {source.records.map((r, i) => (
        <tr key={i}>
          <td className={TD}>{formatDate(r.tanggal)}</td>
          <td className={TD}>{r.nama}</td>
          <td className={TD}>{r.masuk}</td>
          <td className={TD}>{r.pulang || '-'}</td>
          <td className={TD}>{r.status}</td>
          <td className={TD}>{r.menitTerlambat ? num(r.menitTerlambat) : '-'}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

const SourceTable = ({ source }) => {
  const isRecap = source.type === 'recap';
  const truncated = !isRecap && source.totalRecords > source.records.length;
  return (
    <details open className="mt-3 border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
      <summary className="cursor-pointer px-3 py-2 text-sm text-gray-700 dark:text-gray-300">
        <Database className="inline w-4 h-4 mr-2" />
        {isRecap ? 'Rekap' : 'Detail absensi'} {formatPeriod(source.period)}
        {source.filter ? `, ${source.filter}` : ''}
        {truncated ? ` (${num(source.records.length)} terbaru dari ${num(source.totalRecords)})` : ''}
      </summary>
      <div className="max-h-80 overflow-auto border-t border-gray-200 dark:border-gray-700">
        {isRecap ? <RecapTable source={source} /> : <DetailTable source={source} />}
      </div>
    </details>
  );
};

// Model kadang tetap memakai **tebal** walau diminta teks biasa.
const AnswerText = ({ text }) => (
  <p className="whitespace-pre-wrap leading-relaxed text-gray-800 dark:text-gray-200">
    {text.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part))}
  </p>
);

const AskAIPage = () => {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const endRef = useRef(null);

  useEffect(() => {
    if (messages.length || error) endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages, loading, error]);

  const ask = async (text) => {
    const question = text.trim();
    if (!question || loading) return;

    const history = messages
      .slice(-MAX_HISTORY)
      .map(({ role, content }) => ({ role, content: content.slice(0, MAX_HISTORY_CHARS) }));

    setInput('');
    setError(null);
    setMessages((prev) => [...prev, { role: 'user', content: question }]);
    setLoading(true);
    try {
      const { answer, sources } = await askAttendance(question, history);
      setMessages((prev) => [...prev, { role: 'assistant', content: answer, sources }]);
    } catch (err) {
      // Pertanyaan dikembalikan ke kolom input supaya tidak perlu diketik ulang.
      setMessages((prev) => prev.slice(0, -1));
      setInput(question);
      setError(err.response?.data?.error?.message || 'Tidak bisa menghubungi server. Periksa koneksi lalu coba lagi.');
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    ask(input);
  };

  const reset = () => {
    setMessages([]);
    setError(null);
  };

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Tanya AI</h1>
          <p className="text-gray-600 dark:text-gray-400 mt-1">
            Tanyakan data absensi dengan bahasa sehari-hari. Angka di tabel diambil langsung dari database, sama dengan{' '}
            <Link to="/admin/attendance-recap" className="text-primary-600 dark:text-primary-400 underline">Rekap Absensi</Link>.
          </p>
        </div>
        {messages.length > 0 && (
          <Button variant="secondary" size="sm" onClick={reset} disabled={loading}>
            <RotateCcw className="w-4 h-4" /> Mulai baru
          </Button>
        )}
      </div>

      <Card className="p-4 sm:p-6">
        <div className="space-y-5" aria-live="polite">
          {messages.length === 0 && !loading && (
            <div>
              <p className="text-sm text-gray-600 dark:text-gray-400 mb-3">Contoh pertanyaan:</p>
              <div className="flex flex-wrap gap-2">
                {SUGGESTIONS.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => ask(s)}
                    className="text-left text-sm px-3 py-2 rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:border-primary-500 hover:bg-primary-50 dark:hover:bg-primary-900/20 transition-colors"
                  >
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((m, i) => (m.role === 'user' ? (
            <div key={i} className="flex justify-end">
              <p className="max-w-[85%] whitespace-pre-wrap rounded-xl bg-primary-50 dark:bg-primary-900/30 px-4 py-2 text-gray-900 dark:text-gray-100">
                {m.content}
              </p>
            </div>
          ) : (
            <div key={i}>
              <AnswerText text={m.content} />
              {m.sources.map((s, j) => <SourceTable key={j} source={s} />)}
              {m.sources.length === 0 && (
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  Jawaban ini tidak mengambil data absensi. Jangan jadikan acuan angka.
                </p>
              )}
            </div>
          )))}

          {loading && (
            <p className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-400">
              <Sparkles className="w-4 h-4 animate-pulse" /> Membaca data absensi…
            </p>
          )}
          {error && (
            <p role="alert" className="flex items-start gap-2 text-sm text-red-600 dark:text-red-400">
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" /> {error}
            </p>
          )}
          <div ref={endRef} />
        </div>

        <form onSubmit={handleSubmit} className="mt-6 flex gap-2">
          <input
            className="input flex-1"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            maxLength={MAX_MESSAGE}
            placeholder="Contoh: rekap absen Desember ini"
            aria-label="Pertanyaan"
          />
          <Button type="submit" loading={loading} disabled={!input.trim()}>
            {!loading && <Send className="w-4 h-4" />} Kirim
          </Button>
        </form>
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
          Nama pegawai dan data kehadiran dikirim ke OpenRouter dan penyedia modelnya untuk dijawab. Gaji, foto, dan lokasi tidak dikirim.
        </p>
      </Card>
    </div>
  );
};

export default AskAIPage;
