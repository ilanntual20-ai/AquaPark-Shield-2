'use strict';

const express = require('express');
const router  = express.Router();

const { requireAdmin }    = require('../middleware/auth');
const { adminLimiter }    = require('../middleware/rateLimiter');
const { scanGroup }       = require('../services/robloxScanner');
const { rescanAllGroups } = require('../services/scheduler');
const logger                       = require('../utils/logger');

router.use(adminLimiter, requireAdmin);

// ─── POST /admin/scan/group ───────────────────────────────────────────────────
// Start an async scan of a Roblox group.
// Body: { "groupId": "12345678", "reason": "...", "cookie": "..." }
router.post('/group', async (req, res) => {
  const { groupId, reason, cookie } = req.body;

  if (!groupId || !/^\d+$/.test(String(groupId))) {
    return res.status(400).json({ error: 'A valid numeric groupId is required' });
  }

  const by         = req.apiKey?.name || 'admin';
  const scanReason = typeof reason === 'string' ? reason.trim() : '';
  const rblxCookie = typeof cookie === 'string' && cookie.trim() ? cookie.trim() : null;

  // Acknowledge immediately — scan runs in the background
  res.json({
    success:    true,
    message:    `Scan of Roblox group ${groupId} started. Check /admin/scans for progress.`,
    groupId:    String(groupId),
    reason:     scanReason || null,
    usingCookie: !!rblxCookie,
  });

  scanGroup(String(groupId), by, scanReason, rblxCookie).catch((err) =>
    logger.error(`[ScanRoute] Group scan failed: ${groupId}`, { error: err.message })
  );
});

// ─── POST /admin/scan/rescan-all ──────────────────────────────────────────────
// Trigger an immediate rescan of all watched groups (bypasses cron schedule).
router.post('/rescan-all', async (req, res) => {
  res.json({
    success: true,
    message: 'Rescan of all watched groups started. Check /admin/scans for progress.',
  });

  rescanAllGroups().catch((err) =>
    logger.error('[ScanRoute] Rescan-all failed', { error: err.message })
  );
});

module.exports = router;
