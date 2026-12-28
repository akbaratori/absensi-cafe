const glmService = require('../services/glmService');
const attendanceAssistantService = require('../services/attendanceAssistantService');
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
  const { message, history } = req.body;
  const result = await attendanceAssistantService.ask(message, history);
  return successResponse(res, 200, result);
});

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
