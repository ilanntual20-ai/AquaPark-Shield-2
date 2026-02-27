'use strict';

const express = require('express');
const router  = express.Router();

const db                  = require('../database');
const { requireAdmin }    = require('../middleware/auth');
const { adminLimiter }    = require('../middleware/rateLimiter');
const { scanGroup }       = require('../services/robloxScanner');
const { rescanAllGroups } = require('../services/scheduler');
const { scanDiscordServer, flagServerMembers, scanRobloxLinks } = require('../services/discordScanner');
const logger              = require('../utils/logger');

router.use(adminLimiter, requireAdmin);

// ─── POST /admin/scan/group ───────────────────────────────────────────────────
// Start an async scan of a Roblox group.
// Body: { "groupId": "12345678", "reason": "...", "cookie": "...", "useStoredCookie": true }
router.post('/group', async (req, res) => {
  const { groupId, reason, cookie, useStoredCookie } = req.body;

  if (!groupId || !/^\d+$/.test(String(groupId))) {
    return res.status(400).json({ error: 'A valid numeric groupId is required' });
  }

  const by         = req.apiKey?.name || 'admin';
  const scanReason = typeof reason === 'string' ? reason.trim() : '';

  // Get cookie: either from request body or from stored settings
  let rblxCookie = null;
  if (useStoredCookie) {
    const cookieSetting = await db.getOne(
      "SELECT value FROM discovery_settings WHERE key = 'roblox_cookie'"
    );
    rblxCookie = cookieSetting?.value?.trim() || null;
    if (!rblxCookie) {
      return res.status(400).json({ error: 'No stored Roblox cookie found. Please save one first.' });
    }
  } else if (typeof cookie === 'string' && cookie.trim()) {
    rblxCookie = cookie.trim();
  }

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

// ─── POST /admin/scan/discord-server ─────────────────────────────────────────
// Scan a Discord server for members (requires user token)
// Body: { "serverId": "123456789", "userToken": "...", "reason": "...", "flagMembers": false }
router.post('/discord-server', async (req, res) => {
  const { serverId, userToken, reason, flagMembers } = req.body;

  if (!serverId || !/^\d+$/.test(String(serverId))) {
    return res.status(400).json({ error: 'A valid numeric serverId is required' });
  }

  if (!userToken || typeof userToken !== 'string') {
    return res.status(400).json({ error: 'A Discord user token is required' });
  }

  const by = req.apiKey?.name || 'admin';

  // If flagMembers is true, flag all members
  if (flagMembers) {
    res.json({
      success: true,
      message: `Scanning and flagging members of Discord server ${serverId}. Check /admin/scans for progress.`,
    });

    flagServerMembers(userToken.trim(), String(serverId), reason, by).catch((err) =>
      logger.error(`[ScanRoute] Discord server flag failed: ${serverId}`, { error: err.message })
    );
    return;
  }

  // Otherwise just scan without flagging
  try {
    const result = await scanDiscordServer(userToken.trim(), String(serverId), by);
    res.json({
      success: true,
      ...result,
    });
  } catch (err) {
    logger.error(`[ScanRoute] Discord server scan failed: ${serverId}`, { error: err.message });
    res.status(500).json({ error: 'Failed to scan Discord server', details: err.message });
  }
});

// ─── POST /admin/scan/discord-roblox-links ───────────────────────────────────
// Scan a Discord server for members with linked Roblox accounts
// Body: { "serverId": "123456789", "userToken": "..." }
router.post('/discord-roblox-links', async (req, res) => {
  const { serverId, userToken } = req.body;

  if (!serverId || !/^\d+$/.test(String(serverId))) {
    return res.status(400).json({ error: 'A valid numeric serverId is required' });
  }

  if (!userToken || typeof userToken !== 'string') {
    return res.status(400).json({ error: 'A Discord user token is required' });
  }

  try {
    const result = await scanRobloxLinks(userToken.trim(), String(serverId));

    if (result.error) {
      return res.status(400).json({ error: result.error });
    }

    res.json({
      success: true,
      ...result,
    });
  } catch (err) {
    logger.error(`[ScanRoute] Discord Roblox links scan failed: ${serverId}`, { error: err.message });
    res.status(500).json({ error: 'Failed to scan for Roblox links', details: err.message });
  }
});

module.exports = router;
