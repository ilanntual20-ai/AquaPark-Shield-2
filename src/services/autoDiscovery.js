'use strict';

const axios  = require('axios');
const db     = require('../database');
const logger = require('../utils/logger');
const { scanGroup } = require('./robloxScanner');

const API = {
  users:   'https://users.roblox.com',
  friends: 'https://friends.roblox.com',
  groups:  'https://groups.roblox.com',
};

const DELAY_MS         = 600;
const RATE_LIMIT_WAIT  = 5_000;
const SAMPLE_SIZE      = 50;    // How many flagged players to sample per run
const GROUP_SAMPLE_CAP = 300;   // Max members to sample for risk check
const RISK_THRESHOLD   = 25;    // % of flagged members to auto-flag group
const FRIEND_THRESHOLD = 3;     // Min flagged friends to flag a player

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function safe(fn) {
  try { return await fn(); } catch { return null; }
}

/**
 * Fetch user's groups from Roblox API
 */
async function getUserGroups(userId) {
  const res = await axios.get(
    `${API.groups}/v1/users/${userId}/groups/roles`,
    { timeout: 10_000 }
  );
  return res.data.data.map(g => ({
    id:          String(g.group.id),
    name:        g.group.name,
    memberCount: g.group.memberCount ?? 0,
  }));
}

/**
 * Fetch user's friends from Roblox API
 */
async function getUserFriends(userId) {
  const res = await axios.get(
    `${API.friends}/v1/users/${userId}/friends`,
    { timeout: 10_000 }
  );
  return res.data.data.map(f => ({
    id:       String(f.id),
    username: f.name,
  }));
}

/**
 * Calculate risk percentage for a group (sample-based)
 */
async function calculateGroupRisk(groupId) {
  const PAGE_SIZE = 100;
  const memberIds = [];
  let cursor = '';

  do {
    const url = `${API.groups}/v1/groups/${groupId}/users?limit=${PAGE_SIZE}`
              + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');

    let res;
    try {
      res = await axios.get(url, { timeout: 12_000 });
    } catch (err) {
      const status = err.response?.status;
      if (status === 429) {
        await sleep(RATE_LIMIT_WAIT);
        continue;
      }
      if (status === 403 || status === 404) return null; // Private or deleted
      throw err;
    }

    for (const entry of res.data.data) {
      memberIds.push(String(entry.user.userId));
    }
    cursor = res.data.nextPageCursor || '';

    if (memberIds.length >= GROUP_SAMPLE_CAP) break;
    if (cursor) await sleep(DELAY_MS);
  } while (cursor);

  if (memberIds.length === 0) return null;

  const flagged = await db.getAll(
    'SELECT roblox_id FROM flagged_players WHERE roblox_id = ANY($1::text[])',
    [memberIds]
  );

  return {
    sampled:    memberIds.length,
    flagged:    flagged.length,
    percentage: Math.round((flagged.length / memberIds.length) * 100),
  };
}

/**
 * Main discovery function: crawl from flagged players
 */
async function runDiscovery() {
  const startTime = Date.now();
  const stats = {
    playersAnalyzed:   0,
    groupsChecked:     0,
    groupsAutoFlagged: 0,
    friendsChecked:    0,
    friendsFlagged:    0,
  };

  logger.info('[AutoDiscovery] Starting discovery run');

  // Get sample of flagged players (prefer recently flagged)
  const flaggedSample = await db.getAll(`
    SELECT roblox_id, roblox_username
    FROM flagged_players
    ORDER BY flagged_at DESC
    LIMIT $1
  `, [SAMPLE_SIZE]);

  if (flaggedSample.length === 0) {
    logger.info('[AutoDiscovery] No flagged players to seed from');
    return stats;
  }

  // Get already-watched groups to avoid re-checking
  const watchedGroups = await db.getAll('SELECT group_id FROM watched_groups');
  const watchedSet = new Set(watchedGroups.map(g => g.group_id));

  // Track groups we've already checked this run
  const checkedGroups = new Set();
  // Track discovered high-risk groups
  const discoveredGroups = [];

  // ─── PHASE 1: Network Crawl (Groups) ─────────────────────────────────────────
  logger.info(`[AutoDiscovery] Phase 1: Analyzing groups of ${flaggedSample.length} flagged players`);

  for (const player of flaggedSample) {
    try {
      const groups = await safe(() => getUserGroups(player.roblox_id));
      if (!groups) continue;

      stats.playersAnalyzed++;

      for (const group of groups) {
        // Skip if already watched or checked
        if (watchedSet.has(group.id) || checkedGroups.has(group.id)) continue;
        checkedGroups.add(group.id);

        // Skip tiny groups (likely personal)
        if (group.memberCount < 20) continue;

        stats.groupsChecked++;

        const risk = await calculateGroupRisk(group.id);
        if (!risk) continue;

        logger.debug(`[AutoDiscovery] Group "${group.name}" (${group.id}): ${risk.percentage}% risk`);

        if (risk.percentage >= RISK_THRESHOLD) {
          discoveredGroups.push({
            id:         group.id,
            name:       group.name,
            risk:       risk.percentage,
            flagged:    risk.flagged,
            sampled:    risk.sampled,
          });
        }

        await sleep(DELAY_MS);
      }
    } catch (err) {
      logger.warn(`[AutoDiscovery] Error analyzing player ${player.roblox_id}`, { error: err.message });
    }

    await sleep(DELAY_MS);
  }

  // Auto-flag discovered high-risk groups
  for (const group of discoveredGroups) {
    try {
      logger.info(`[AutoDiscovery] Auto-flagging group "${group.name}" (${group.risk}% risk)`);
      await scanGroup(
        group.id,
        'auto_discovery',
        `Auto-discovered: ${group.risk}% of sampled members already flagged`
      );
      stats.groupsAutoFlagged++;
    } catch (err) {
      logger.error(`[AutoDiscovery] Failed to auto-flag group ${group.id}`, { error: err.message });
    }
    await sleep(2_000); // Longer delay between group scans
  }

  // ─── PHASE 2: Friend Chain Analysis ──────────────────────────────────────────
  logger.info('[AutoDiscovery] Phase 2: Friend chain analysis');

  // Get fresh sample for friend analysis
  const friendSample = await db.getAll(`
    SELECT roblox_id, roblox_username
    FROM flagged_players
    WHERE source = 'roblox_group'
    ORDER BY RANDOM()
    LIMIT $1
  `, [Math.floor(SAMPLE_SIZE / 2)]);

  // Collect all friends
  const friendCounts = new Map(); // friendId -> { count, username }

  for (const player of friendSample) {
    try {
      const friends = await safe(() => getUserFriends(player.roblox_id));
      if (!friends) continue;

      for (const friend of friends) {
        const existing = friendCounts.get(friend.id);
        if (existing) {
          existing.count++;
        } else {
          friendCounts.set(friend.id, { count: 1, username: friend.username });
        }
      }

      stats.friendsChecked += friends.length;
      await sleep(DELAY_MS);
    } catch (err) {
      logger.warn(`[AutoDiscovery] Error getting friends for ${player.roblox_id}`);
    }
  }

  // Flag friends who appear frequently
  const suspiciousFriends = [...friendCounts.entries()]
    .filter(([_, data]) => data.count >= FRIEND_THRESHOLD)
    .map(([id, data]) => ({ id, username: data.username, count: data.count }));

  if (suspiciousFriends.length > 0) {
    logger.info(`[AutoDiscovery] Found ${suspiciousFriends.length} suspicious friends (${FRIEND_THRESHOLD}+ connections)`);

    // Check which aren't already flagged
    const suspiciousIds = suspiciousFriends.map(f => f.id);
    const alreadyFlagged = await db.getAll(
      'SELECT roblox_id FROM flagged_players WHERE roblox_id = ANY($1::text[])',
      [suspiciousIds]
    );
    const alreadyFlaggedSet = new Set(alreadyFlagged.map(r => r.roblox_id));

    const toFlag = suspiciousFriends.filter(f => !alreadyFlaggedSet.has(f.id));

    if (toFlag.length > 0) {
      await db.transaction(async (client) => {
        for (const friend of toFlag) {
          await client.query(`
            INSERT INTO flagged_players (roblox_id, roblox_username, reason, flagged_by, source)
            VALUES ($1, $2, $3, 'auto_discovery', 'friend_chain')
            ON CONFLICT (roblox_id) DO NOTHING
          `, [
            friend.id,
            friend.username,
            `Auto-discovered: Friends with ${friend.count} flagged players`
          ]);
        }
      });
      stats.friendsFlagged = toFlag.length;
      logger.info(`[AutoDiscovery] Flagged ${toFlag.length} players via friend chain`);
    }
  }

  // Log discovery run
  const duration = Math.round((Date.now() - startTime) / 1000);
  await db.run(`
    INSERT INTO scan_logs (scan_type, target_id, target_name, total_found, status, completed_at, scan_reason)
    VALUES ('auto_discovery', 'system', 'Auto-Discovery Run', $1, 'completed', NOW(), $2)
  `, [
    stats.groupsAutoFlagged + stats.friendsFlagged,
    `Groups: ${stats.groupsAutoFlagged}, Friends: ${stats.friendsFlagged}, Duration: ${duration}s`
  ]);

  logger.info('[AutoDiscovery] Discovery complete', stats);
  return stats;
}

/**
 * Get current discovery settings
 */
async function getSettings() {
  return {
    sampleSize:      SAMPLE_SIZE,
    groupSampleCap:  GROUP_SAMPLE_CAP,
    riskThreshold:   RISK_THRESHOLD,
    friendThreshold: FRIEND_THRESHOLD,
  };
}

module.exports = {
  runDiscovery,
  getSettings,
  calculateGroupRisk,
};
