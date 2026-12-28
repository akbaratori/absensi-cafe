const glmService = require('../services/glmService');
const aiConversationService = require('../services/aiConversationService');
const { AppError } = require('../utils/AppError');
const { asyncHandler, successResponse } = require('../utils/response');
const { validationResult } = require('express-validator');

/**
 * AI Controller (via OpenRouter)
 * Handles all AI endpoints
 */

/**
 * @route   POST /api/v1/glm/chat
 * @desc    Chat with AI assistant about attendance system
 * @access  Private (Admin)
 */
exports.chat = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          details: errors.array(),
        },
      });
    }

    const { message, history = [] } = req.body;

    const response = await glmService.chatbot(message, history);

    res.status(200).json({
      success: true,
      data: {
        response,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('Chat Error:', error);
    res.status(500).json({
      success: false,
      error: {
        code: 'CHAT_ERROR',
        message: error.message || 'Failed to process chat request',
      },
    });
  }
};

/**
 * @route   POST /api/v1/glm/attendance-chat
 * @desc    Tanya jawab data absensi (AI membaca data lewat fungsi baca-saja)
 * @access  Private (Admin)
 */
exports.attendanceChat = asyncHandler(async (req, res) => {
  const { message, conversationId } = req.body;
  const result = await aiConversationService.ask(req.user.id, message, conversationId);
  return successResponse(res, 200, result);
});

const parseConversationId = (req) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError('ID percakapan tidak valid.', 400, 'VALIDATION_ERROR');
  }
  return id;
};

/** GET /api/v1/glm/conversations — riwayat chat milik admin yang login */
exports.listConversations = asyncHandler(async (req, res) => (
  successResponse(res, 200, await aiConversationService.list(req.user.id))
));

/** GET /api/v1/glm/conversations/:id */
exports.getConversation = asyncHandler(async (req, res) => (
  successResponse(res, 200, await aiConversationService.get(req.user.id, parseConversationId(req)))
));

/** DELETE /api/v1/glm/conversations/:id */
exports.deleteConversation = asyncHandler(async (req, res) => {
  await aiConversationService.remove(req.user.id, parseConversationId(req));
  return successResponse(res, 200, null, 'Percakapan dihapus.');
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const parseProposalId = (req) => {
  if (!UUID_RE.test(String(req.params.proposalId || ''))) {
    throw new AppError('ID usulan tidak valid.', 400, 'VALIDATION_ERROR');
  }
  return req.params.proposalId.toLowerCase();
};

/** POST /api/v1/glm/conversations/:id/proposals/:proposalId/apply */
exports.applyProposal = asyncHandler(async (req, res) => {
  const proposal = await aiConversationService.applyProposal(req.user.id, parseConversationId(req), parseProposalId(req));
  const message = proposal.status === 'applied'
    ? `${proposal.saved} perubahan jadwal disimpan.`
    : `${proposal.saved} perubahan disimpan, ${proposal.failed.length} gagal.`;
  return successResponse(res, 200, proposal, message);
});

/** POST /api/v1/glm/conversations/:id/proposals/:proposalId/cancel */
exports.cancelProposal = asyncHandler(async (req, res) => (
  successResponse(
    res,
    200,
    await aiConversationService.cancelProposal(req.user.id, parseConversationId(req), parseProposalId(req)),
    'Usulan dibatalkan.',
  )
));

/**
 * @route   POST /api/v1/glm/analyze
 * @desc    Analyze attendance patterns using AI
 * @access  Private (Admin)
 */
exports.analyze = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          details: errors.array(),
        },
      });
    }

    const { attendanceData } = req.body;

    const analysis = await glmService.analyzeAttendance(attendanceData);

    res.status(200).json({
      success: true,
      data: {
        analysis,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('Analysis Error:', error);
    res.status(500).json({
      success: false,
      error: {
        code: 'ANALYSIS_ERROR',
        message: error.message || 'Failed to analyze attendance data',
      },
    });
  }
};

/**
 * @route   POST /api/v1/glm/report
 * @desc    Generate attendance report using AI
 * @access  Private (Admin)
 */
exports.generateReport = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          details: errors.array(),
        },
      });
    }

    const { reportData, reportType = 'monthly' } = req.body;

    const report = await glmService.generateReport(reportData, reportType);

    res.status(200).json({
      success: true,
      data: {
        report,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    console.error('Report Generation Error:', error);
    res.status(500).json({
      success: false,
      error: {
        code: 'REPORT_ERROR',
        message: error.message || 'Failed to generate report',
      },
    });
  }
};

/**
 * @route   GET /api/v1/glm/health
 * @desc    Check OpenRouter health status
 * @access  Private (Admin)
 */
exports.healthCheck = async (req, res) => {
  try {
    // Simple test call to OpenRouter
    await glmService.chat([
      { role: 'system', content: 'You are a helpful assistant.' },
      { role: 'user', content: 'Hello' },
    ], { temperature: 0.7, max_tokens: 10 });

    res.status(200).json({
      success: true,
      data: {
        status: 'healthy',
        model: glmService.model,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    res.status(503).json({
      success: false,
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'OpenRouter is not accessible',
        details: error.message,
      },
    });
  }
};
