'use strict';

const express = require('express');
const router  = express.Router();

const db                        = require('../database');
const { requireApiKey }         = require('../middleware/auth');
const { gameApiLimiter }        = require('../middleware/rateLimiter');
const logger                    = require('../utils/logger');

// ─── GET /api/check/:robloxId ─────────────────────────────────────────────────
// Check whether a single Roblox player is flagged.
// Used by Roblox games via the Lua ModuleScript.
router.get('/:robloxId', gameApiLimiter, requireApiKey, (req, res) => {
  const { robloxId } = req.params;

  if (!/^\d+$/.test(robloxId)) {
    return res.status(400).json({ error: 'Invalid Roblox ID — must be numeric' });
  }

  const player = db.prepare(`
    SELECT roblox_id, roblox_username, reason, flagged_at, source
    FROM flagged_players
    WHERE roblox_id = ?
  `).get(robloxId);

  logger.debug(`Check ${robloxId} → ${player ? 'FLAGGED' : 'clean'}`);

  if (player) {
    return res.json({
      flagged:   true,
      robloxId:  player.roblox_id,
      username:  player.roblox_username,
      reason:    player.reason,
      flaggedAt: player.flagged_at,
      source:    player.source,
    });
  }

  return res.json({ flagged: false, robloxId });
});

// ─── POST /api/check/batch ────────────────────────────────────────────────────
// Check up to 100 Roblox IDs in one request.
// Body: { "ids": ["123", "456", ...] }
router.post('/batch', gameApiLimiter, requireApiKey, (req, res) => {
  const { ids } = req.body;

  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: '"ids" must be a non-empty array' });
  }

  if (ids.length > 100) {
    return res.status(400).json({ error: 'Maximum 100 IDs per batch request' });
  }

  const invalid = ids.filter((id) => !/^\d+$/.test(String(id)));
  if (invalid.length > 0) {
    return res.status(400).json({ error: 'All IDs must be numeric strings or integers', invalid });
  }

  const stringIds  = ids.map(String);
  const placeholders = stringIds.map(() => '?').join(',');

  const flagged = db.prepare(`
    SELECT roblox_id, roblox_username, reason, flagged_at, source
    FROM flagged_players
    WHERE roblox_id IN (${placeholders})
  `).all(...stringIds);

  const flaggedMap = Object.fromEntries(flagged.map((p) => [p.roblox_id, p]));

  const results = stringIds.map((id) => {
    const p = flaggedMap[id];
    return p
      ? { robloxId: id, flagged: true,  username: p.roblox_username, reason: p.reason, source: p.source }
      : { robloxId: id, flagged: false };
  });

  return res.json({
    results,
    total:        results.length,
    flaggedCount: flagged.length,
  });
});

module.exports = router;
