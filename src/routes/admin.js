'use strict';

const express        = require('express');
const router         = express.Router();
const { v4: uuidv4 } = require('uuid');
const axios          = require('axios');

const db               = require('../database');
const { requireAdmin } = require('../middleware/auth');
const { adminLimiter } = require('../middleware/rateLimiter');
const logger           = require('../utils/logger');
const ws               = require('../ws');
const { scanGroup }    = require('../services/robloxScanner');

router.use(adminLimiter, requireAdmin);

// ─── Helper ───────────────────────────────────────────────────────────────────
function paginate(req) {
  const page   = Math.max(1, parseInt(req.query.page)  || 1);
  const limit  = Math.min(100, parseInt(req.query.limit) || 50);
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

// ─── Stats ────────────────────────────────────────────────────────────────────
router.get('/stats', async (req, res, next) => {
  try {
    const [players, groups, servers, keys, recentScans] = await Promise.all([
      db.getOne('SELECT COUNT(*) AS n FROM flagged_players'),
      db.getOne('SELECT COUNT(*) AS n FROM watched_groups'),
      db.getOne('SELECT COUNT(*) AS n FROM watched_servers'),
      db.getOne('SELECT COUNT(*) AS n FROM api_keys WHERE is_active = TRUE'),
      db.getAll('SELECT * FROM scan_logs ORDER BY started_at DESC LIMIT 10'),
    ]);

    res.json({
      flaggedRobloxPlayers: parseInt(players.n),
      watchedGroups:        parseInt(groups.n),
      watchedServers:       parseInt(servers.n),
      activeApiKeys:        parseInt(keys.n),
      recentScans,
    });
  } catch (err) { next(err); }
});

// ─── Flagged Players ──────────────────────────────────────────────────────────
router.get('/flagged', async (req, res, next) => {
  try {
    const { page, limit, offset } = paginate(req);
    const { source, search } = req.query;
    const clauses = [];
    const params  = [];

    if (source) {
      params.push(source);
      clauses.push(`source = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      // PostgreSQL allows referencing the same $N twice
      clauses.push(`(roblox_id ILIKE $${params.length} OR roblox_username ILIKE $${params.length})`);
    }

    const where      = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total      = parseInt((await db.getOne(`SELECT COUNT(*) AS n FROM flagged_players ${where}`, params)).n);
    const dataParams = [...params, limit, offset];
    const players    = await db.getAll(
      `SELECT * FROM flagged_players ${where} ORDER BY flagged_at DESC LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );

    res.json({ players, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
});

router.post('/flagged', async (req, res, next) => {
  try {
    const { robloxId, username, reason, notes } = req.body;
    if (!robloxId || !/^\d+$/.test(String(robloxId))) {
      return res.status(400).json({ error: 'Valid numeric robloxId is required' });
    }
    const by = req.apiKey?.name || 'admin';

    await db.run(`
      INSERT INTO flagged_players (roblox_id, roblox_username, reason, flagged_by, source, notes)
      VALUES ($1, $2, $3, $4, 'manual', $5)
      ON CONFLICT (roblox_id) DO UPDATE SET
        roblox_username = COALESCE(EXCLUDED.roblox_username, flagged_players.roblox_username),
        reason          = EXCLUDED.reason,
        notes           = EXCLUDED.notes,
        flagged_by      = EXCLUDED.flagged_by
    `, [String(robloxId), username || null, reason || 'Manually flagged', by, notes || null]);

    logger.info(`Player manually flagged: ${robloxId}`, { by });
    ws.broadcastStats();
    ws.broadcast('data:changed', { section: 'flagged' });
    res.status(201).json({ success: true, robloxId: String(robloxId) });
  } catch (err) { next(err); }
});

// POST /admin/flagged/mass
// Body: { entries: string[], reason: string }
router.post('/flagged/mass', async (req, res, next) => {
  try {
    const { entries, reason } = req.body;
    if (!Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({ error: '"entries" must be a non-empty array' });
    }
    if (!reason || typeof reason !== 'string' || !reason.trim()) {
      return res.status(400).json({ error: '"reason" is required' });
    }
    if (entries.length > 500) {
      return res.status(400).json({ error: 'Maximum 500 entries per request' });
    }

    const by            = req.apiKey?.name || 'admin';
    const trimmedReason = reason.trim();

    // Clean entries: trim whitespace and remove leading @
    const cleaned = entries.map(e => String(e).trim().replace(/^@/, '')).filter(Boolean);

    // Split into numeric IDs and usernames
    const ids       = cleaned.filter(e =>  /^\d+$/.test(e)).map(e => ({ userId: e, username: null }));
    const usernames = cleaned.filter(e => !/^\d+$/.test(e));

    // Resolve usernames → IDs via Roblox API (max 100 per request)
    let resolvedUsers = [];
    let notFound      = [];

    for (let i = 0; i < usernames.length; i += 100) {
      const batch = usernames.slice(i, i + 100);
      try {
        const rblRes = await axios.post(
          'https://users.roblox.com/v1/usernames/users',
          { usernames: batch, excludeBannedUsers: false },
          { timeout: 10_000 }
        );
        const resolved = rblRes.data.data.map(u => ({ userId: String(u.id), username: u.name }));
        resolvedUsers.push(...resolved);

        const foundSet = new Set(resolved.map(r => r.username.toLowerCase()));
        notFound.push(...batch.filter(u => !foundSet.has(u.toLowerCase())));
      } catch (err) {
        logger.warn('[MassFlag] Username resolution failed for batch', { error: err.message });
        notFound.push(...batch);
      }
    }

    const toFlag = [...ids, ...resolvedUsers];
    let flagged  = 0;

    for (const { userId, username } of toFlag) {
      try {
        await db.run(`
          INSERT INTO flagged_players (roblox_id, roblox_username, reason, flagged_by, source)
          VALUES ($1, $2, $3, $4, 'manual')
          ON CONFLICT (roblox_id) DO UPDATE SET
            roblox_username = COALESCE(EXCLUDED.roblox_username, flagged_players.roblox_username),
            reason          = EXCLUDED.reason,
            flagged_by      = EXCLUDED.flagged_by
        `, [userId, username || null, trimmedReason, by]);
        flagged++;
      } catch (err) {
        logger.warn(`[MassFlag] Failed to flag ${userId}`, { error: err.message });
      }
    }

    logger.info(`[MassFlag] ${flagged}/${entries.length} players flagged`, { by });
    if (flagged > 0) { ws.broadcastStats(); ws.broadcast('data:changed', { section: 'flagged' }); }
    res.json({ success: true, flagged, notFound, total: entries.length });
  } catch (err) { next(err); }
});

// POST /admin/flagged/deduplicate
// Removes duplicate roblox_username entries, keeping the most recently flagged one per username.
router.post('/flagged/deduplicate', async (req, res, next) => {
  try {
    const result = await db.run(`
      DELETE FROM flagged_players
      WHERE id IN (
        SELECT id FROM (
          SELECT id,
                 ROW_NUMBER() OVER (
                   PARTITION BY LOWER(roblox_username)
                   ORDER BY flagged_at DESC
                 ) AS rn
          FROM flagged_players
          WHERE roblox_username IS NOT NULL
        ) ranked
        WHERE rn > 1
      )
    `);
    const removed = result.rowCount ?? 0;
    logger.info(`[Deduplicate] Removed ${removed} duplicate username entries`, { by: req.apiKey?.name });
    if (removed > 0) { ws.broadcastStats(); ws.broadcast('data:changed', { section: 'flagged' }); }
    res.json({ success: true, removed });
  } catch (err) { next(err); }
});

router.delete('/flagged/:robloxId', async (req, res, next) => {
  try {
    const result = await db.run('DELETE FROM flagged_players WHERE roblox_id = $1', [req.params.robloxId]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Player not found' });
    logger.info(`Player unflagged: ${req.params.robloxId}`, { by: req.apiKey?.name });
    ws.broadcastStats();
    ws.broadcast('data:changed', { section: 'flagged' });
    res.json({ success: true, robloxId: req.params.robloxId });
  } catch (err) { next(err); }
});

// ─── Discord Flagged ──────────────────────────────────────────────────────────
router.get('/discord-flagged', async (req, res, next) => {
  try {
    const { page, limit, offset } = paginate(req);
    const { search } = req.query;
    const clauses = [];
    const params  = [];

    if (search) {
      params.push(`%${search}%`);
      clauses.push(`(discord_id ILIKE $${params.length} OR discord_username ILIKE $${params.length})`);
    }

    const where      = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total      = parseInt((await db.getOne(`SELECT COUNT(*) AS n FROM discord_flagged ${where}`, params)).n);
    const dataParams = [...params, limit, offset];
    const members    = await db.getAll(
      `SELECT * FROM discord_flagged ${where} ORDER BY flagged_at DESC LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );

    res.json({ members, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
});

router.post('/discord-flagged', async (req, res, next) => {
  try {
    const { discordId, username, notes } = req.body;
    if (!discordId || !/^\d+$/.test(String(discordId))) {
      return res.status(400).json({ error: 'Valid numeric discordId is required' });
    }
    const by = req.apiKey?.name || 'admin';

    await db.run(`
      INSERT INTO discord_flagged (discord_id, discord_username, flagged_by, notes)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (discord_id) DO UPDATE SET
        discord_username = COALESCE(EXCLUDED.discord_username, discord_flagged.discord_username),
        flagged_by       = EXCLUDED.flagged_by,
        notes            = COALESCE(EXCLUDED.notes, discord_flagged.notes)
    `, [String(discordId), username || null, by, notes || null]);

    logger.info(`Discord member manually flagged: ${discordId}`, { by });
    ws.broadcastStats();
    ws.broadcast('data:changed', { section: 'discord_flagged' });
    res.status(201).json({ success: true, discordId: String(discordId) });
  } catch (err) { next(err); }
});

router.delete('/discord-flagged/:discordId', async (req, res, next) => {
  try {
    const result = await db.run('DELETE FROM discord_flagged WHERE discord_id = $1', [req.params.discordId]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Discord member not found' });
    ws.broadcastStats();
    ws.broadcast('data:changed', { section: 'discord_flagged' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── API Keys ─────────────────────────────────────────────────────────────────
router.get('/apikeys', async (req, res, next) => {
  try {
    const keys = await db.getAll(
      'SELECT id, name, owner, is_admin, is_active, created_at, last_used, request_count FROM api_keys ORDER BY created_at DESC'
    );
    res.json({ keys });
  } catch (err) { next(err); }
});

router.post('/apikeys', async (req, res, next) => {
  try {
    const { name, owner, isAdmin } = req.body;
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: '"name" is required' });
    }
    const key = `ts_${uuidv4().replace(/-/g, '')}`;

    await db.run(
      'INSERT INTO api_keys (key_value, name, owner, is_admin) VALUES ($1, $2, $3, $4)',
      [key, name.trim(), owner || null, !!isAdmin]
    );

    logger.info(`API key created: "${name}"`, { by: req.apiKey?.name });
    ws.broadcastStats();
    ws.broadcast('data:changed', { section: 'apikeys' });
    res.status(201).json({ success: true, key, name: name.trim(), isAdmin: !!isAdmin, note: 'Save this key — it cannot be recovered.' });
  } catch (err) { next(err); }
});

router.delete('/apikeys/:id', async (req, res, next) => {
  try {
    const result = await db.run('UPDATE api_keys SET is_active = FALSE WHERE id = $1', [req.params.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'API key not found' });
    logger.info(`API key deactivated: id=${req.params.id}`, { by: req.apiKey?.name });
    ws.broadcastStats();
    ws.broadcast('data:changed', { section: 'apikeys' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── Watched Groups ───────────────────────────────────────────────────────────
router.get('/groups', async (req, res, next) => {
  try {
    const groups = await db.getAll('SELECT * FROM watched_groups ORDER BY added_at DESC');
    res.json({ groups });
  } catch (err) { next(err); }
});

router.patch('/groups/:groupId', async (req, res, next) => {
  try {
    const result = await db.run(
      'UPDATE watched_groups SET auto_rescan = $1 WHERE group_id = $2',
      [!!req.body.autoRescan, req.params.groupId]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Group not found' });
    ws.broadcast('data:changed', { section: 'groups' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

router.post('/groups/:groupId/rescan', async (req, res, next) => {
  try {
    const { groupId } = req.params;
    const group = await db.getOne('SELECT * FROM watched_groups WHERE group_id = $1', [groupId]);
    if (!group) return res.status(404).json({ error: 'Group not found' });

    const by = req.apiKey?.name || 'admin';

    const cookieSetting = await db.getOne(
      "SELECT value FROM discovery_settings WHERE key = 'roblox_cookie'"
    );
    const cookie = cookieSetting?.value?.trim() || null;

    res.json({
      success:     true,
      message:     `Rescan of "${group.group_name}" started. Check /admin/scans for progress.`,
      groupId,
      usingCookie: !!cookie,
    });

    scanGroup(groupId, by, group.scan_reason || '', cookie).catch(err =>
      logger.error(`[Admin] Manual rescan failed for group ${groupId}`, { error: err.message })
    );
  } catch (err) { next(err); }
});

router.delete('/groups/:groupId', async (req, res, next) => {
  try {
    const result = await db.run('DELETE FROM watched_groups WHERE group_id = $1', [req.params.groupId]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Group not found' });
    ws.broadcastStats();
    ws.broadcast('data:changed', { section: 'groups' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── Watched Servers ──────────────────────────────────────────────────────────
router.get('/servers', async (req, res, next) => {
  try {
    const servers = await db.getAll('SELECT * FROM watched_servers ORDER BY added_at DESC');
    res.json({ servers });
  } catch (err) { next(err); }
});

router.delete('/servers/:serverId', async (req, res, next) => {
  try {
    const result = await db.run('DELETE FROM watched_servers WHERE server_id = $1', [req.params.serverId]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Server not found' });
    ws.broadcast('data:changed', { section: 'servers' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── Scan Logs ────────────────────────────────────────────────────────────────
router.get('/scans', async (req, res, next) => {
  try {
    const { page, limit, offset } = paginate(req);
    const { type, status } = req.query;
    const clauses = [];
    const params  = [];

    if (type) {
      params.push(type);
      clauses.push(`scan_type = $${params.length}`);
    }
    if (status) {
      params.push(status);
      clauses.push(`status = $${params.length}`);
    }

    const where      = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total      = parseInt((await db.getOne(`SELECT COUNT(*) AS n FROM scan_logs ${where}`, params)).n);
    const dataParams = [...params, limit, offset];
    const scans      = await db.getAll(
      `SELECT * FROM scan_logs ${where} ORDER BY started_at DESC LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
      dataParams
    );

    res.json({ scans, pagination: { page, limit, total, pages: Math.ceil(total / limit) } });
  } catch (err) { next(err); }
});

// ─── Roblox Cookie ───────────────────────────────────────────────────────────

// GET /admin/roblox-cookie/status
router.get('/roblox-cookie/status', async (req, res, next) => {
  try {
    const cookieSetting = await db.getOne(
      "SELECT value FROM discovery_settings WHERE key = 'roblox_cookie'"
    );
    const hasRobloxCookie = !!(cookieSetting?.value?.trim());
    res.json({ hasRobloxCookie });
  } catch (err) { next(err); }
});

// POST /admin/roblox-cookie
// Set or clear the Roblox cookie used for authenticated rescans
router.post('/roblox-cookie', async (req, res, next) => {
  try {
    const { cookie } = req.body;
    const value = typeof cookie === 'string' ? cookie.trim() : '';

    await db.run(
      "UPDATE discovery_settings SET value = $1, updated_at = NOW() WHERE key = 'roblox_cookie'",
      [value]
    );

    logger.info(`[RobloxCookie] ${value ? 'Updated' : 'Cleared'}`, { by: req.apiKey?.name });
    res.json({ success: true, hasRobloxCookie: !!value });
  } catch (err) { next(err); }
});

// ─── SASS (Shield Automatic Search System) ───────────────────────────────────
const sass = require('../services/sass');

// GET /admin/sass/stats
router.get('/sass/stats', async (req, res, next) => {
  try {
    const stats = await sass.getFindingStats();
    res.json(stats);
  } catch (err) { next(err); }
});

// GET /admin/sass/findings
router.get('/sass/findings', async (req, res, next) => {
  try {
    const { status = 'pending', limit = 50 } = req.query;
    const findings = await sass.getFindings(status, parseInt(limit));
    res.json({ findings });
  } catch (err) { next(err); }
});

// GET /admin/sass/scan/status
router.get('/sass/scan/status', (req, res) => {
  res.json(sass.getScanState());
});

// POST /admin/sass/scan
// Trigger a SASS scan
router.post('/sass/scan', async (req, res, next) => {
  try {
    const by = req.apiKey?.name || 'admin';

    const state = sass.getScanState();
    if (state.running) {
      return res.status(409).json({
        error:   'A SASS scan is already running',
        phase:   state.phase,
        phaseNum: state.phaseNum,
      });
    }

    logger.info('[SASS] Manual scan triggered', { by });

    sass.runFullScan().catch(err => {
      logger.error('[SASS] Scan failed', { error: err.message });
    });

    res.json({
      success: true,
      message: 'SASS scan started. Poll GET /admin/sass/scan/status for live progress.',
    });
  } catch (err) { next(err); }
});

// POST /admin/sass/findings/:id/approve
// Body (optional): { reason: "custom reason" }
router.post('/sass/findings/:id/approve', async (req, res, next) => {
  try {
    const by     = req.apiKey?.name || 'admin';
    const reason = typeof req.body.reason === 'string' ? req.body.reason : undefined;
    const finding = await sass.approveFinding(parseInt(req.params.id), by, reason);
    res.json({ success: true, finding });
  } catch (err) {
    if (err.message === 'Finding not found') {
      return res.status(404).json({ error: err.message });
    }
    next(err);
  }
});

// POST /admin/sass/findings/:id/reject
router.post('/sass/findings/:id/reject', async (req, res, next) => {
  try {
    const by = req.apiKey?.name || 'admin';
    await sass.rejectFinding(parseInt(req.params.id), by);
    res.json({ success: true });
  } catch (err) {
    if (err.message.includes('not found')) {
      return res.status(404).json({ error: err.message });
    }
    next(err);
  }
});

// POST /admin/sass/findings/bulk-approve
router.post('/sass/findings/bulk-approve', async (req, res, next) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids array is required' });
    }
    const by = req.apiKey?.name || 'admin';
    const approved = await sass.bulkApprove(ids.map(Number), by);
    res.json({ success: true, approved });
  } catch (err) { next(err); }
});

// POST /admin/sass/cleanup
// Delete pending findings below quality thresholds (confidence <30, groups >100k members)
router.post('/sass/cleanup', async (req, res, next) => {
  try {
    const result = await sass.cleanupFindings();
    res.json({ success: true, ...result });
  } catch (err) { next(err); }
});

// POST /admin/sass/findings/bulk-reject
router.post('/sass/findings/bulk-reject', async (req, res, next) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ error: 'ids array is required' });
    }
    const by = req.apiKey?.name || 'admin';
    const rejected = await sass.bulkReject(ids.map(Number), by);
    res.json({ success: true, rejected });
  } catch (err) { next(err); }
});

// ─── API Key Requests ────────────────────────────────────────────────────────
const { sendDM } = require('../services/discordBot');

// GET /admin/requests
router.get('/requests', async (req, res, next) => {
  try {
    const { status } = req.query;
    let query = 'SELECT * FROM api_requests';
    const params = [];

    if (status) {
      params.push(status);
      query += ` WHERE status = $1`;
    }

    query += ' ORDER BY created_at DESC';
    const requests = await db.getAll(query, params);
    res.json({ requests });
  } catch (err) { next(err); }
});

// GET /admin/requests/stats
router.get('/requests/stats', async (req, res, next) => {
  try {
    const [pending, approved, rejected] = await Promise.all([
      db.getOne("SELECT COUNT(*) AS n FROM api_requests WHERE status = 'pending'"),
      db.getOne("SELECT COUNT(*) AS n FROM api_requests WHERE status = 'approved'"),
      db.getOne("SELECT COUNT(*) AS n FROM api_requests WHERE status = 'rejected'"),
    ]);

    res.json({
      pending:  parseInt(pending.n),
      approved: parseInt(approved.n),
      rejected: parseInt(rejected.n),
    });
  } catch (err) { next(err); }
});

// POST /admin/requests/:id/approve
router.post('/requests/:id/approve', async (req, res, next) => {
  try {
    const { id } = req.params;
    const by = req.apiKey?.name || 'admin';

    // Get the request
    const request = await db.getOne('SELECT * FROM api_requests WHERE id = $1', [id]);
    if (!request) {
      return res.status(404).json({ error: 'Request not found' });
    }
    if (request.status !== 'pending') {
      return res.status(400).json({ error: 'Request has already been processed' });
    }

    // Generate API key
    const key = `ts_${uuidv4().replace(/-/g, '')}`;

    // Create API key
    await db.run(
      `INSERT INTO api_keys (key_value, name, owner, is_admin, discord_id, roblox_group_id)
       VALUES ($1, $2, $3, FALSE, $4, $5)`,
      [key, request.game, request.roblox_username, request.discord_id, request.group_id]
    );

    // Update request status
    await db.run(
      `UPDATE api_requests SET status = 'approved', reviewed_at = NOW(), reviewed_by = $1 WHERE id = $2`,
      [by, id]
    );

    logger.info(`[Requests] Request #${id} approved for ${request.discord_username}`, { by });

    // Send DM to user
    const dmSent = await sendDM(
      request.discord_id,
      `**Technified Shield - Request Approved**\n\n` +
      `Your API key request for "${request.game}" has been approved!\n\n` +
      `**Your API Key:**\n\`\`\`${key}\`\`\`\n` +
      `**Important:** Save this key securely. It cannot be recovered.\n\n` +
      `You can get the script template in our support server: https://discord.gg/a7x24snWzj\n\n` +
      `Welcome to Shield!`
    );

    ws.broadcastStats();
    ws.broadcast('data:changed', { section: 'requests' });
    ws.broadcast('data:changed', { section: 'apikeys' });
    res.json({
      success: true,
      key,
      dmSent,
      message: dmSent ? 'Request approved and API key sent via DM' : 'Request approved but could not send DM - provide key manually',
    });
  } catch (err) { next(err); }
});

// POST /admin/requests/:id/reject
router.post('/requests/:id/reject', async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const by = req.apiKey?.name || 'admin';

    // Get the request
    const request = await db.getOne('SELECT * FROM api_requests WHERE id = $1', [id]);
    if (!request) {
      return res.status(404).json({ error: 'Request not found' });
    }
    if (request.status !== 'pending') {
      return res.status(400).json({ error: 'Request has already been processed' });
    }

    // Update request status
    await db.run(
      `UPDATE api_requests SET status = 'rejected', reviewed_at = NOW(), reviewed_by = $1, response_message = $2 WHERE id = $3`,
      [by, reason || null, id]
    );

    logger.info(`[Requests] Request #${id} rejected for ${request.discord_username}`, { by, reason });

    // Send DM to user
    const rejectMessage = reason
      ? `**Technified Shield - Request Rejected**\n\nYour API key request for "${request.game}" has been rejected.\n\n**Reason:** ${reason}\n\nIf you believe this was a mistake, you can submit a new request.`
      : `**Technified Shield - Request Rejected**\n\nYour API key request for "${request.game}" has been rejected.\n\nIf you believe this was a mistake, you can submit a new request.`;

    const dmSent = await sendDM(request.discord_id, rejectMessage);

    ws.broadcast('data:changed', { section: 'requests' });
    res.json({
      success: true,
      dmSent,
      message: dmSent ? 'Request rejected and user notified via DM' : 'Request rejected but could not send DM',
    });
  } catch (err) { next(err); }
});

// DELETE /admin/requests/:id
router.delete('/requests/:id', async (req, res, next) => {
  try {
    const result = await db.run('DELETE FROM api_requests WHERE id = $1', [req.params.id]);
    if (result.rowCount === 0) return res.status(404).json({ error: 'Request not found' });
    ws.broadcast('data:changed', { section: 'requests' });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── Database Export ──────────────────────────────────────────────────────────
// GET /admin/export
// Streams the entire database as a single JSON file download.
// Each table is written sequentially to avoid loading all 180k+ rows at once.
router.get('/export', async (req, res, next) => {
  try {
    const date     = new Date().toISOString().slice(0, 10);
    const filename = `shield-export-${date}.json`;

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const sections = [
      // key displayed in JSON           SQL to run
      ['flaggedPlayers',  'SELECT roblox_id, roblox_username, reason, flagged_by, source, flagged_at FROM flagged_players ORDER BY flagged_at DESC'],
      ['discordFlagged',  'SELECT * FROM discord_flagged ORDER BY flagged_at DESC'],
      ['watchedGroups',   'SELECT * FROM watched_groups ORDER BY added_at DESC'],
      ['watchedServers',  'SELECT * FROM watched_servers'],
      ['sassFindings',    'SELECT * FROM sass_findings ORDER BY found_at DESC'],
      ['scanLogs',        'SELECT * FROM scan_logs ORDER BY started_at DESC LIMIT 2000'],
      ['apiKeys',         'SELECT id, name, is_admin, is_active, created_at FROM api_keys ORDER BY created_at DESC'],
    ];

    res.write('{\n');
    res.write(`  "exportedAt": ${JSON.stringify(new Date().toISOString())},\n`);
    res.write(`  "version": "1.0",\n`);

    for (let i = 0; i < sections.length; i++) {
      const [key, sql] = sections[i];
      const rows  = await db.getAll(sql);
      const comma = i < sections.length - 1 ? ',' : '';
      const pretty = JSON.stringify(rows, null, 2).replace(/\n/g, '\n  ');
      res.write(`  ${JSON.stringify(key)}: ${pretty}${comma}\n`);
    }

    res.write('}');
    res.end();
    logger.info(`[Admin] Database exported (${req.ip})`);
  } catch (err) { next(err); }
});

module.exports = router;
