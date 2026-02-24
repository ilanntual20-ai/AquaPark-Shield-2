'use strict';

const axios  = require('axios');
const db     = require('../database');
const logger = require('../utils/logger');

const ROBLOX_GROUPS_API = 'https://groups.roblox.com';
const PAGE_SIZE         = 100;   // max allowed by Roblox API
const REQUEST_DELAY_MS  = 600;   // polite delay between pages
const RATE_LIMIT_WAIT   = 5_000; // back-off when 429'd

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Roblox API helpers ───────────────────────────────────────────────────────

async function getGroupInfo(groupId) {
  const res = await axios.get(`${ROBLOX_GROUPS_API}/v1/groups/${groupId}`, { timeout: 10_000 });
  return res.data; // { id, name, memberCount, ... }
}

/**
 * Generator-like function that pages through all members of a Roblox group.
 * Calls onProgress(total) after each page.
 * Returns a flat array of { userId, username, displayName }.
 */
async function fetchAllGroupMembers(groupId, onProgress) {
  const members = [];
  let cursor    = '';

  do {
    const url = `${ROBLOX_GROUPS_API}/v1/groups/${groupId}/users`
              + `?limit=${PAGE_SIZE}&sortOrder=Asc`
              + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');

    let res;
    try {
      res = await axios.get(url, { timeout: 15_000 });
    } catch (err) {
      if (err.response?.status === 429) {
        logger.warn(`Rate-limited by Roblox API — waiting ${RATE_LIMIT_WAIT}ms`, { groupId });
        await sleep(RATE_LIMIT_WAIT);
        continue; // retry same cursor
      }
      throw err;
    }

    const { data, nextPageCursor } = res.data;

    for (const entry of data) {
      members.push({
        userId:      String(entry.user.userId),
        username:    entry.user.username,
        displayName: entry.user.displayName,
      });
    }

    cursor = nextPageCursor || '';
    if (onProgress) onProgress(members.length);

    await sleep(REQUEST_DELAY_MS);
  } while (cursor);

  return members;
}

// ─── Public: scan a group ─────────────────────────────────────────────────────

/**
 * Scans all members of a Roblox group and flags them in the database.
 * Returns { scanId, groupName, totalFlagged }.
 * Fires and returns immediately with the scan log ID; heavy work runs inline
 * (caller should run this in a background promise when needed).
 */
async function scanGroup(groupId, flaggedBy = 'system') {
  const { lastInsertRowid: scanId } = db.prepare(`
    INSERT INTO scan_logs (scan_type, target_id, status)
    VALUES ('roblox_group', ?, 'running')
  `).run(String(groupId));

  let groupName = String(groupId);

  try {
    logger.info(`[RobloxScanner] Starting scan of group ${groupId}`);

    // Attempt to get a human-readable group name
    try {
      const info = await getGroupInfo(groupId);
      groupName  = info.name;
    } catch (e) {
      logger.warn(`[RobloxScanner] Could not fetch group info for ${groupId}`, { error: e.message });
    }

    db.prepare("UPDATE scan_logs SET target_name = ? WHERE id = ?").run(groupName, scanId);

    // Fetch every member (paginated)
    const members = await fetchAllGroupMembers(groupId, (n) => {
      logger.debug(`[RobloxScanner] ...${n} members fetched so far (group ${groupId})`);
    });

    logger.info(`[RobloxScanner] ${members.length} members fetched — writing to DB`);

    // Bulk-upsert into flagged_players inside a transaction
    const upsert = db.prepare(`
      INSERT INTO flagged_players (roblox_id, roblox_username, reason, flagged_by, source)
      VALUES (?, ?, ?, ?, 'roblox_group')
      ON CONFLICT(roblox_id) DO UPDATE SET
        roblox_username = excluded.roblox_username,
        reason          = CASE
          WHEN source = 'manual' THEN excluded.reason
          ELSE reason
        END
    `);

    const bulkInsert = db.transaction((rows) => {
      const reason = `Member of flagged Roblox group: ${groupName}`;
      for (const m of rows) {
        upsert.run(m.userId, m.username, reason, flaggedBy);
      }
    });

    bulkInsert(members);

    // Upsert the watched_groups record
    db.prepare(`
      INSERT INTO watched_groups (group_id, group_name, last_scanned, member_count, added_by)
      VALUES (?, ?, datetime('now'), ?, ?)
      ON CONFLICT(group_id) DO UPDATE SET
        group_name   = excluded.group_name,
        last_scanned = excluded.last_scanned,
        member_count = excluded.member_count
    `).run(String(groupId), groupName, members.length, flaggedBy);

    // Mark scan complete
    db.prepare(`
      UPDATE scan_logs
      SET status = 'completed', total_found = ?, completed_at = datetime('now'), target_name = ?
      WHERE id = ?
    `).run(members.length, groupName, scanId);

    logger.info(`[RobloxScanner] Scan complete — "${groupName}": ${members.length} players flagged`);
    return { scanId, groupName, totalFlagged: members.length };

  } catch (err) {
    db.prepare(`
      UPDATE scan_logs
      SET status = 'failed', error_message = ?, completed_at = datetime('now')
      WHERE id = ?
    `).run(err.message, scanId);

    logger.error(`[RobloxScanner] Scan failed for group ${groupId}`, { error: err.message });
    throw err;
  }
}

module.exports = { scanGroup, getGroupInfo };
