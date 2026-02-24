'use strict';

const express    = require('express');
const router     = express.Router();
const { v4: uuidv4 } = require('uuid');

const db                         = require('../database');
const { requireAdmin }           = require('../middleware/auth');
const { adminLimiter }           = require('../middleware/rateLimiter');
const logger                     = require('../utils/logger');

// Every admin route requires the admin key and is rate-limited
router.use(adminLimiter, requireAdmin);

// ─── Helper ───────────────────────────────────────────────────────────────────
function paginate(req) {
  const page   = Math.max(1, parseInt(req.query.page)  || 1);
  const limit  = Math.min(100, parseInt(req.query.limit) || 50);
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

// ─── Stats ────────────────────────────────────────────────────────────────────
// GET /admin/stats
router.get('/stats', (req, res) => {
  const totalFlagged  = db.prepare('SELECT COUNT(*) as n FROM flagged_players').get().n;
  const totalDiscord  = db.prepare('SELECT COUNT(*) as n FROM discord_flagged').get().n;
  const totalGroups   = db.prepare('SELECT COUNT(*) as n FROM watched_groups').get().n;
  const totalServers  = db.prepare('SELECT COUNT(*) as n FROM watched_servers').get().n;
  const activeKeys    = db.prepare('SELECT COUNT(*) as n FROM api_keys WHERE is_active = 1').get().n;
  const recentScans   = db.prepare('SELECT * FROM scan_logs ORDER BY started_at DESC LIMIT 10').all();

  res.json({
    flaggedRobloxPlayers:   totalFlagged,
    flaggedDiscordMembers:  totalDiscord,
    watchedGroups:          totalGroups,
    watchedServers:         totalServers,
    activeApiKeys:          activeKeys,
    recentScans,
  });
});

// ─── Flagged Players (Roblox) ─────────────────────────────────────────────────

// GET /admin/flagged?page=1&limit=50&source=roblox_group&search=name
router.get('/flagged', (req, res) => {
  const { page, limit, offset } = paginate(req);
  const { source, search } = req.query;

  const clauses = [];
  const params  = [];

  if (source) { clauses.push('source = ?');                                 params.push(source); }
  if (search) { clauses.push('(roblox_id LIKE ? OR roblox_username LIKE ?)'); params.push(`%${search}%`, `%${search}%`); }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const total   = db.prepare(`SELECT COUNT(*) as n FROM flagged_players ${where}`).get(...params).n;
  const players = db.prepare(`SELECT * FROM flagged_players ${where} ORDER BY flagged_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  res.json({ players, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
});

// POST /admin/flagged — manually flag a Roblox player
router.post('/flagged', (req, res) => {
  const { robloxId, username, reason, notes } = req.body;

  if (!robloxId || !/^\d+$/.test(String(robloxId))) {
    return res.status(400).json({ error: 'Valid numeric robloxId is required' });
  }

  const by = req.apiKey?.name || 'admin';

  try {
    db.prepare(`
      INSERT INTO flagged_players (roblox_id, roblox_username, reason, flagged_by, source, notes)
      VALUES (?, ?, ?, ?, 'manual', ?)
      ON CONFLICT(roblox_id) DO UPDATE SET
        roblox_username = COALESCE(excluded.roblox_username, roblox_username),
        reason          = excluded.reason,
        notes           = excluded.notes,
        flagged_by      = excluded.flagged_by
    `).run(String(robloxId), username || null, reason || 'Manually flagged', by, notes || null);

    logger.info(`Player manually flagged: ${robloxId}`, { by });
    res.status(201).json({ success: true, robloxId: String(robloxId) });
  } catch (err) {
    logger.error('Failed to flag player', { error: err.message });
    res.status(500).json({ error: 'Database error' });
  }
});

// DELETE /admin/flagged/:robloxId — unflag a Roblox player
router.delete('/flagged/:robloxId', (req, res) => {
  const { robloxId } = req.params;
  const result = db.prepare('DELETE FROM flagged_players WHERE roblox_id = ?').run(robloxId);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'Player not found in flagged list' });
  }

  logger.info(`Player unflagged: ${robloxId}`, { by: req.apiKey?.name });
  res.json({ success: true, robloxId });
});

// ─── Flagged Discord Members ──────────────────────────────────────────────────

// GET /admin/discord-flagged?page=1&limit=50&search=username
router.get('/discord-flagged', (req, res) => {
  const { page, limit, offset } = paginate(req);
  const { search } = req.query;

  const clauses = [];
  const params  = [];

  if (search) {
    clauses.push('(discord_id LIKE ? OR discord_username LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }

  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const total   = db.prepare(`SELECT COUNT(*) as n FROM discord_flagged ${where}`).get(...params).n;
  const members = db.prepare(`SELECT * FROM discord_flagged ${where} ORDER BY flagged_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  res.json({ members, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
});

// DELETE /admin/discord-flagged/:discordId — remove a Discord member from flagged list
router.delete('/discord-flagged/:discordId', (req, res) => {
  const result = db.prepare('DELETE FROM discord_flagged WHERE discord_id = ?').run(req.params.discordId);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'Discord member not found' });
  }

  res.json({ success: true });
});

// ─── API Keys ─────────────────────────────────────────────────────────────────

// GET /admin/apikeys
router.get('/apikeys', (req, res) => {
  const keys = db.prepare(`
    SELECT id, name, owner, is_admin, is_active, created_at, last_used, request_count
    FROM api_keys
    ORDER BY created_at DESC
  `).all();

  res.json({ keys });
});

// POST /admin/apikeys — create a new API key
router.post('/apikeys', (req, res) => {
  const { name, owner, isAdmin } = req.body;

  if (!name || typeof name !== 'string' || name.trim() === '') {
    return res.status(400).json({ error: '"name" is required' });
  }

  const key = `ts_${uuidv4().replace(/-/g, '')}`;

  db.prepare(`
    INSERT INTO api_keys (key_value, name, owner, is_admin)
    VALUES (?, ?, ?, ?)
  `).run(key, name.trim(), owner || null, isAdmin ? 1 : 0);

  logger.info(`API key created: "${name}"`, { by: req.apiKey?.name, isAdmin: !!isAdmin });

  res.status(201).json({
    success: true,
    key,
    name:    name.trim(),
    isAdmin: !!isAdmin,
    note:    'Save this key — it cannot be recovered.',
  });
});

// DELETE /admin/apikeys/:id — deactivate a key (soft-delete)
router.delete('/apikeys/:id', (req, res) => {
  const result = db.prepare('UPDATE api_keys SET is_active = 0 WHERE id = ?').run(req.params.id);

  if (result.changes === 0) {
    return res.status(404).json({ error: 'API key not found' });
  }

  logger.info(`API key deactivated: id=${req.params.id}`, { by: req.apiKey?.name });
  res.json({ success: true });
});

// ─── Watched Groups ───────────────────────────────────────────────────────────

// GET /admin/groups
router.get('/groups', (req, res) => {
  const groups = db.prepare('SELECT * FROM watched_groups ORDER BY added_at DESC').all();
  res.json({ groups });
});

// PATCH /admin/groups/:groupId — toggle auto_rescan
router.patch('/groups/:groupId', (req, res) => {
  const { autoRescan } = req.body;
  const result = db.prepare(
    'UPDATE watched_groups SET auto_rescan = ? WHERE group_id = ?'
  ).run(autoRescan ? 1 : 0, req.params.groupId);

  if (result.changes === 0) return res.status(404).json({ error: 'Group not found' });
  res.json({ success: true });
});

// DELETE /admin/groups/:groupId — remove from watch list
router.delete('/groups/:groupId', (req, res) => {
  const result = db.prepare('DELETE FROM watched_groups WHERE group_id = ?').run(req.params.groupId);

  if (result.changes === 0) return res.status(404).json({ error: 'Group not found' });
  res.json({ success: true });
});

// ─── Watched Servers ──────────────────────────────────────────────────────────

// GET /admin/servers
router.get('/servers', (req, res) => {
  const servers = db.prepare('SELECT * FROM watched_servers ORDER BY added_at DESC').all();
  res.json({ servers });
});

// DELETE /admin/servers/:serverId — remove from watch list
router.delete('/servers/:serverId', (req, res) => {
  const result = db.prepare('DELETE FROM watched_servers WHERE server_id = ?').run(req.params.serverId);

  if (result.changes === 0) return res.status(404).json({ error: 'Server not found' });
  res.json({ success: true });
});

// ─── Scan Logs ────────────────────────────────────────────────────────────────

// GET /admin/scans?page=1&limit=20&type=roblox_group
router.get('/scans', (req, res) => {
  const { page, limit, offset } = paginate(req);
  const { type } = req.query;

  const clauses = [];
  const params  = [];
  if (type) { clauses.push('scan_type = ?'); params.push(type); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';

  const total = db.prepare(`SELECT COUNT(*) as n FROM scan_logs ${where}`).get(...params).n;
  const scans = db.prepare(`SELECT * FROM scan_logs ${where} ORDER BY started_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);

  res.json({ scans, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
});

module.exports = router;
