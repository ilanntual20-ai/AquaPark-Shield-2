'use strict';

const express = require('express');
const router  = express.Router();
const axios   = require('axios');

const db               = require('../database');
const { requireAdmin } = require('../middleware/auth');
const { adminLimiter } = require('../middleware/rateLimiter');
const logger           = require('../utils/logger');
const { lookupDiscordUser, getServerInfo, analyzeServerRisk } = require('../services/discordScanner');

router.use(adminLimiter, requireAdmin);

const API = {
  users:    'https://users.roblox.com',
  friends:  'https://friends.roblox.com',
  groups:   'https://groups.roblox.com',
  thumbs:   'https://thumbnails.roblox.com',
  presence: 'https://presence.roblox.com',
};

// Silently swallow errors so one failing endpoint doesn't kill the whole lookup
async function safe(fn) {
  try { return await fn(); } catch { return null; }
}

// POST /admin/lookup/group-risk
// Body: { groupId: string, roleId?: number, cookie?: string }
// Fetches ALL members (or filtered by role), cross-references against flagged_players,
// and returns a condo-likelihood percentage + risk level.
router.post('/group-risk', async (req, res, next) => {
  try {
    const { groupId, roleId, cookie } = req.body;
    if (!groupId || !/^\d+$/.test(String(groupId))) {
      return res.status(400).json({ error: 'A valid numeric groupId is required' });
    }

    const PAGE_SIZE = 100;
    const DELAY_MS  = 300;

    // Build headers with optional cookie
    const headers = {};
    if (cookie && typeof cookie === 'string' && cookie.trim()) {
      headers.Cookie = `.ROBLOSECURITY=${cookie.trim()}`;
    }

    // Fetch group info
    let groupName = String(groupId);
    let totalMemberCount = null;
    try {
      const infoRes = await axios.get(
        `${API.groups}/v1/groups/${groupId}`,
        { timeout: 8_000, headers }
      );
      groupName        = infoRes.data.name;
      totalMemberCount = infoRes.data.memberCount ?? null;
    } catch (e) {
      const s = e.response?.status;
      if (s === 404 || s === 400) return res.status(404).json({ error: `Group ${groupId} not found on Roblox` });
    }

    // Fetch group roles
    let roles = [];
    try {
      const rolesRes = await axios.get(
        `${API.groups}/v1/groups/${groupId}/roles`,
        { timeout: 8_000, headers }
      );
      roles = rolesRes.data.roles.map(r => ({ id: r.id, name: r.name, rank: r.rank, memberCount: r.memberCount }));
    } catch (e) {
      // Roles fetch failed, continue without
    }

    // Page through ALL members
    const members = [];
    let cursor    = '';

    do {
      const url = `${API.groups}/v1/groups/${groupId}/users?limit=${PAGE_SIZE}`
                + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
      let pageRes;
      try {
        pageRes = await axios.get(url, { timeout: 12_000, headers });
      } catch (e) {
        const s = e.response?.status;
        if (s === 429) {
          // Rate limited - wait and retry
          await new Promise(r => setTimeout(r, 5000));
          continue;
        }
        if (s === 403) return res.status(403).json({ error: `Group ${groupId} member list is private` });
        if (s === 404) return res.status(404).json({ error: `Group ${groupId} not found` });
        throw e;
      }

      for (const entry of pageRes.data.data) {
        members.push({
          id:       String(entry.user.userId),
          username: entry.user.username,
          roleId:   entry.role.id,
          roleName: entry.role.name,
          roleRank: entry.role.rank,
        });
      }
      cursor = pageRes.data.nextPageCursor || '';
      if (cursor) {
        await new Promise(r => setTimeout(r, DELAY_MS));
      }
    } while (cursor);

    // Filter by role if specified
    const filteredMembers = roleId
      ? members.filter(m => m.roleId === parseInt(roleId))
      : members;

    const memberIds = filteredMembers.map(m => m.id);

    // Cross-reference against DB
    const flaggedRows = memberIds.length > 0
      ? await db.getAll(
          'SELECT roblox_id, roblox_username, reason FROM flagged_players WHERE roblox_id = ANY($1::text[])',
          [memberIds]
        )
      : [];

    // Add role info to flagged members
    const memberMap = Object.fromEntries(filteredMembers.map(m => [m.id, m]));
    const flaggedWithRole = flaggedRows.map(f => ({
      ...f,
      roleName: memberMap[f.roblox_id]?.roleName ?? null,
      roleRank: memberMap[f.roblox_id]?.roleRank ?? null,
    }));

    const flaggedCount = flaggedRows.length;
    const percentage   = memberIds.length > 0
      ? Math.round((flaggedCount / memberIds.length) * 1000) / 10
      : 0;

    // Risk classification
    let risk;
    if      (percentage >= 40) risk = 'Very High';
    else if (percentage >= 20) risk = 'High';
    else if (percentage >= 5)  risk = 'Moderate';
    else                       risk = 'Low';

    res.json({
      groupId:         String(groupId),
      groupName,
      totalMemberCount,
      scannedMembers:  memberIds.length,
      filteredByRole:  roleId ? parseInt(roleId) : null,
      roles,
      flaggedCount,
      percentage,
      risk,
      flaggedMembers:  flaggedWithRole,
    });
  } catch (err) { next(err); }
});

// POST /admin/lookup/resolve-usernames
// Body: { usernames: string[] }
router.post('/resolve-usernames', async (req, res, next) => {
  try {
    const { usernames } = req.body;
    if (!Array.isArray(usernames) || usernames.length === 0) {
      return res.status(400).json({ error: '"usernames" must be a non-empty array' });
    }
    if (usernames.length > 100) {
      return res.status(400).json({ error: 'Maximum 100 usernames per request' });
    }

    const rblRes = await axios.post(
      `${API.users}/v1/usernames/users`,
      { usernames, excludeBannedUsers: false },
      { timeout: 10_000 }
    );

    const resolved = rblRes.data.data.map(u => ({
      requestedUsername: u.requestedUsername,
      username:          u.name,
      userId:            String(u.id),
    }));

    const foundSet = new Set(resolved.map(r => r.requestedUsername.toLowerCase()));
    const notFound = usernames.filter(u => !foundSet.has(u.toLowerCase()));

    res.json({ resolved, notFound });
  } catch (err) { next(err); }
});

// GET /admin/lookup/:robloxId
router.get('/:robloxId', async (req, res, next) => {
  try {
    const { robloxId } = req.params;
    if (!/^\d+$/.test(robloxId)) {
      return res.status(400).json({ error: 'Invalid Roblox ID — must be numeric' });
    }

    logger.info(`[Lookup] Fetching data for user ${robloxId}`);

    // Fire all Roblox API calls in parallel
    const [userRes, friendsRes, groupsRes, thumbRes, presenceRes] = await Promise.all([
      safe(() => axios.get(`${API.users}/v1/users/${robloxId}`, { timeout: 8_000 })),
      safe(() => axios.get(`${API.friends}/v1/users/${robloxId}/friends`, { timeout: 8_000 })),
      safe(() => axios.get(`${API.groups}/v1/users/${robloxId}/groups/roles`, { timeout: 8_000 })),
      safe(() => axios.get(
        `${API.thumbs}/v1/users/avatar-headshot?userIds=${robloxId}&size=150x150&format=Png`,
        { timeout: 8_000 }
      )),
      safe(() => axios.post(
        `${API.presence}/v1/presence/users`,
        { userIds: [parseInt(robloxId)] },
        { timeout: 8_000 }
      )),
    ]);

    if (!userRes) {
      return res.status(404).json({ error: `Roblox user ${robloxId} not found` });
    }

    const user      = userRes.data;
    const friends   = friendsRes?.data?.data   ?? [];
    const groups    = groupsRes?.data?.data    ?? [];
    const avatarUrl = thumbRes?.data?.data?.[0]?.imageUrl   ?? null;
    const presence  = presenceRes?.data?.userPresences?.[0] ?? null;

    // ── DB checks ────────────────────────────────────────────────────────────

    // Is this user flagged?
    const flagRecord = await db.getOne(
      'SELECT roblox_id, roblox_username, reason, source, flagged_at FROM flagged_players WHERE roblox_id = $1',
      [robloxId]
    );

    // Which friends are flagged?
    let flaggedFriendRows = [];
    if (friends.length > 0) {
      const ids = friends.map(f => String(f.id));
      flaggedFriendRows = await db.getAll(
        'SELECT roblox_id, roblox_username, reason FROM flagged_players WHERE roblox_id = ANY($1::text[])',
        [ids]
      );
    }
    const flaggedFriendMap = Object.fromEntries(flaggedFriendRows.map(r => [r.roblox_id, r]));

    // Which groups are on the watch list?
    let watchedGroupIds = new Set();
    if (groups.length > 0) {
      const gids = groups.map(g => String(g.group.id));
      const watched = await db.getAll(
        'SELECT group_id FROM watched_groups WHERE group_id = ANY($1::text[])',
        [gids]
      );
      watched.forEach(w => watchedGroupIds.add(w.group_id));
    }

    // ── Build response ───────────────────────────────────────────────────────
    res.json({
      user: {
        id:           String(user.id),
        username:     user.name,
        displayName:  user.displayName,
        description:  user.description || null,
        created:      user.created,
        isBanned:     user.isBanned ?? false,
        hasVerifiedBadge: user.hasVerifiedBadge ?? false,
        avatarUrl,
        lastOnline:      presence?.lastOnline      ?? null,
        presenceType:    presence?.userPresenceType ?? 0,
        lastLocation:    presence?.lastLocation     ?? null,
      },
      isFlagged: !!flagRecord,
      flagInfo:  flagRecord ?? null,
      friends: {
        total:        friends.length,
        flaggedCount: flaggedFriendRows.length,
        list: friends.map(f => {
          const hit = flaggedFriendMap[String(f.id)] ?? null;
          return {
            id:          String(f.id),
            username:    f.name,
            displayName: f.displayName,
            isFlagged:   !!hit,
            flagReason:  hit?.reason ?? null,
          };
        }),
      },
      groups: groups.map(g => ({
        id:          String(g.group.id),
        name:        g.group.name,
        memberCount: g.group.memberCount ?? null,
        role:        g.role.name,
        rank:        g.role.rank,
        isWatched:   watchedGroupIds.has(String(g.group.id)),
      })),
    });

  } catch (err) { next(err); }
});

// ─── POST /admin/lookup/discord-user ─────────────────────────────────────────
// Lookup a Discord user by ID
// Body: { discordId: string, userToken: string }
router.post('/discord-user', async (req, res, next) => {
  try {
    const { discordId, userToken } = req.body;

    if (!discordId || !/^\d+$/.test(String(discordId))) {
      return res.status(400).json({ error: 'A valid numeric discordId is required' });
    }

    if (!userToken || typeof userToken !== 'string') {
      return res.status(400).json({ error: 'A Discord user token is required' });
    }

    const result = await lookupDiscordUser(userToken.trim(), String(discordId));

    if (result.error) {
      return res.status(result.status || 500).json({ error: result.error });
    }

    res.json(result);
  } catch (err) {
    logger.error('[Lookup] Discord user lookup failed', { error: err.message });
    next(err);
  }
});

// ─── POST /admin/lookup/discord-server ───────────────────────────────────────
// Get Discord server info
// Body: { serverId: string, userToken: string }
router.post('/discord-server', async (req, res, next) => {
  try {
    const { serverId, userToken } = req.body;

    if (!serverId || !/^\d+$/.test(String(serverId))) {
      return res.status(400).json({ error: 'A valid numeric serverId is required' });
    }

    if (!userToken || typeof userToken !== 'string') {
      return res.status(400).json({ error: 'A Discord user token is required' });
    }

    const result = await getServerInfo(userToken.trim(), String(serverId));

    if (result.error) {
      return res.status(result.status || 500).json({ error: result.error });
    }

    // Check if server is watched
    const watched = await db.getOne(
      'SELECT * FROM watched_servers WHERE server_id = $1',
      [serverId]
    );

    res.json({
      ...result,
      isWatched: !!watched,
      watchInfo: watched || null,
    });
  } catch (err) {
    logger.error('[Lookup] Discord server lookup failed', { error: err.message });
    next(err);
  }
});

// ─── POST /admin/lookup/discord-server-risk ──────────────────────────────────
// Analyze Discord server risk
// Body: { serverId: string, userToken: string }
router.post('/discord-server-risk', async (req, res, next) => {
  try {
    const { serverId, userToken } = req.body;

    if (!serverId || !/^\d+$/.test(String(serverId))) {
      return res.status(400).json({ error: 'A valid numeric serverId is required' });
    }

    if (!userToken || typeof userToken !== 'string') {
      return res.status(400).json({ error: 'A Discord user token is required' });
    }

    const result = await analyzeServerRisk(userToken.trim(), String(serverId));

    if (result.error) {
      return res.status(500).json({ error: result.error });
    }

    res.json(result);
  } catch (err) {
    logger.error('[Lookup] Discord server risk analysis failed', { error: err.message });
    next(err);
  }
});

// ─── POST /admin/lookup/flag-discord-user ────────────────────────────────────
// Flag a Discord user
// Body: { discordId: string, username?: string, serverId?: string, serverName?: string, notes?: string }
router.post('/flag-discord-user', async (req, res, next) => {
  try {
    const { discordId, username, serverId, serverName, notes } = req.body;

    if (!discordId || !/^\d+$/.test(String(discordId))) {
      return res.status(400).json({ error: 'A valid numeric discordId is required' });
    }

    const by = req.apiKey?.name || 'admin';

    await db.run(`
      INSERT INTO discord_flagged (discord_id, discord_username, server_id, server_name, flagged_by, notes)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT (discord_id) DO UPDATE SET
        discord_username = COALESCE($2, discord_flagged.discord_username),
        server_id = COALESCE($3, discord_flagged.server_id),
        server_name = COALESCE($4, discord_flagged.server_name),
        notes = COALESCE($6, discord_flagged.notes)
    `, [discordId, username || null, serverId || null, serverName || null, by, notes || null]);

    res.json({ success: true, message: `Discord user ${discordId} flagged` });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
