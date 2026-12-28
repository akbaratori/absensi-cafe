const prisma = require('../utils/database');
const { AppError } = require('../utils/AppError');
const attendanceAssistantService = require('./attendanceAssistantService');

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

module.exports = { list, get, remove, ask };
