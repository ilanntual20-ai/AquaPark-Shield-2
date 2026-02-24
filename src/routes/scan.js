'use strict';

const express = require('express');
const router  = express.Router();

const { requireAdmin }             = require('../middleware/auth');
const { adminLimiter }             = require('../middleware/rateLimiter');
const { scanGroup }                = require('../services/robloxScanner');
const { scanDiscordServer }        = require('../services/discordBot');
const { rescanAllGroups }          = require('../services/scheduler');
const logger                       = require('../utils/logger');

router.use(adminLimiter, requireAdmin);

// ─── POST /admin/scan/group ───────────────────────────────────────────────────
// Start an async scan of a Roblox group.
// Body: { "groupId": "12345678" }
router.post('/group', async (req, res) => {
  const { groupId } = req.body;

  if (!groupId || !/^\d+$/.test(String(groupId))) {
    return res.status(400).json({ error: 'A valid numeric groupId is required' });
  }

  const by = req.apiKey?.name || 'admin';

  // Acknowledge immediately — scan runs in the background
  res.json({
    success:  true,
    message:  `Scan of Roblox group ${groupId} started. Check /admin/scans for progress.`,
    groupId:  String(groupId),
  });

  scanGroup(String(groupId), by).catch((err) =>
    logger.error(`[ScanRoute] Group scan failed: ${groupId}`, { error: err.message })
  );
});

// ─── POST /admin/scan/discord ─────────────────────────────────────────────────
// Join a Discord server via invite, scan members, leave.
// Body: { "invite": "https://discord.gg/abcdef" }
router.post('/discord', async (req, res) => {
  const { invite } = req.body;

  if (!invite || typeof invite !== 'string' || invite.trim() === '') {
    return res.status(400).json({ error: '"invite" is required (Discord invite URL or code)' });
  }

  const by = req.apiKey?.name || 'admin';

  res.json({
    success: true,
    message: 'Discord server scan started. Check /admin/scans for progress.',
    invite:  invite.trim(),
  });

  scanDiscordServer(invite.trim(), by).catch((err) =>
    logger.error('[ScanRoute] Discord scan failed', { error: err.message })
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
