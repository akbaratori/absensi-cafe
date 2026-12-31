import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ArrowRight, CalendarClock, CalendarDays, Check, Database, History, Plus, Send, Sparkles, Trash2, UserPlus, X } from 'lucide-react';
import toast from 'react-hot-toast';
import Card from '../../components/shared/Card';
import Button from '../../components/shared/Button';
import UserModal from './UserModal';
import GenerateScheduleCard from '../../components/admin/GenerateScheduleCard';
import {
  applyProposal, askAttendance, cancelProposal, deleteConversation, getConversation, listConversations,
} from '../../services/glmService';

const SUGGESTIONS = [
  'Rekap absen bulan ini: jumlah masuk, terlambat, dan tidak hadir',
  'Siapa yang paling sering terlambat bulan ini?',
  'Siapa saja yang masuk hari ini dan jam berapa?',
  'Jadwal semua pegawai besok',
  'Siapa saja yang libur minggu ini?',
  'Tambah pegawai baru',
  'Buatkan jadwal bulan depan',
  'Bagikan jobdesk Dapur untuk minggu depan',
];

// Batas yang sama dengan attendanceChatSchema di backend.
const MAX_MESSAGE = 1000;

const num = (v) => Number(v || 0).toLocaleString('id-ID', { maximumFractionDigits: 1 });

const formatDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('id-ID', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
});
const formatDateTime = (iso) => new Date(iso).toLocaleString('id-ID', {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
});
const errorMessage = (err) => err.response?.data?.error?.message || 'Tidak bisa menghubungi server. Periksa koneksi lalu coba lagi.';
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

const ScheduleTable = ({ source }) => (
  <table className="w-full text-sm">
    <thead className="sticky top-0 bg-gray-50 dark:bg-gray-700 text-gray-600 dark:text-gray-300">
      <tr>{['Tanggal', 'Pegawai', 'Departemen', 'Jadwal', 'Jobdesk'].map((label) => <th key={label} className={`${TH} text-left`}>{label}</th>)}</tr>
    </thead>
    <tbody className="divide-y divide-gray-100 dark:divide-gray-700 text-gray-700 dark:text-gray-300">
      {source.rows.map((r, i) => (
        <tr key={i}>
          <td className={TD}>{r.hari}, {formatDate(r.tanggal)}</td>
          <td className={TD}>{r.nama}</td>
          <td className={TD}>{r.departemen}</td>
          <td className={TD}>{r.jadwal}</td>
          <td className={TD}>{r.jobdesk || '-'}</td>
        </tr>
      ))}
    </tbody>
  </table>
);

const PROPOSAL_STATUS = {
  applying: 'Sedang diterapkan…',
  cancelled: 'Dibatalkan. Jadwal tidak diubah.',
};

/**
 * Usulan perubahan jadwal dari AI. Jadwal baru tersimpan hanya lewat tombol
 * Terapkan di sini; server memeriksa ulang bahwa jadwalnya belum berubah.
 */
const ProposalCard = ({ proposal, conversationId, onChange, onStale }) => {
  const [working, setWorking] = useState(null); // 'apply' | 'cancel'
  const count = proposal.changes.length;
  const pending = proposal.status === 'pending';

  const run = async (action) => {
    if (!conversationId) return;
    setWorking(action);
    try {
      const updated = action === 'apply'
        ? await applyProposal(conversationId, proposal.id)
        : await cancelProposal(conversationId, proposal.id);
      onChange(updated);
      if (action === 'apply') {
        if (updated.status === 'applied') toast.success(`${num(updated.saved)} perubahan jadwal disimpan.`);
        else toast.error(`${num(updated.saved)} perubahan disimpan, ${num(updated.failed.length)} gagal.`);
      }
    } catch (err) {
      toast.error(errorMessage(err));
      // Status di layar sudah usang (diproses di tab lain): ambil yang terbaru.
      if (['PROPOSAL_CLOSED', 'PROPOSAL_BUSY'].includes(err.response?.data?.error?.code)) onStale();
    } finally {
      setWorking(null);
    }
  };

  return (
    <div className="mt-3 border border-primary-200 dark:border-primary-800 rounded-lg overflow-hidden">
      <p className="flex items-center gap-2 px-3 py-2 text-sm font-medium text-gray-900 dark:text-white bg-primary-50 dark:bg-primary-900/20">
        <CalendarClock className="w-4 h-4" /> Usulan perubahan jadwal ({num(count)})
      </p>
      {/* Daftar, bukan tabel: kolom "menjadi" harus selalu terlihat, juga di HP. */}
      <ul className="max-h-80 overflow-y-auto border-t border-primary-200 dark:border-primary-800 divide-y divide-gray-100 dark:divide-gray-700 text-sm">
        {proposal.changes.map((c) => (
          <li key={`${c.userId}-${c.tanggal}`} className="px-3 py-2">
            <p className="text-gray-900 dark:text-white">
              <span className="font-medium">{c.nama}</span>
              <span className="text-gray-600 dark:text-gray-400">, {c.hari} {formatDate(c.tanggal)}</span>
            </p>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-gray-600 dark:text-gray-400">
              <span>{c.sebelumLabel}</span>
              <ArrowRight className="w-4 h-4 flex-shrink-0" aria-label="menjadi" />
              <span className="font-medium text-gray-900 dark:text-white">{c.sesudahLabel}</span>
            </p>
          </li>
        ))}
      </ul>
      <div className="px-3 py-3 border-t border-primary-200 dark:border-primary-800 space-y-2 text-sm">
        {proposal.unchanged?.length > 0 && (
          <p className="text-gray-600 dark:text-gray-400">
            Sudah sesuai, tidak diubah: {proposal.unchanged.map((u) => `${u.nama} (${formatDate(u.tanggal)})`).join(', ')}.
          </p>
        )}
        {proposal.skipped?.length > 0 && (
          <p className="text-gray-600 dark:text-gray-400">
            Dilewati karena tidak masuk: {proposal.skipped.map((u) => `${u.nama} (${formatDate(u.tanggal)})`).join(', ')}.
          </p>
        )}
        {pending && proposal.warnings?.map((w) => (
          <p key={w} className="flex items-start gap-2 text-amber-700 dark:text-amber-400">
            <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" /> {w}
          </p>
        ))}
        {pending && conversationId && (
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={() => run('apply')} loading={working === 'apply'} disabled={Boolean(working)} className="min-h-[44px]">
              {working !== 'apply' && <Check className="w-4 h-4" />} Terapkan {num(count)} perubahan
            </Button>
            <Button variant="secondary" onClick={() => run('cancel')} loading={working === 'cancel'} disabled={Boolean(working)} className="min-h-[44px]">
              {working !== 'cancel' && <X className="w-4 h-4" />} Batalkan
            </Button>
            <span className="text-xs text-gray-500 dark:text-gray-400">Jadwal baru tersimpan setelah Anda menekan Terapkan.</span>
          </div>
        )}
        {pending && !conversationId && (
          <p className="text-gray-600 dark:text-gray-400">Usulan ini tidak tersimpan, jadi tidak bisa diterapkan. Kirim ulang permintaannya.</p>
        )}
        {proposal.failed?.length > 0 && (
          <p role="alert" className="text-red-600 dark:text-red-400">
            Gagal disimpan: {proposal.failed.map((f) => `${f.nama || `#${f.userId}`} (${formatDate(f.date)})`).join(', ')}.
          </p>
        )}
        {['applied', 'partial'].includes(proposal.status) && (
          <p className="flex items-center gap-1 text-green-700 dark:text-green-400">
            <Check className="w-4 h-4" /> {num(proposal.saved)} perubahan disimpan {formatDateTime(proposal.appliedAt)}.{' '}
            <Link to="/admin/full-schedule" className="underline">Buka Jadwal Lengkap</Link>
          </p>
        )}
        {PROPOSAL_STATUS[proposal.status] && <p className="text-gray-600 dark:text-gray-400">{PROPOSAL_STATUS[proposal.status]}</p>}
      </div>
    </div>
  );
};

const SourceTable = ({ source }) => {
  if (source.type === 'schedule') {
    const truncated = source.totalRows > source.rows.length;
    return (
      <details open className="mt-3 border border-gray-200 dark:border-gray-700 rounded-lg overflow-hidden">
        <summary className="cursor-pointer px-3 py-2 text-sm text-gray-700 dark:text-gray-300">
          <CalendarDays className="inline w-4 h-4 mr-2" />
          Jadwal {formatPeriod(source.period)}
          {source.filter ? `, ${source.filter}` : ''}
          {truncated ? ` (${num(source.rows.length)} dari ${num(source.totalRows)} baris)` : ''}
        </summary>
        <div className="max-h-80 overflow-auto border-t border-gray-200 dark:border-gray-700">
          {source.rows.length ? <ScheduleTable source={source} /> : (
            <p className="px-3 py-2 text-sm text-gray-500 dark:text-gray-400">Belum ada jadwal tersimpan di periode ini.</p>
          )}
        </div>
      </details>
    );
  }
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

const DRAFT_LABELS = { BAR: 'Bar', KITCHEN: 'Kitchen', FULL_TIME: 'Full Time', PART_TIME: 'Part Time' };

// AI hanya menyiapkan draf; akun dibuat saat admin menyimpan form pengguna.
const UserDraftCard = ({ source: { draft, warnings } }) => {
  const [open, setOpen] = useState(false);
  const [created, setCreated] = useState(false);
  const rows = [
    ['Nama', draft.fullName],
    ['Username', draft.username],
    ['Departemen', DRAFT_LABELS[draft.department]],
    ['Status kerja', DRAFT_LABELS[draft.employmentType]],
    ['Kontrak mulai', draft.contractStart && formatDate(draft.contractStart)],
    ['Kontrak selesai', draft.contractEnd && formatDate(draft.contractEnd)],
  ].filter(([, value]) => value);

  return (
    <div className="mt-3 border border-gray-200 dark:border-gray-700 rounded-lg p-4 text-sm">
      <p className="font-medium text-gray-900 dark:text-white">
        <UserPlus className="inline w-4 h-4 mr-2" />Draf pegawai baru
      </p>
      <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
        {rows.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-gray-500 dark:text-gray-400">{label}</dt>
            <dd className="break-words text-gray-900 dark:text-gray-100">{value}</dd>
          </div>
        ))}
      </dl>
      {warnings.map((w) => (
        <p key={w} className="mt-3 flex items-start gap-2 text-amber-700 dark:text-amber-400">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" /> {w}
        </p>
      ))}
      {created ? (
        <p className="mt-3 text-green-700 dark:text-green-400">
          Akun sudah dibuat. Lihat di <Link to="/admin/users" className="underline">Users</Link>.
        </p>
      ) : (
        <>
          <p className="mt-3 text-gray-600 dark:text-gray-400">
            Akun belum dibuat. Isi password dan gaji di form, lalu simpan.
          </p>
          <Button size="sm" className="mt-3" onClick={() => setOpen(true)}>Periksa &amp; simpan</Button>
        </>
      )}
      {open && (
        <UserModal isOpen draft={draft} onClose={() => setOpen(false)} onSuccess={() => setCreated(true)} />
      )}
    </div>
  );
};

// Model kadang tetap memakai **tebal** walau diminta teks biasa.
const AnswerText = ({ text }) => (
  <p className="whitespace-pre-wrap leading-relaxed text-gray-800 dark:text-gray-200">
    {text.split(/\*\*(.+?)\*\*/g).map((part, i) => (i % 2 ? <strong key={i}>{part}</strong> : part))}
  </p>
);

const HistoryList = ({ conversations, activeId, disabled, onOpen, onDelete, onRetry, failed }) => {
  if (failed) {
    return (
      <p className="p-4 text-sm text-gray-600 dark:text-gray-400">
        Riwayat gagal dimuat.{' '}
        <button type="button" onClick={onRetry} className="text-primary-600 dark:text-primary-400 underline">Coba lagi</button>
      </p>
    );
  }
  if (!conversations) return <p className="p-4 text-sm text-gray-500 dark:text-gray-400">Memuat…</p>;
  if (conversations.length === 0) {
    return <p className="p-4 text-sm text-gray-500 dark:text-gray-400">Belum ada riwayat. Pertanyaan Anda akan tersimpan di sini.</p>;
  }
  return (
    <ul className="max-h-72 lg:max-h-[32rem] overflow-y-auto p-2 space-y-1">
      {conversations.map((c) => (
        <li
          key={c.id}
          className={`flex items-center rounded-lg ${c.id === activeId ? 'bg-primary-50 dark:bg-primary-900/30' : 'hover:bg-gray-100 dark:hover:bg-gray-700'}`}
        >
          <button
            type="button"
            onClick={() => onOpen(c.id)}
            disabled={disabled}
            aria-current={c.id === activeId ? 'true' : undefined}
            className="flex-1 min-w-0 text-left px-3 py-2 disabled:opacity-60"
          >
            <span className="block truncate text-sm text-gray-900 dark:text-gray-100" title={c.title}>{c.title}</span>
            <span className="block text-xs text-gray-500 dark:text-gray-400">{formatDateTime(c.updatedAt)}</span>
          </button>
          <button
            type="button"
            onClick={() => onDelete(c)}
            disabled={disabled}
            aria-label={`Hapus percakapan ${c.title}`}
            className="p-3 text-gray-400 hover:text-red-600 dark:hover:text-red-400 disabled:opacity-60"
          >
            <Trash2 className="w-4 h-4" />
          </button>
        </li>
      ))}
    </ul>
  );
};

const AskAIPage = () => {
  // Percakapan aktif disimpan di URL supaya tetap terbuka setelah halaman dimuat ulang.
  const [searchParams, setSearchParams] = useSearchParams();
  const activeId = Number(searchParams.get('c')) || null;

  const [conversations, setConversations] = useState(null);
  const [historyFailed, setHistoryFailed] = useState(false);
  const [showHistory, setShowHistory] = useState(false); // hanya berpengaruh di layar kecil
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false); // menunggu jawaban AI
  const [opening, setOpening] = useState(false); // membuka percakapan lama
  const [error, setError] = useState(null);
  const endRef = useRef(null);
  // Id yang isinya sudah tampil; mencegah memuat ulang percakapan yang baru dibuat.
  const loadedId = useRef(null);
  const busy = loading || opening;

  const loadHistory = useCallback(async () => {
    setHistoryFailed(false);
    try {
      setConversations(await listConversations());
    } catch {
      setHistoryFailed(true);
    }
  }, []);

  useEffect(() => { loadHistory(); }, [loadHistory]);

  useEffect(() => {
    if (activeId === loadedId.current) return undefined;
    loadedId.current = activeId;
    setError(null);
    setMessages([]);
    if (!activeId) {
      setOpening(false);
      return undefined;
    }

    let cancelled = false;
    setOpening(true);
    getConversation(activeId)
      .then((c) => { if (!cancelled) setMessages(c.messages); })
      .catch((err) => {
        if (cancelled) return;
        loadedId.current = null;
        setSearchParams({}, { replace: true });
        toast.error(errorMessage(err));
      })
      .finally(() => { if (!cancelled) setOpening(false); });
    return () => {
      cancelled = true;
      // StrictMode menjalankan efek dua kali: izinkan pemuatan berikutnya.
      loadedId.current = undefined;
    };
  }, [activeId, setSearchParams]);

  useEffect(() => {
    if (messages.length || error) endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages, loading, error]);

  const ask = async (text) => {
    const question = text.trim();
    if (!question || busy) return;

    // Tombol Back bisa mengganti percakapan selagi menunggu; jawaban yang datang
    // belakangan tidak boleh masuk ke percakapan lain (tetap ada di riwayat).
    const startedIn = loadedId.current;
    const stillHere = () => loadedId.current === startedIn;

    setInput('');
    setError(null);
    setMessages((prev) => [...prev, { role: 'user', content: question }]);
    setLoading(true);
    try {
      const { answer, sources, conversationId, saved } = await askAttendance(question, activeId);
      if (!stillHere()) {
        loadHistory();
        return;
      }
      setMessages((prev) => [...prev, { role: 'assistant', content: answer, sources }]);
      if (saved) {
        loadedId.current = conversationId;
        if (conversationId !== activeId) setSearchParams({ c: String(conversationId) }, { replace: true });
        loadHistory();
      } else {
        toast.error('Jawaban ini tidak tersimpan di riwayat.');
      }
    } catch (err) {
      if (!stillHere()) return;
      // Pertanyaan dikembalikan ke kolom input supaya tidak perlu diketik ulang.
      setMessages((prev) => prev.slice(0, -1));
      setInput(question);
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  // Status usulan berubah (diterapkan/dibatalkan): ganti di pesan yang memuatnya.
  const updateProposal = (updated) => {
    setMessages((prev) => prev.map((m) => (m.sources?.some((s) => s.id === updated.id)
      ? { ...m, sources: m.sources.map((s) => (s.id === updated.id ? updated : s)) }
      : m)));
  };

  const reloadConversation = async () => {
    if (!activeId) return;
    try {
      const c = await getConversation(activeId);
      if (loadedId.current === activeId) setMessages(c.messages);
    } catch {
      // Pesan error utama sudah tampil lewat toast.
    }
  };

  const handleSubmit = (e) => {
    e.preventDefault();
    ask(input);
  };

  const openConversation = (id) => {
    setShowHistory(false);
    if (id !== activeId) setSearchParams({ c: String(id) });
  };

  const startNew = () => {
    setShowHistory(false);
    setMessages([]);
    setError(null);
    loadedId.current = null;
    setSearchParams({});
  };

  const handleDelete = async (conversation) => {
    if (!window.confirm(`Hapus percakapan "${conversation.title}"? Tindakan ini tidak bisa dibatalkan.`)) return;
    try {
      await deleteConversation(conversation.id);
      setConversations((prev) => prev?.filter((c) => c.id !== conversation.id) ?? prev);
      if (conversation.id === activeId) startNew();
      toast.success('Percakapan dihapus.');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">Tanya AI</h1>
          <p className="text-gray-600 dark:text-gray-400 mt-1">
            Tanyakan absensi dan jadwal dengan bahasa sehari-hari, atau minta jadwal, jobdesk, dan pegawai baru disiapkan. Angka di tabel diambil langsung dari database, sama dengan{' '}
            <Link to="/admin/attendance-recap" className="text-primary-600 dark:text-primary-400 underline">Rekap Absensi</Link>.
          </p>
        </div>
        <Button variant="secondary" size="sm" onClick={startNew} disabled={busy || messages.length === 0} className="whitespace-nowrap">
          <Plus className="w-4 h-4" /> Chat baru
        </Button>
      </div>

      <div className="grid gap-4 lg:grid-cols-[17rem_minmax(0,1fr)] items-start">
      <Card>
        <button
          type="button"
          onClick={() => setShowHistory((v) => !v)}
          aria-expanded={showHistory}
          className="lg:hidden w-full flex items-center gap-2 px-4 py-3 text-sm font-medium text-gray-900 dark:text-white"
        >
          <History className="w-4 h-4" /> Riwayat chat {conversations ? `(${conversations.length})` : ''}
        </button>
        <h2 className="hidden lg:flex items-center gap-2 px-4 py-3 text-sm font-medium text-gray-900 dark:text-white">
          <History className="w-4 h-4" /> Riwayat chat
        </h2>
        <div className={`${showHistory ? 'block' : 'hidden'} lg:block border-t border-gray-200 dark:border-gray-700`}>
          <HistoryList
            conversations={conversations}
            activeId={activeId}
            disabled={busy}
            failed={historyFailed}
            onOpen={openConversation}
            onDelete={handleDelete}
            onRetry={loadHistory}
          />
        </div>
      </Card>

      <Card className="p-4 sm:p-6 min-w-0">
        <div className="space-y-5" aria-live="polite">
          {opening && <p className="text-sm text-gray-600 dark:text-gray-400">Membuka percakapan…</p>}
          {messages.length === 0 && !busy && (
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
              {m.sources.map((s, j) => {
                if (s.type === 'schedule_generate') return <GenerateScheduleCard key={j} plan={s} />;
                if (s.type === 'user_draft') return <UserDraftCard key={j} source={s} />;
                if (s.type === 'schedule_change') {
                  return (
                    <ProposalCard
                      key={s.id}
                      proposal={s}
                      conversationId={activeId}
                      onChange={(updated) => updateProposal(updated)}
                      onStale={reloadConversation}
                    />
                  );
                }
                return <SourceTable key={j} source={s} />;
              })}
              {m.sources.length === 0 && (
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
                  Jawaban ini tidak mengambil data dari database. Jangan jadikan acuan angka.
                </p>
              )}
            </div>
          )))}

          {loading && (
            <p className="flex items-center gap-2 text-sm text-gray-600 dark:text-gray-400">
              <Sparkles className="w-4 h-4 animate-pulse" /> Memproses…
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
            placeholder="Contoh: liburkan Budi hari Sabtu"
            aria-label="Pertanyaan"
          />
          <Button type="submit" loading={loading} disabled={opening || !input.trim()}>
            {!loading && <Send className="w-4 h-4" />} Kirim
          </Button>
        </form>
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
          Nama pegawai, data kehadiran, jadwal shift, dan jobdesk dikirim ke OpenRouter dan penyedia modelnya untuk dijawab. Gaji, foto, dan lokasi tidak dikirim.
          Semua yang Anda ketik di sini ikut terkirim, jadi jangan menulis password.
          Riwayat hanya bisa dilihat oleh Anda; tabel di dalamnya adalah data saat pertanyaan dijawab.
        </p>
      </Card>
      </div>
    </div>
  );
};

export default AskAIPage;
