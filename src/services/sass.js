'use strict';

/**
 * SASS - Shield Automatic Search System
 * Automatically discovers suspicious users and groups through network analysis.
 */

const axios = require('axios');
const db = require('../database');
const logger = require('../utils/logger');

const ROBLOX_API = 'https://users.roblox.com/v1';
const FRIENDS_API = 'https://friends.roblox.com/v1';
const GROUPS_API = 'https://groups.roblox.com/v1';

// Suspicious keywords for bio scanning (lowercase)
const BIO_KEYWORDS = [
  'condo', 'c0ndo', 'c0nd0', 'condos',
  'r34', 'rule34', 'rule 34',
  'nsfw', 'n5fw', 'nsfv',
  '18+', '18 +', 'adults only',
  'scented', 'scentedcon', 'scented con',
  'r63', 'r 63',
  'morph', 'morphs',
  'e-girl', 'egirl', 'e-boy', 'eboy',
  'edating', 'e-dating', 'e dating',
  'slender', 'slenders',
  'cnp', 'copy and paste',
  'discord.gg', 'dsc.gg', 'discord gg',
  'private games', 'private game',
  'dm for', 'dm me for',
  'selling', 'sell acc',
];

// ─── Helper Functions ────────────────────────────────────────────────────────

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function getFlaggedUserSample(limit = 50) {
  const users = await db.getAll(
    `SELECT roblox_id, roblox_username FROM flagged_players
     ORDER BY RANDOM()
     LIMIT $1`,
    [limit]
  );
  return users;
}

async function getUserFriends(userId) {
  try {
    const res = await axios.get(`${FRIENDS_API}/users/${userId}/friends`, {
      timeout: 10000,
    });
    return res.data.data || [];
  } catch (err) {
    logger.debug(`[SASS] Failed to get friends for ${userId}: ${err.message}`);
    return [];
  }
}

async function getUserGroups(userId) {
  try {
    const res = await axios.get(`${GROUPS_API}/users/${userId}/groups/roles`, {
      timeout: 10000,
    });
    return res.data.data || [];
  } catch (err) {
    logger.debug(`[SASS] Failed to get groups for ${userId}: ${err.message}`);
    return [];
  }
}

async function getGroupMembers(groupId, limit = 100) {
  try {
    const res = await axios.get(`${GROUPS_API}/groups/${groupId}/users?limit=${limit}`, {
      timeout: 10000,
    });
    return res.data.data || [];
  } catch (err) {
    logger.debug(`[SASS] Failed to get members for group ${groupId}: ${err.message}`);
    return [];
  }
}

async function getUserProfile(userId) {
  try {
    const res = await axios.get(`${ROBLOX_API}/users/${userId}`, {
      timeout: 10000,
    });
    return res.data || null;
  } catch (err) {
    logger.debug(`[SASS] Failed to get profile for ${userId}: ${err.message}`);
    return null;
  }
}

function checkBioKeywords(bio) {
  if (!bio || typeof bio !== 'string') return [];
  const lowerBio = bio.toLowerCase();
  const foundKeywords = [];

  for (const keyword of BIO_KEYWORDS) {
    if (lowerBio.includes(keyword)) {
      foundKeywords.push(keyword);
    }
  }

  return foundKeywords;
}

async function isUserFlagged(userId) {
  const result = await db.getOne(
    'SELECT 1 FROM flagged_players WHERE roblox_id = $1',
    [String(userId)]
  );
  return !!result;
}

async function isGroupWatched(groupId) {
  const result = await db.getOne(
    'SELECT 1 FROM watched_groups WHERE group_id = $1',
    [String(groupId)]
  );
  return !!result;
}

async function findingExists(type, targetId) {
  const result = await db.getOne(
    'SELECT 1 FROM sass_findings WHERE type = $1 AND target_id = $2',
    [type, String(targetId)]
  );
  return !!result;
}

async function saveFinding(type, targetId, targetName, reason, confidence, sourceInfo) {
  try {
    await db.run(
      `INSERT INTO sass_findings (type, target_id, target_name, reason, confidence, source_info)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (type, target_id) DO UPDATE SET
         reason = EXCLUDED.reason,
         confidence = EXCLUDED.confidence,
         source_info = EXCLUDED.source_info,
         found_at = NOW(),
         status = 'pending'`,
      [type, String(targetId), targetName, reason, confidence, JSON.stringify(sourceInfo)]
    );
    return true;
  } catch (err) {
    logger.error(`[SASS] Failed to save finding: ${err.message}`);
    return false;
  }
}

// ─── Main Search Functions ───────────────────────────────────────────────────

/**
 * Analyze friends of flagged users to find suspicious accounts
 */
async function analyzeUserNetworks(sampleSize = 30) {
  logger.info(`[SASS] Starting user network analysis (sample: ${sampleSize})`);

  const flaggedUsers = await getFlaggedUserSample(sampleSize);
  const suspiciousUsers = new Map(); // userId -> { name, flaggedFriends: [], confidence }

  for (const user of flaggedUsers) {
    await sleep(500); // Rate limiting

    const friends = await getUserFriends(user.roblox_id);

    for (const friend of friends) {
      // Skip if already flagged
      if (await isUserFlagged(friend.id)) continue;

      const existing = suspiciousUsers.get(friend.id);
      if (existing) {
        existing.flaggedFriends.push(user.roblox_username || user.roblox_id);
        existing.confidence = Math.min(100, existing.confidence + 15);
      } else {
        suspiciousUsers.set(friend.id, {
          name: friend.name,
          flaggedFriends: [user.roblox_username || user.roblox_id],
          confidence: 20,
        });
      }
    }
  }

  // Save findings for users with multiple flagged friends
  let savedCount = 0;
  for (const [userId, data] of suspiciousUsers) {
    if (data.flaggedFriends.length >= 3) {
      const reason = `Connected to ${data.flaggedFriends.length} flagged users`;
      const saved = await saveFinding(
        'user',
        userId,
        data.name,
        reason,
        data.confidence,
        { flaggedConnections: data.flaggedFriends.slice(0, 10) }
      );
      if (saved) savedCount++;
    }
  }

  logger.info(`[SASS] User network analysis complete. Found ${savedCount} suspicious users.`);
  return savedCount;
}

/**
 * Analyze groups that flagged users belong to
 */
async function analyzeGroupMemberships(sampleSize = 30) {
  logger.info(`[SASS] Starting group membership analysis (sample: ${sampleSize})`);

  const flaggedUsers = await getFlaggedUserSample(sampleSize);
  const groupStats = new Map(); // groupId -> { name, flaggedMembers: [], totalChecked }

  for (const user of flaggedUsers) {
    await sleep(500); // Rate limiting

    const groups = await getUserGroups(user.roblox_id);

    for (const groupData of groups) {
      const group = groupData.group;
      if (!group) continue;

      // Skip already watched groups
      if (await isGroupWatched(group.id)) continue;

      const existing = groupStats.get(group.id);
      if (existing) {
        existing.flaggedMembers.push(user.roblox_username || user.roblox_id);
      } else {
        groupStats.set(group.id, {
          name: group.name,
          flaggedMembers: [user.roblox_username || user.roblox_id],
          memberCount: group.memberCount || 0,
        });
      }
    }
  }

  // Save findings for groups with multiple flagged members
  let savedCount = 0;
  for (const [groupId, data] of groupStats) {
    if (data.flaggedMembers.length >= 3) {
      const percentage = data.memberCount > 0
        ? Math.round((data.flaggedMembers.length / Math.min(data.memberCount, sampleSize)) * 100)
        : 0;

      const confidence = Math.min(100, 20 + (data.flaggedMembers.length * 10) + (percentage > 20 ? 20 : 0));

      const reason = `${data.flaggedMembers.length} flagged users found in this group`;

      const saved = await saveFinding(
        'group',
        groupId,
        data.name,
        reason,
        confidence,
        {
          flaggedMembers: data.flaggedMembers.slice(0, 10),
          totalMembers: data.memberCount,
        }
      );
      if (saved) savedCount++;
    }
  }

  logger.info(`[SASS] Group analysis complete. Found ${savedCount} suspicious groups.`);
  return savedCount;
}

/**
 * Scan bios of friends of flagged users for suspicious keywords
 */
async function scanBiosForKeywords(sampleSize = 20) {
  logger.info(`[SASS] Starting bio keyword scan (sample: ${sampleSize})`);

  const flaggedUsers = await getFlaggedUserSample(sampleSize);
  const checkedUsers = new Set();
  let savedCount = 0;

  for (const user of flaggedUsers) {
    await sleep(500);

    const friends = await getUserFriends(user.roblox_id);

    for (const friend of friends.slice(0, 30)) { // Limit friends per user
      // Skip if already checked or flagged
      if (checkedUsers.has(friend.id)) continue;
      if (await isUserFlagged(friend.id)) continue;
      if (await findingExists('user', friend.id)) continue;

      checkedUsers.add(friend.id);

      await sleep(300);
      const profile = await getUserProfile(friend.id);
      if (!profile || !profile.description) continue;

      const foundKeywords = checkBioKeywords(profile.description);
      if (foundKeywords.length === 0) continue;

      // Calculate confidence based on number of keywords found
      const confidence = Math.min(100, 50 + (foundKeywords.length * 15));

      const reason = `Suspicious bio keywords: ${foundKeywords.slice(0, 5).join(', ')}`;

      const saved = await saveFinding(
        'user',
        friend.id,
        friend.name,
        reason,
        confidence,
        {
          keywords: foundKeywords,
          bioPreview: profile.description.substring(0, 200),
          connectedTo: user.roblox_username || user.roblox_id,
        }
      );

      if (saved) {
        savedCount++;
        logger.debug(`[SASS] Found suspicious bio: ${friend.name} (${foundKeywords.join(', ')})`);
      }
    }
  }

  logger.info(`[SASS] Bio scan complete. Found ${savedCount} users with suspicious bios.`);
  return savedCount;
}

/**
 * Deep analyze a specific group to find more flagged users
 */
async function deepAnalyzeGroup(groupId) {
  logger.info(`[SASS] Deep analyzing group ${groupId}`);

  const members = await getGroupMembers(groupId, 100);
  let flaggedCount = 0;
  const flaggedMembers = [];
  const suspiciousMembers = [];

  for (const member of members) {
    if (await isUserFlagged(member.user.userId)) {
      flaggedCount++;
      flaggedMembers.push(member.user.username);
    } else {
      // Check if this user has flagged friends
      await sleep(300);
      const friends = await getUserFriends(member.user.userId);
      let flaggedFriendCount = 0;

      for (const friend of friends.slice(0, 50)) {
        if (await isUserFlagged(friend.id)) {
          flaggedFriendCount++;
        }
      }

      if (flaggedFriendCount >= 2) {
        suspiciousMembers.push({
          id: member.user.userId,
          name: member.user.username,
          flaggedFriendCount,
        });
      }
    }
  }

  // Save findings for suspicious members
  let savedCount = 0;
  for (const user of suspiciousMembers) {
    const reason = `Member of suspicious group, connected to ${user.flaggedFriendCount} flagged users`;
    const saved = await saveFinding(
      'user',
      user.id,
      user.name,
      reason,
      Math.min(100, 40 + (user.flaggedFriendCount * 10)),
      { groupId, flaggedConnections: user.flaggedFriendCount }
    );
    if (saved) savedCount++;
  }

  return {
    totalMembers: members.length,
    flaggedCount,
    flaggedMembers,
    newFindings: savedCount,
  };
}

/**
 * Run a full SASS scan
 */
async function runFullScan(options = {}) {
  const { userSampleSize = 30, groupSampleSize = 30, bioSampleSize = 20 } = options;

  logger.info('[SASS] Starting full scan');

  const results = {
    usersFound: 0,
    groupsFound: 0,
    biosFound: 0,
    startedAt: new Date(),
    completedAt: null,
  };

  try {
    results.usersFound = await analyzeUserNetworks(userSampleSize);
    await sleep(2000);
    results.groupsFound = await analyzeGroupMemberships(groupSampleSize);
    await sleep(2000);
    results.biosFound = await scanBiosForKeywords(bioSampleSize);
    results.completedAt = new Date();

    logger.info(`[SASS] Full scan complete. Users: ${results.usersFound}, Groups: ${results.groupsFound}, Bios: ${results.biosFound}`);
  } catch (err) {
    logger.error(`[SASS] Scan failed: ${err.message}`);
    throw err;
  }

  return results;
}

// ─── Finding Management ──────────────────────────────────────────────────────

async function getFindings(status = 'pending', limit = 50) {
  const findings = await db.getAll(
    `SELECT * FROM sass_findings
     WHERE status = $1
     ORDER BY confidence DESC, found_at DESC
     LIMIT $2`,
    [status, limit]
  );
  return findings;
}

async function getFindingStats() {
  const [pending, approved, rejected] = await Promise.all([
    db.getOne("SELECT COUNT(*) AS n FROM sass_findings WHERE status = 'pending'"),
    db.getOne("SELECT COUNT(*) AS n FROM sass_findings WHERE status = 'approved'"),
    db.getOne("SELECT COUNT(*) AS n FROM sass_findings WHERE status = 'rejected'"),
  ]);

  return {
    pending: parseInt(pending.n),
    approved: parseInt(approved.n),
    rejected: parseInt(rejected.n),
  };
}

async function approveFinding(findingId, reviewedBy) {
  const finding = await db.getOne('SELECT * FROM sass_findings WHERE id = $1', [findingId]);
  if (!finding) throw new Error('Finding not found');
  if (finding.status !== 'pending') throw new Error('Finding already processed');

  await db.transaction(async (client) => {
    // Update finding status
    await client.query(
      `UPDATE sass_findings SET status = 'approved', reviewed_at = NOW(), reviewed_by = $1 WHERE id = $2`,
      [reviewedBy, findingId]
    );

    if (finding.type === 'user') {
      // Flag the user
      await client.query(
        `INSERT INTO flagged_players (roblox_id, roblox_username, reason, flagged_by, source)
         VALUES ($1, $2, $3, $4, 'sass')
         ON CONFLICT (roblox_id) DO UPDATE SET
           reason = EXCLUDED.reason,
           flagged_by = EXCLUDED.flagged_by`,
        [finding.target_id, finding.target_name, finding.reason, reviewedBy]
      );
    } else if (finding.type === 'group') {
      // Add to watched groups
      await client.query(
        `INSERT INTO watched_groups (group_id, group_name, added_by, scan_reason, auto_rescan)
         VALUES ($1, $2, $3, $4, TRUE)
         ON CONFLICT (group_id) DO NOTHING`,
        [finding.target_id, finding.target_name, reviewedBy, finding.reason]
      );
    }
  });

  logger.info(`[SASS] Finding ${findingId} approved by ${reviewedBy}`);
  return finding;
}

async function rejectFinding(findingId, reviewedBy) {
  const result = await db.run(
    `UPDATE sass_findings SET status = 'rejected', reviewed_at = NOW(), reviewed_by = $1
     WHERE id = $2 AND status = 'pending'`,
    [reviewedBy, findingId]
  );

  if (result.rowCount === 0) throw new Error('Finding not found or already processed');

  logger.info(`[SASS] Finding ${findingId} rejected by ${reviewedBy}`);
}

async function bulkApprove(findingIds, reviewedBy) {
  let approved = 0;
  for (const id of findingIds) {
    try {
      await approveFinding(id, reviewedBy);
      approved++;
    } catch (err) {
      logger.warn(`[SASS] Failed to approve finding ${id}: ${err.message}`);
    }
  }
  return approved;
}

async function bulkReject(findingIds, reviewedBy) {
  const result = await db.run(
    `UPDATE sass_findings SET status = 'rejected', reviewed_at = NOW(), reviewed_by = $1
     WHERE id = ANY($2) AND status = 'pending'`,
    [reviewedBy, findingIds]
  );
  return result.rowCount;
}

module.exports = {
  runFullScan,
  analyzeUserNetworks,
  analyzeGroupMemberships,
  scanBiosForKeywords,
  deepAnalyzeGroup,
  getFindings,
  getFindingStats,
  approveFinding,
  rejectFinding,
  bulkApprove,
  bulkReject,
};
