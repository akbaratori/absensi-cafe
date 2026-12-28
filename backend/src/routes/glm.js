const express = require('express');
const router = express.Router();
const glmController = require('../controllers/glmController');
const { body } = require('express-validator');
const { authenticate } = require('../middleware/auth');
const { authorize } = require('../middleware/auth');
const { aiLimiter } = require('../middleware/rateLimiter');
const { validate, attendanceChatSchema } = require('../utils/validator');

/**
 * @route   POST /api/v1/glm/chat
 * @desc    Chat with AI assistant
 * @access  Private (Admin only)
 */
router.post(
  '/chat',
  authenticate,
  authorize('ADMIN'),
  aiLimiter,
  [
    body('message')
      .trim()
      .notEmpty()
      .withMessage('Message is required')
      .isLength({ min: 1, max: 1000 })
      .withMessage('Message must be between 1 and 1000 characters'),
  ],
  glmController.chat
);

/**
 * @route   POST /api/v1/glm/attendance-chat
 * @desc    Tanya jawab data absensi seluruh pegawai
 * @access  Private (Admin only)
 */
router.post(
  '/attendance-chat',
  authenticate,
  authorize('ADMIN'),
  aiLimiter,
  validate(attendanceChatSchema),
  glmController.attendanceChat
);

/**
 * Riwayat chat Tanya AI, hanya milik admin yang login.
 * @access  Private (Admin only)
 */
router.get('/conversations', authenticate, authorize('ADMIN'), glmController.listConversations);
router.get('/conversations/:id', authenticate, authorize('ADMIN'), glmController.getConversation);
router.delete('/conversations/:id', authenticate, authorize('ADMIN'), glmController.deleteConversation);

/**
 * Terapkan / batalkan usulan perubahan jadwal dari Tanya AI.
 * Isi perubahannya diambil dari riwayat chat di server, bukan dari body.
 */
router.post('/conversations/:id/proposals/:proposalId/apply', authenticate, authorize('ADMIN'), glmController.applyProposal);
router.post('/conversations/:id/proposals/:proposalId/cancel', authenticate, authorize('ADMIN'), glmController.cancelProposal);

/**
 * @route   POST /api/v1/glm/analyze
 * @desc    Analyze attendance patterns using AI
 * @access  Private (Admin only)
 */
router.post(
  '/analyze',
  authenticate,
  authorize(['admin']),
  [
    body('attendanceData')
      .notEmpty()
      .withMessage('Attendance data is required')
      .isObject()
      .withMessage('Attendance data must be an object'),
  ],
  glmController.analyze
);

/**
 * @route   POST /api/v1/glm/report
 * @desc    Generate attendance report using AI
 * @access  Private (Admin only)
 */
router.post(
  '/report',
  authenticate,
  authorize(['admin']),
  [
    body('reportData')
      .notEmpty()
      .withMessage('Report data is required')
      .isObject()
      .withMessage('Report data must be an object'),
    body('reportType')
      .optional()
      .isIn(['daily', 'weekly', 'monthly'])
      .withMessage('Report type must be daily, weekly, or monthly'),
  ],
  glmController.generateReport
);

/**
 * @route   GET /api/v1/glm/health
 * @desc    Check OpenRouter health
 * @access  Private (Admin only)
 */
router.get('/health', authenticate, authorize('ADMIN'), aiLimiter, glmController.healthCheck);

module.exports = router;
