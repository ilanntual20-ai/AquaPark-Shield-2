'use strict';

const express = require('express');
const router  = express.Router();
const crypto  = require('crypto');

const db     = require('../database');
const logger = require('../utils/logger');
const { sendDM } = require('../services/discordBot');

// ─── POST /api/requests ──────────────────────────────────────────────────────
// Public endpoint for submitting API key requests from the landing page
router.post('/', async (req, res, next) => {
  try {
    const { discordId, discordUsername, robloxUsername, game, groupId, reason } = req.body;

    // Validate required fields
    if (!discordId || !/^\d{17,20}$/.test(discordId)) {
      return res.status(400).json({ error: 'Invalid Discord User ID' });
    }
    if (!discordUsername || discordUsername.trim().length < 2) {
      return res.status(400).json({ error: 'Discord username is required' });
    }
    if (!robloxUsername || robloxUsername.trim().length < 3) {
      return res.status(400).json({ error: 'Roblox username is required' });
    }
    if (!game || game.trim().length < 3) {
      return res.status(400).json({ error: 'Game name or link is required' });
    }

    // Check for existing pending request
    const existing = await db.getOne(
      "SELECT id FROM api_requests WHERE discord_id = $1 AND status = 'pending'",
      [discordId]
    );
    if (existing) {
      return res.status(409).json({ error: 'You already have a pending request' });
    }

    // Insert new request
    await db.run(
      `INSERT INTO api_requests (discord_id, discord_username, roblox_username, game, group_id, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        discordId,
        discordUsername.trim(),
        robloxUsername.trim(),
        game.trim(),
        groupId && groupId.trim() ? groupId.trim() : null,
        reason && reason.trim() ? reason.trim() : null,
      ]
    );

    logger.info(`[Requests] New API key request from ${discordUsername} (${discordId})`);

    res.json({ success: true, message: 'Request submitted successfully' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
