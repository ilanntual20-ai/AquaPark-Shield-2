'use strict';

const axios  = require('axios');
const db     = require('../database');
const logger = require('../utils/logger');
const ws     = require('../ws');

const ROBLOX_GROUPS_API = 'https://groups.roblox.com';
const PAGE_SIZE         = 100;
const REQUEST_DELAY_MS  = 600;
const RATE_LIMIT_WAIT   = 5_000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function getGroupInfo(groupId, cookie = null) {
  const headers = {};
  if (cookie) headers.Cookie = `.ROBLOSECURITY=${cookie}`;

  const res = await axios.get(`${ROBLOX_GROUPS_API}/v1/groups/${groupId}`, {
    timeout: 10_000,
    headers,
  });
  return res.data;
}

function robloxErrMsg(err) {
  const body   = err.response?.data;
  const rblMsg = body?.errors?.[0]?.message ?? body?.message ?? null;
  if (rblMsg) return `Roblox: ${rblMsg}`;
  if (err.response?.status) return `HTTP ${err.response.status}`;
  if (err.code === 'ECONNABORTED') return 'Request timed out';
  if (err.code === 'ENOTFOUND')    return 'DNS lookup failed — cannot reach Roblox API';
  if (err.code === 'ECONNREFUSED') return 'Connection refused';
  return err.code ? `Network error: ${err.code}` : err.message;
}

async function fetchAllGroupMembers(groupId, onProgress, cookie = null) {
  const members = [];
  let cursor    = '';

  const headers = {};
  if (cookie) headers.Cookie = `.ROBLOSECURITY=${cookie}`;

  do {
    const url = `${ROBLOX_GROUPS_API}/v1/groups/${groupId}/users`
              + `?limit=${PAGE_SIZE}`
              + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');

    let res;
    try {
      res = await axios.get(url, { timeout: 15_000, headers });
    } catch (err) {
      const status = err.response?.status;
      if (status === 429) {
        logger.warn(`[RobloxScanner] Rate-limited — waiting ${RATE_LIMIT_WAIT}ms`);
        await sleep(RATE_LIMIT_WAIT);
        continue;
      }
      if (status === 403) throw new Error(`Group ${groupId} members list is private or requires login — ${robloxErrMsg(err)}`);
      if (status === 404) throw new Error(`Group ${groupId} does not exist on Roblox`);
      throw new Error(`Failed to fetch members for group ${groupId} — ${robloxErrMsg(err)}`);
    }

    const { data, nextPageCursor } = res.data;
    for (const entry of data) {
      members.push({
        userId:   String(entry.user.userId),
        username: entry.user.username,
      });
    }

    cursor = nextPageCursor || '';
    if (onProgress) onProgress(members.length);
    await sleep(REQUEST_DELAY_MS);
  } while (cursor);

  return members;
}

async function scanGroup(groupId, flaggedBy = 'system', scanReason = '', cookie = null) {
  // Create scan log and get its id via RETURNING
  const { rows: [{ id: scanId }] } = await db.run(
    "INSERT INTO scan_logs (scan_type, target_id, status, scan_reason) VALUES ('roblox_group', $1, 'running', $2) RETURNING id",
    [String(groupId), scanReason || null]
  );

  let groupName = String(groupId);

  try {
    logger.info(`[RobloxScanner] Starting scan of group ${groupId}${cookie ? ' (with cookie)' : ''}`);

    try {
      const info = await getGroupInfo(groupId, cookie);
      groupName  = info.name;
    } catch (e) {
      const status = e.response?.status;
      if (status === 400 || status === 404) {
        throw new Error(`Group ${groupId} does not exist on Roblox — check the ID and try again`);
      }
      logger.warn(`[RobloxScanner] Could not fetch group info for ${groupId}`, { error: e.message });
    }

    await db.run('UPDATE scan_logs SET target_name = $1 WHERE id = $2', [groupName, scanId]);
    ws.broadcast('scan:start', { scanId, groupId: String(groupId), groupName });

    const members = await fetchAllGroupMembers(groupId, (n) => {
      logger.debug(`[RobloxScanner] ${n} members fetched so far (group ${groupId})`);
      ws.broadcast('scan:progress', { scanId, groupId: String(groupId), groupName, count: n });
    }, cookie);

    logger.info(`[RobloxScanner] ${members.length} members fetched — writing to DB`);

    // Sort by userId before the transaction so all concurrent scans acquire
    // row locks in the same order — prevents deadlocks when two scans run in parallel.
    members.sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0));

    // Bulk upsert inside a transaction
    await db.transaction(async (client) => {
      const playerReason = scanReason
        ? `${scanReason} (Group: ${groupName})`
        : `Member of flagged Roblox group: ${groupName}`;
      for (const m of members) {
        await client.query(`
          INSERT INTO flagged_players (roblox_id, roblox_username, reason, flagged_by, source)
          VALUES ($1, $2, $3, $4, 'roblox_group')
          ON CONFLICT (roblox_id) DO UPDATE SET
            roblox_username = EXCLUDED.roblox_username,
            reason = CASE
              WHEN flagged_players.source = 'manual' THEN flagged_players.reason
              ELSE EXCLUDED.reason
            END
        `, [m.userId, m.username, playerReason, flaggedBy]);
      }
    });

    // Upsert watched_groups record
    await db.run(`
      INSERT INTO watched_groups (group_id, group_name, last_scanned, member_count, added_by, scan_reason)
      VALUES ($1, $2, NOW(), $3, $4, $5)
      ON CONFLICT (group_id) DO UPDATE SET
        group_name   = EXCLUDED.group_name,
        last_scanned = EXCLUDED.last_scanned,
        member_count = EXCLUDED.member_count,
        scan_reason  = COALESCE(EXCLUDED.scan_reason, watched_groups.scan_reason)
    `, [String(groupId), groupName, members.length, flaggedBy, scanReason || null]);

    await db.run(`
      UPDATE scan_logs
      SET status = 'completed', total_found = $1, completed_at = NOW(), target_name = $2
      WHERE id = $3
    `, [members.length, groupName, scanId]);

    ws.broadcast('scan:complete', { scanId, groupId: String(groupId), groupName, total: members.length });
    ws.broadcastStats();
    ws.broadcast('data:changed', { section: 'groups' });
    ws.broadcast('data:changed', { section: 'scans' });
    logger.info(`[RobloxScanner] Scan complete — "${groupName}": ${members.length} players flagged`);
    return { scanId, groupName, totalFlagged: members.length };

  } catch (err) {
    await db.run(`
      UPDATE scan_logs
      SET status = 'failed', error_message = $1, completed_at = NOW()
      WHERE id = $2
    `, [err.message, scanId]);

    ws.broadcast('scan:error', { scanId, groupId: String(groupId), error: err.message });
    logger.error(`[RobloxScanner] Scan failed for group ${groupId}`, { error: err.message });
    throw err;
  }
}

module.exports = { scanGroup, getGroupInfo };
