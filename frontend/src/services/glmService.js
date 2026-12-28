import api from './api';

/**
 * AI Service
 * Handles all AI-powered features via OpenRouter (backend)
 */

/**
 * Chat with AI assistant
 * @param {string} message - User message
 * @param {Array} history - Chat history
 * @returns {Promise<Object>} - AI response
 */
export const chatWithAI = async (message, history = []) => {
  const response = await api.post('/glm/chat', {
    message,
    history,
  });
  return response.data;
};

/**
 * Tanya jawab data absensi (admin). Angka pada `sources` langsung dari database.
 * @param {string} message
 * @param {number|null} conversationId - null = percakapan baru
 * @returns {Promise<{answer: string, sources: Array, conversationId: number|null, saved: boolean}>}
 */
export const askAttendance = async (message, conversationId = null) => {
  const response = await api.post('/glm/attendance-chat', { message, conversationId });
  return response.data.data;
};

/** Riwayat chat Tanya AI milik admin yang login. */
export const listConversations = async () => (await api.get('/glm/conversations')).data.data;
export const getConversation = async (id) => (await api.get(`/glm/conversations/${id}`)).data.data;
export const deleteConversation = async (id) => { await api.delete(`/glm/conversations/${id}`); };

/**
 * Terapkan / batalkan usulan perubahan jadwal dari Tanya AI. Server memakai
 * salinan usulan di riwayat chat, jadi cukup kirim id-nya.
 * @returns {Promise<Object>} usulan dengan status terbaru
 */
export const applyProposal = async (conversationId, proposalId) => (
  (await api.post(`/glm/conversations/${conversationId}/proposals/${proposalId}/apply`)).data.data
);
export const cancelProposal = async (conversationId, proposalId) => (
  (await api.post(`/glm/conversations/${conversationId}/proposals/${proposalId}/cancel`)).data.data
);

/**
 * Analyze attendance data using AI
 * @param {Object} attendanceData - Attendance data to analyze
 * @returns {Promise<Object>} - Analysis results
 */
export const analyzeAttendance = async (attendanceData) => {
  const response = await api.post('/glm/analyze', {
    attendanceData,
  });
  return response.data;
};

/**
 * Generate AI-powered report
 * @param {Object} reportData - Data for the report
 * @param {string} reportType - Type of report (daily, weekly, monthly)
 * @returns {Promise<Object>} - Generated report
 */
export const generateReport = async (reportData, reportType = 'monthly') => {
  const response = await api.post('/glm/report', {
    reportData,
    reportType,
  });
  return response.data;
};

/**
 * Check AI health status
 * @returns {Promise<Object>} - Health status
 */
export const checkHealth = async () => {
  const response = await api.get('/glm/health');
  return response.data;
};

export default {
  chatWithAI,
  askAttendance,
  analyzeAttendance,
  generateReport,
  checkHealth,
};
