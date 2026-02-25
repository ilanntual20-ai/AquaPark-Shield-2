'use strict';

const axios  = require('axios');
const db     = require('../database');
const logger = require('../utils/logger');
const { scanGroup } = require('./robloxScanner');

const API = {
  groups:  'https://groups.roblox.com',
  friends: 'https://friends.roblox.com',
};

const DELAY_MS = 400;

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/**
 * Quick discovery: analyze groups of recent flagged players
 */
async function runDiscovery() {
  // Create scan log immediately with "running" status
  const { rows: [{ id: scanId }] } = await db.run(
    "INSERT INTO scan_logs (scan_type, target_id, target_name, status) VALUES ('auto_discovery', 'system', 'Auto-Discovery', 'running') RETURNING id"
  );

  const stats = { groupsChecked: 0, groupsFound: 0, playersFlagged: 0 };

  try {
    logger.info('[Discovery] Starting run');

    // Get settings from DB
    const settings = await db.getAll('SELECT key, value FROM discovery_settings');
    const cfg = Object.fromEntries(settings.map(r => [r.key, r.value]));

    const sampleSize    = parseInt(cfg.sample_size) || 15;
    const riskThreshold = parseInt(cfg.risk_threshold) || 25;

    // Sample recent flagged players
    const players = await db.getAll(
      'SELECT roblox_id FROM flagged_players ORDER BY flagged_at DESC LIMIT $1',
      [sampleSize]
    );

    if (players.length === 0) {
      await db.run(
        "UPDATE scan_logs SET status = 'completed', total_found = 0, completed_at = NOW(), scan_reason = 'No flagged players to analyze' WHERE id = $1",
        [scanId]
      );
      return stats;
    }

    // Get already watched groups
    const watched = await db.getAll('SELECT group_id FROM watched_groups');
    const watchedSet = new Set(watched.map(g => g.group_id));
    const checkedSet = new Set();

    // Check each player's groups
    for (const player of players) {
      try {
        const res = await axios.get(
          `${API.groups}/v1/users/${player.roblox_id}/groups/roles`,
          { timeout: 8000 }
        );

        for (const g of res.data.data) {
          const groupId = String(g.group.id);

          // Skip if already watched or checked
          if (watchedSet.has(groupId) || checkedSet.has(groupId)) continue;
          if (g.group.memberCount < 20) continue;

          checkedSet.add(groupId);
          stats.groupsChecked++;

          // Quick risk check: sample first 100 members
          const membersRes = await axios.get(
            `${API.groups}/v1/groups/${groupId}/users?limit=100`,
            { timeout: 8000 }
          ).catch(() => null);

          if (!membersRes) continue;

          const memberIds = membersRes.data.data.map(m => String(m.user.userId));
          if (memberIds.length === 0) continue;

          const flagged = await db.getAll(
            'SELECT roblox_id FROM flagged_players WHERE roblox_id = ANY($1::text[])',
            [memberIds]
          );

          const riskPct = Math.round((flagged.length / memberIds.length) * 100);

          if (riskPct >= riskThreshold) {
            logger.info(`[Discovery] Found risky group: ${g.group.name} (${riskPct}%)`);
            stats.groupsFound++;

            // Auto-scan this group
            try {
              const result = await scanGroup(groupId, 'auto_discovery', `Auto-discovered: ${riskPct}% risk`);
              stats.playersFlagged += result.totalFlagged || 0;
            } catch (e) {
              logger.warn(`[Discovery] Failed to scan group ${groupId}: ${e.message}`);
            }
          }

          await sleep(DELAY_MS);
        }
      } catch (e) {
        // Player's groups might be private, continue
      }
      await sleep(DELAY_MS);
    }

    // Update scan log as completed
    await db.run(
      "UPDATE scan_logs SET status = 'completed', total_found = $1, completed_at = NOW(), scan_reason = $2 WHERE id = $3",
      [stats.playersFlagged, `Checked ${stats.groupsChecked} groups, found ${stats.groupsFound} risky`, scanId]
    );

    logger.info('[Discovery] Complete', stats);
    return stats;

  } catch (err) {
    await db.run(
      "UPDATE scan_logs SET status = 'failed', error_message = $1, completed_at = NOW() WHERE id = $2",
      [err.message, scanId]
    );
    logger.error('[Discovery] Failed', { error: err.message });
    throw err;
  }
}

async function getSettings() {
  return { sampleSize: 15, riskThreshold: 25 };
}

module.exports = { runDiscovery, getSettings };
