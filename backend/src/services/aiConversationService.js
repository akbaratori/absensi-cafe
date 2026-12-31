const prisma = require('../utils/database');
const { AppError } = require('../utils/AppError');
const attendanceAssistantService = require('./attendanceAssistantService');
const scheduleService = require('./scheduleService');
const rotationService = require('./rotationService');
const auditService = require('./auditService');
const scheduleTools = require('./scheduleAssistantTools');

/**
 * Riwayat chat Tanya AI. Setiap percakapan milik satu admin: semua query
 * WAJIB menyaring `userId`, supaya admin lain tidak bisa membacanya lewat id.
 */

const MAX_CONVERSATIONS = 50;
const MAX_CONTEXT_MESSAGES = 10;
const MAX_CONTEXT_CHARS = 4000;
const MAX_TITLE_LENGTH = 80;

const notFound = () => new AppError('Percakapan tidak ditemukan.', 404, 'CONVERSATION_NOT_FOUND');

const makeTitle = (question) => {
  const text = question.replace(/\s+/g, ' ').trim();
  return text.length > MAX_TITLE_LENGTH ? `${text.slice(0, MAX_TITLE_LENGTH - 1)}…` : text;
};

const parseSources = (json) => {
  try {
    return json ? JSON.parse(json) : [];
  } catch {
    return [];
  }
};

async function list(userId) {
  return prisma.aiConversation.findMany({
    where: { userId },
    select: { id: true, title: true, updatedAt: true },
    orderBy: { updatedAt: 'desc' },
    take: MAX_CONVERSATIONS,
  });
}

async function get(userId, id) {
  const conversation = await prisma.aiConversation.findFirst({
    where: { id, userId },
    select: {
      id: true,
      title: true,
      messages: {
        select: { role: true, content: true, sources: true, createdAt: true },
        orderBy: { id: 'asc' },
      },
    },
  });
  if (!conversation) throw notFound();
  return {
    ...conversation,
    messages: conversation.messages.map((m) => ({ ...m, sources: parseSources(m.sources) })),
  };
}

async function remove(userId, id) {
  // Relasi Cascade: Prisma ikut menghapus pesannya.
  const { count } = await prisma.aiConversation.deleteMany({ where: { id, userId } });
  if (count === 0) throw notFound();
}

async function loadContext(userId, id) {
  const conversation = await prisma.aiConversation.findFirst({
    where: { id, userId },
    select: {
      messages: {
        select: { role: true, content: true },
        orderBy: { id: 'desc' },
        take: MAX_CONTEXT_MESSAGES,
      },
    },
  });
  if (!conversation) throw notFound();
  return conversation.messages
    .reverse()
    .map(({ role, content }) => ({ role, content: content.slice(0, MAX_CONTEXT_CHARS) }));
}

async function save(userId, id, question, { answer, sources }) {
  const messages = {
    create: [
      { role: 'user', content: question },
      { role: 'assistant', content: answer, sources: JSON.stringify(sources) },
    ],
  };
  if (id) {
    await prisma.aiConversation.update({ where: { id }, data: { updatedAt: new Date(), messages } });
    return id;
  }
  const created = await prisma.aiConversation.create({
    data: { userId, title: makeTitle(question), messages },
    select: { id: true },
  });
  return created.id;
}

/**
 * Tanya AI lalu simpan. Pertanyaan yang gagal dijawab tidak disimpan.
 * @returns {Promise<{answer: String, sources: Array, conversationId: Number|null, saved: Boolean}>}
 */
async function ask(userId, question, conversationId = null) {
  const history = conversationId ? await loadContext(userId, conversationId) : [];
  const result = await attendanceAssistantService.ask(question, history);
  try {
    const id = await save(userId, conversationId, question, result);
    return { ...result, conversationId: id, saved: true };
  } catch (err) {
    // Jawaban sudah jadi (dan sudah dibayar): tetap tampilkan walau gagal simpan.
    console.error('[TanyaAI] Gagal menyimpan riwayat:', err.message);
    return { ...result, conversationId, saved: false };
  }
}

/*
 * Usulan perubahan jadwal. Usulan dibuat model (scheduleAssistantTools) dan disimpan di `sources` pesan
 * jawaban. Yang diterapkan selalu salinan di database itu, bukan data dari
 * browser, dan hanya oleh admin pemilik percakapan.
 */

const proposalNotFound = () => new AppError('Usulan tidak ditemukan.', 404, 'PROPOSAL_NOT_FOUND');

const STATUS_MESSAGES = {
  applying: 'Usulan ini sedang diterapkan. Tunggu sebentar lalu muat ulang percakapan.',
  applied: 'Usulan ini sudah diterapkan.',
  partial: 'Usulan ini sudah diterapkan sebagian. Ubah sisanya lewat halaman Jadwal atau minta usulan baru.',
  cancelled: 'Usulan ini sudah dibatalkan. Minta AI menyusun usulan baru bila masih perlu.',
};

async function findProposal(userId, conversationId, proposalId) {
  const conversation = await prisma.aiConversation.findFirst({
    where: { id: conversationId, userId },
    select: { id: true },
  });
  if (!conversation) throw notFound();

  const message = await prisma.aiMessage.findFirst({
    where: { conversationId, role: 'assistant', sources: { contains: proposalId } },
    select: { id: true, sources: true },
  });
  const sources = parseSources(message?.sources);
  const index = sources.findIndex((s) => s.type === 'schedule_change' && s.id === proposalId);
  if (!message || index === -1) throw proposalNotFound();
  return { message, sources, index, proposal: sources[index] };
}

/**
 * Ganti isi usulan, hanya bila pesannya belum diubah permintaan lain sejak
 * dibaca. Mencegah usulan yang sama diterapkan dua kali (klik ganda, dua tab).
 */
async function writeProposal({ message, sources, index }, patch, { expectRaw = message.sources } = {}) {
  const next = sources.map((s, i) => (i === index ? { ...s, ...patch } : s));
  const raw = JSON.stringify(next);
  const { count } = await prisma.aiMessage.updateMany({
    where: { id: message.id, sources: expectRaw },
    data: { sources: raw },
  });
  if (count === 0) {
    throw new AppError('Usulan ini sedang atau sudah diproses. Muat ulang percakapan.', 409, 'PROPOSAL_BUSY');
  }
  return { raw, proposal: next[index] };
}

const assertPending = (proposal) => {
  if (proposal.status !== 'pending') {
    throw new AppError(STATUS_MESSAGES[proposal.status] || 'Usulan ini tidak bisa diproses lagi.', 409, 'PROPOSAL_CLOSED');
  }
};

const slotMatches = (current, expected) => {
  if (!expected) return !current;
  if (!current) return false;
  if (expected.kitchenStation !== undefined && !current.isOffDay
    && (current.kitchenStation || null) !== expected.kitchenStation) return false;
  if (expected.isOffDay) return Boolean(current.isOffDay);
  return !current.isOffDay && current.shiftId === expected.shiftId;
};

/**
 * Terapkan usulan perubahan jadwal.
 * @returns {Promise<Object>} usulan dengan status terbaru
 */
async function applyProposal(userId, conversationId, proposalId) {
  const found = await findProposal(userId, conversationId, proposalId);
  const { proposal } = found;
  assertPending(proposal);
  const changes = proposal.changes || [];

  // Data bisa berubah sejak usulan dibuat: shift dihapus, pegawai dinonaktifkan,
  // atau admin lain sudah mengedit jadwalnya. Semua dicek sebelum menulis.
  const [shiftsById, users, current] = await Promise.all([
    scheduleTools.loadShifts(),
    prisma.user.findMany({
      where: { id: { in: [...new Set(changes.map((c) => c.userId))] } },
      select: { id: true, isActive: true },
    }),
    scheduleTools.loadCurrentSchedules(changes.map((c) => c.userId), changes.map((c) => c.tanggal)),
  ]);
  const activeIds = new Set(users.filter((u) => u.isActive !== false).map((u) => u.id));

  const problems = [];
  for (const c of changes) {
    const now = current.get(`${c.userId}|${c.tanggal}`) || null;
    if (!activeIds.has(c.userId)) {
      problems.push(`${c.nama} sudah tidak aktif`);
    } else if (!c.sesudah.isOffDay && !shiftsById.has(c.sesudah.shiftId)) {
      problems.push(`shift untuk ${c.nama} tanggal ${c.tanggal} sudah tidak ada`);
    } else if (!slotMatches(now, c.sebelum)) {
      problems.push(`jadwal ${c.nama} tanggal ${c.tanggal} sudah berubah menjadi "${scheduleTools.describeSlot(now, shiftsById)}${c.sesudah.kitchenStation !== undefined && now?.kitchenStation ? ` · ${now.kitchenStation}` : ''}"`);
    }
  }
  if (problems.length) {
    const shown = problems.slice(0, 5).join('; ');
    const more = problems.length > 5 ? `; dan ${problems.length - 5} lainnya` : '';
    throw new AppError(
      `Usulan tidak diterapkan karena datanya sudah berubah: ${shown}${more}. Minta AI menyusun usulan baru.`,
      409,
      'PROPOSAL_STALE',
    );
  }

  const claimed = await writeProposal(found, { status: 'applying' });

  const payload = changes.map((c) => {
    const now = current.get(`${c.userId}|${c.tanggal}`) || null;
    return {
      userId: c.userId,
      date: c.tanggal,
      shiftId: c.sesudah.isOffDay ? null : c.sesudah.shiftId,
      isOffDay: c.sesudah.isOffDay,
      // Yang tidak diusulkan dipertahankan: jobdesk dan departemen sementara.
      kitchenStation: c.sesudah.kitchenStation !== undefined
        ? c.sesudah.kitchenStation
        : (!c.sesudah.isOffDay && now && !now.isOffDay ? now.kitchenStation : null),
      temporaryDepartment: now?.temporaryDepartment ?? null,
    };
  });

  let result;
  try {
    result = await scheduleService.bulkUpsertSingleSchedules(payload);
  } catch (err) {
    await writeProposal(found, { status: 'pending' }, { expectRaw: claimed.raw }).catch(() => {});
    throw err;
  }

  const failedKey = new Set(result.failed.map((f) => `${f.userId}|${f.date}`));
  const savedCells = payload.filter((p) => !failedKey.has(`${p.userId}|${p.date}`));
  if (changes.some((c) => c.sesudah.kitchenStation !== undefined)) {
    await rotationService.syncKitchenJobdeskLogs(savedCells);
  }
  await auditService.logScheduleBulkChange(
    userId,
    savedCells,
    { via: 'TANYA_AI', conversationId, proposalId },
  );

  const failed = result.failed.map((f) => ({
    ...f,
    nama: changes.find((c) => c.userId === f.userId && c.tanggal === f.date)?.nama,
  }));
  const status = result.saved === 0 ? 'pending' : (failed.length ? 'partial' : 'applied');
  const patch = {
    status,
    failed,
    ...(result.saved > 0 ? { appliedAt: new Date().toISOString(), appliedBy: userId, saved: result.saved } : {}),
  };
  const { proposal: updated } = await writeProposal(found, patch, { expectRaw: claimed.raw });
  if (result.saved === 0) {
    throw new AppError('Tidak ada perubahan jadwal yang berhasil disimpan. Coba lagi.', 500, 'PROPOSAL_APPLY_FAILED');
  }
  return updated;
}

async function cancelProposal(userId, conversationId, proposalId) {
  const found = await findProposal(userId, conversationId, proposalId);
  assertPending(found.proposal);
  const { proposal } = await writeProposal(found, { status: 'cancelled', cancelledAt: new Date().toISOString() });
  return proposal;
}

module.exports = { list, get, remove, ask, applyProposal, cancelProposal };
