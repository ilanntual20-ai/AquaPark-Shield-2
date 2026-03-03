'use strict';

/**
 * SASS v2 - Shield Automatic Search System
 *
 * Redesigned with density-based group analysis and multi-signal user scoring.
 * Core principle: with 180k+ flagged users in the DB, we use our own database
 * as the primary detection signal — not tiny random samples.
 *
 * Old bug: confidence was based on flaggedCount / sampleSize (wrong)
 * New fix: density = flaggedInCheckedSample / checkedSampleSize (correct)
 *          A car group with 100k members where 6 flagged users happen to be
 *          members gets ~0% density → correctly ignored.
 */

const axios  = require('axios');
const db     = require('../database');
const logger = require('../utils/logger');
const ws     = require('../ws');
const { scanGroup } = require('./robloxScanner');

const API = {
  users:   'https://users.roblox.com/v1',
  friends: 'https://friends.roblox.com/v1',
  groups:  'https://groups.roblox.com/v1',
  games:   'https://games.roblox.com/v2',
  avatar:  'https://avatar.roblox.com/v1',
};

// ─── Signal Weights ───────────────────────────────────────────────────────────
// Each signal contributes to the confidence score (0–100).
const SIGNALS = {
  // Group signals
  GROUP_DENSITY_HIGH:    45,  // >30% of checked members are flagged
  GROUP_DENSITY_MED:     28,  // 15–30% density
  GROUP_DENSITY_LOW:     15,  // 8–15% density (only valid for small groups)
  GROUP_NAME_KEYWORD:    40,  // NSFW/condo keyword in the group name
  GROUP_DESC_KEYWORD:    25,  // NSFW/condo keyword in the group description
  GROUP_MANY_HITS:       15,  // Seen in sample 10+ times (bonus)
  GROUP_FEW_HITS:         8,  // Seen in sample 5–9 times (bonus)

  // User signals
  USER_DISCORD_LINK:     60,  // discord.gg / invite link in bio
  USER_NSFW_KEYWORDS:    50,  // Hard NSFW keywords in bio
  USER_SOFT_KEYWORDS:    20,  // Softer keywords (edating, morphs, etc.)
  USER_BAD_USERNAME:     30,  // Suspicious keyword in username
  USER_MANY_FLAGS:       40,  // 10+ flagged friends
  USER_SOME_FLAGS:       25,  // 5–9 flagged friends

  // Cluster signals (Phase 5)
  CLUSTER_MANY_PEERS:    35,  // 5+ mutual suspicious peers
  CLUSTER_SOME_PEERS:    22,  // 2–4 mutual suspicious peers
  CLUSTER_ONE_PEER:      12,  // 1 mutual suspicious peer

  // Caesar cipher evasion (Phase 3 bonus)
  USER_CAESAR_BIO:       40,  // NSFW keywords found after Caesar decode of bio

  // Game / avatar / follower signals (Phases 6–8)
  GAME_NSFW_KEYWORDS:    65,  // User CREATED a game with NSFW keyword
  AVATAR_KEYWORD_ITEM:   35,  // Equipped item name contains NSFW keyword
  AVATAR_KNOWN_ASSET:    50,  // Equipped item is a known suspicious asset ID
  FOLLOWER_MANY_FLAGS:   45,  // Followed by 8+ flagged users
  FOLLOWER_SOME_FLAGS:   28,  // Followed by 5–7 flagged users
  USER_NEW_ACCOUNT:      20,  // Account <30 days old + other signals (bonus)
};

// ─── Keyword Lists ────────────────────────────────────────────────────────────
const KEYWORDS_HARD = [
  'condo', 'c0ndo', 'c0nd0', 'condos', 'c0nd0s',
  'nsfw', 'n5fw', 'nsfv', 'n$fw',
  'r34', 'rule34', 'rule 34',
  '18+', 'adults only', 'adult only', 'adult content',
  'scented', 'scentedcon',
  'r63', 'r 63',
  'erp', 'e.r.p',
  'wl', 'whitelist', 'invite only', 'link in bio', 'telegram', 'read bio', '.gg/'
];

const KEYWORDS_SOFT = [
  'morph', 'morphs',
  'e-girl', 'egirl', 'e-boy', 'eboy',
  'edating', 'e-dating', 'e date',
  'private games', 'private game',
  'dm for', 'dm me for',
  'selling', 'sell acc',
  'slender', 'slenders',
  'cnp', 'copy and paste',
];

const KEYWORDS_DISCORD = [
  'discord.gg', 'dsc.gg', 'discord gg', 'discord.com/invite',
  'join my discord', 'join discord',
];

// Known suspicious morph/body-package asset IDs.
// Starts nearly empty — populated manually as findings are approved.
const SUSPICIOUS_ASSET_IDS = new Set([
  124224117222511,
  116804220803681,
  18268179280,
  123983419326582,
  78948831032145,
  18281424266,
  // add asset IDs here as they are confirmed, e.g.: 123456789
]);

// ─── Density Thresholds by Group Size ────────────────────────────────────────
// Larger groups need higher density because random overlap is more likely.
// A car group with 500k members and 20 flagged members is innocent (0.004%).
// A condo group with 500 members and 80 flagged members is very suspicious (16%).
const DENSITY_RULES = [
  // { maxMembers, minDensity (fraction), minAbsoluteHits }
  { maxMembers:    200, minDensity: 0.25, minAbsoluteHits: 3  },  // tiny  groups: 25%
  { maxMembers:   2000, minDensity: 0.18, minAbsoluteHits: 6  },  // small groups: 18%
  { maxMembers:  20000, minDensity: 0.12, minAbsoluteHits: 10 },  // mid   groups: 12%
  { maxMembers: 200000, minDensity: 0.08, minAbsoluteHits: 15 },  // large groups: 8%
  { maxMembers: Infinity, minDensity: 0.05, minAbsoluteHits: 20 },// huge  groups: 5%
];

function getDensityRule(memberCount) {
  return DENSITY_RULES.find(r => memberCount <= r.maxMembers) || DENSITY_RULES[DENSITY_RULES.length - 1];
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((resolve, reject) => {
    setTimeout(() => {
      if (scanState.aborting) {
        const e = new Error('SASS scan aborted for deployment pause');
        e.isAbort = true;
        reject(e);
      } else {
        resolve();
      }
    }, ms);
  });
}

function scanKeywords(text) {
  if (!text || typeof text !== 'string') return { hard: [], soft: [], discord: [] };
  const lower = text.toLowerCase();
  return {
    hard:    KEYWORDS_HARD.filter(k => lower.includes(k)),
    soft:    KEYWORDS_SOFT.filter(k => lower.includes(k)),
    discord: KEYWORDS_DISCORD.filter(k => lower.includes(k)),
  };
}

/** Shift every letter in `text` back by `shift` positions (Caesar decode). */
function decodeCaesar(text, shift) {
  return text.replace(/[a-zA-Z]/g, (ch) => {
    const base = ch >= 'a' ? 97 : 65;
    return String.fromCharCode(((ch.charCodeAt(0) - base - shift + 26) % 26) + base);
  });
}

/**
 * Try all 25 Caesar shifts on `text`.
 * Returns the shift with the most hard+discord keyword hits, or null if none.
 */
function scanCaesarCipher(text) {
  if (!text || typeof text !== 'string') return null;
  let best = null;
  for (let shift = 1; shift <= 25; shift++) {
    const decoded = decodeCaesar(text, shift);
    const kw      = scanKeywords(decoded);
    const hits    = kw.hard.length + kw.discord.length;
    if (hits === 0) continue;
    if (!best || hits > best.hits) {
      best = { shift, decoded, keywords: [...kw.hard, ...kw.discord], hits };
    }
  }
  return best;
}

async function getFlaggedUserSample(limit) {
  return db.getAll(
    `SELECT roblox_id, roblox_username
     FROM flagged_players
     ORDER BY RANDOM()
     LIMIT $1`,
    [limit]
  );
}

async function isUserFlagged(userId) {
  const r = await db.getOne(
    'SELECT 1 FROM flagged_players WHERE roblox_id = $1',
    [String(userId)]
  );
  return !!r;
}

async function isGroupWatched(groupId) {
  const r = await db.getOne(
    'SELECT 1 FROM watched_groups WHERE group_id = $1',
    [String(groupId)]
  );
  return !!r;
}

async function findingExists(type, targetId) {
  const r = await db.getOne(
    'SELECT 1 FROM sass_findings WHERE type = $1 AND target_id = $2',
    [type, String(targetId)]
  );
  return !!r;
}

async function saveFinding(type, targetId, targetName, reason, confidence, sourceInfo) {
  // Global filters: skip low-confidence and oversized groups
  if (Math.min(100, Math.round(confidence)) < 30) return false;
  if (type === 'group' && (sourceInfo?.totalMembers || 0) > 100_000) return false;

  try {
    await db.run(
      `INSERT INTO sass_findings (type, target_id, target_name, reason, confidence, source_info)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (type, target_id) DO UPDATE SET
         reason      = EXCLUDED.reason,
         confidence  = EXCLUDED.confidence,
         source_info = EXCLUDED.source_info,
         found_at    = NOW(),
         status      = 'pending'`,
      [type, String(targetId), targetName, reason, Math.min(100, Math.round(confidence)), JSON.stringify(sourceInfo)]
    );
    ws.broadcast('sass:finding', {
      type,
      targetId:   String(targetId),
      targetName,
      confidence: Math.min(100, Math.round(confidence)),
    });
    return true;
  } catch (err) {
    logger.error(`[SASS] saveFinding error: ${err.message}`);
    return false;
  }
}

// ─── API Wrappers ─────────────────────────────────────────────────────────────

async function fetchGroupInfo(groupId) {
  try {
    const r = await axios.get(`${API.groups}/groups/${groupId}`, { timeout: 10_000 });
    return r.data;
  } catch { return null; }
}

async function fetchUserGroups(userId) {
  try {
    const r = await axios.get(`${API.groups}/users/${userId}/groups/roles`, { timeout: 10_000 });
    return r.data.data || [];
  } catch { return []; }
}

async function fetchUserFriends(userId) {
  try {
    const r = await axios.get(`${API.friends}/users/${userId}/friends`, { timeout: 10_000 });
    return r.data.data || [];
  } catch { return []; }
}

async function fetchUserProfile(userId) {
  try {
    const r = await axios.get(`${API.users}/users/${userId}`, { timeout: 10_000 });
    return r.data;
  } catch { return null; }
}

async function fetchGroupMemberSample(groupId, limit = 100) {
  try {
    const r = await axios.get(`${API.groups}/groups/${groupId}/users?limit=${limit}`, { timeout: 10_000 });
    return r.data.data || [];
  } catch { return []; }
}

/**
 * Count how many of these userIds are in our flagged_players table.
 * Uses a single bulk DB query — fast and accurate.
 */
async function countFlaggedInBatch(userIds) {
  if (userIds.length === 0) return 0;
  const r = await db.getOne(
    'SELECT COUNT(*) AS n FROM flagged_players WHERE roblox_id = ANY($1::text[])',
    [userIds.map(String)]
  );
  return parseInt(r.n) || 0;
}

async function fetchUserGames(userId) {
  try {
    const r = await axios.get(`${API.games}/users/${userId}/games?sortOrder=Desc&limit=50`, { timeout: 10_000 });
    return r.data.data || [];
  } catch { return []; }
}

async function fetchUserAvatar(userId) {
  try {
    const r = await axios.get(`${API.avatar}/users/${userId}/avatar`, { timeout: 10_000 });
    return r.data || null;
  } catch { return null; }
}

async function fetchUserFollowers(userId) {
  try {
    const r = await axios.get(`${API.friends}/users/${userId}/followers?limit=100`, { timeout: 10_000 });
    return r.data.data || [];
  } catch { return []; }
}

// ─── Scan State ───────────────────────────────────────────────────────────────
// In-memory state updated live as runFullScan() progresses.
// Polled by GET /admin/sass/scan/status.
const scanState = {
  running:        false,
  paused:         false,  // true when paused for deployment
  aborting:       false,  // set by pauseScan() — next sleep() throws ABORT
  startedAt:      null,
  completedAt:    null,
  phase:          null,   // human-readable current phase name
  phaseNum:       0,      // 1–8
  totalPhases:    8,
  phasesComplete: [],     // [{ phase, phaseNum, result, durationMs }]
  results:        {},     // partial results accumulated so far
  error:          null,
};

function getScanState() {
  return { ...scanState, phasesComplete: [...scanState.phasesComplete] };
}

async function _phaseRun(num, name, fn) {
  scanState.phaseNum = num;
  scanState.phase    = name;
  ws.broadcast('sass:phase_start', { phaseNum: num, phase: name, totalPhases: 8 });
  const t0         = Date.now();
  const result     = await fn();
  const durationMs = Date.now() - t0;
  scanState.phasesComplete.push({ phase: name, phaseNum: num, result, durationMs });
  ws.broadcast('sass:phase_done', { phaseNum: num, phase: name, result, durationMs });
  return result;
}

/** Broadcast a granular activity log entry to all connected admins. */
function _activity(message, level = 'info') {
  ws.broadcast('sass:activity', { message, level });
}

// ─── Phase 1: Group Density Analysis ─────────────────────────────────────────
/**
 * Find suspicious groups using CORRECT density math.
 *
 * How it works:
 * 1. Sample a large number of flagged users (200+)
 * 2. Collect every unique group they belong to → frequency map
 * 3. For groups with enough hits: fetch 100 members from Roblox API
 * 4. Count how many of those 100 are in our DB (bulk query)
 * 5. density = dbFlaggedCount / checkedSampleCount  ← correct formula
 * 6. Apply size-aware thresholds (larger groups need higher density)
 *
 * Why this fixes the car group problem:
 * - Car group: 100k members, we sample 100 → 0–1 are flagged → density ~0% → skip
 * - Condo group: 800 members, we sample 100 → 40 are flagged → density 40% → flag
 */
async function analyzeGroupDensity(sampleSize = 250) {
  logger.info(`[SASS] Phase 1: Group density analysis (sample=${sampleSize})`);

  const flaggedUsers = await getFlaggedUserSample(sampleSize);
  if (flaggedUsers.length === 0) {
    logger.warn('[SASS] Phase 1: No flagged users found, skipping');
    return 0;
  }

  _activity(`Sampling ${flaggedUsers.length} flagged users — collecting group memberships…`, 'info');

  // Build frequency map: how many of our sampled flagged users are in each group
  const groupFreq = new Map(); // groupId → { name, memberCount, hitCount, foundVia[] }

  for (const user of flaggedUsers) {
    await sleep(350);
    _activity(`[@${user.roblox_username || user.roblox_id}] Fetching groups…`, 'check');
    const groups = await fetchUserGroups(user.roblox_id);

    for (const gd of groups) {
      const g = gd.group;
      if (!g?.id) continue;

      const gid = String(g.id);
      const existing = groupFreq.get(gid);
      if (existing) {
        existing.hitCount++;
        if (existing.foundVia.length < 20) {
          existing.foundVia.push(user.roblox_username || user.roblox_id);
        }
      } else {
        groupFreq.set(gid, {
          name:        g.name || gid,
          memberCount: g.memberCount || 0,
          hitCount:    1,
          foundVia:    [user.roblox_username || user.roblox_id],
        });
      }
    }
  }

  logger.info(`[SASS] Phase 1: ${groupFreq.size} unique groups found across sample`);
  _activity(`${groupFreq.size} unique groups collected — starting density analysis…`, 'info');

  let savedCount = 0;

  for (const [groupId, data] of groupFreq) {
    // Pre-filter: must appear at least 3 times in our sample
    if (data.hitCount < 3) continue;

    // Skip groups larger than 100k — too much noise, low reliability
    if (data.memberCount > 100_000) {
      _activity(`Skip "${data.name}" — too large (${(data.memberCount || 0).toLocaleString()} members)`, 'skip');
      continue;
    }

    // Skip already known groups
    if (await isGroupWatched(groupId)) continue;
    if (await findingExists('group', groupId)) continue;

    // Fetch a real member sample from Roblox to calculate density
    await sleep(450);
    const memberSample = await fetchGroupMemberSample(groupId, 100);
    if (memberSample.length < 5) continue; // Too few members to analyze

    const memberIds = memberSample.map(m => String(m.user.userId));

    // Single DB query: how many of these members are already flagged?
    const dbFlaggedCount = await countFlaggedInBatch(memberIds);

    // THE CORRECT FORMULA: flagged / checked (not flagged / sampleSize)
    const density = dbFlaggedCount / memberIds.length;

    // Apply size-aware thresholds
    const rule = getDensityRule(data.memberCount);
    if (density < rule.minDensity || dbFlaggedCount < rule.minAbsoluteHits) continue;

    // Fetch group info to check name + description keywords
    await sleep(350);
    const groupInfo  = await fetchGroupInfo(groupId);
    const nameKw     = scanKeywords(groupInfo?.name || data.name);
    const descKw     = scanKeywords(groupInfo?.description || '');

    // Build confidence from signals
    let confidence = 0;
    const reasons  = [];

    const densityPct = Math.round(density * 100);
    _activity(`"${data.name}" — ${densityPct}% density (${dbFlaggedCount}/${memberIds.length} flagged)`, densityPct >= 15 ? 'check' : 'skip');
    if (density >= 0.30) {
      confidence += SIGNALS.GROUP_DENSITY_HIGH;
      reasons.push(`${densityPct}% density (high)`);
    } else if (density >= 0.15) {
      confidence += SIGNALS.GROUP_DENSITY_MED;
      reasons.push(`${densityPct}% density`);
    } else {
      confidence += SIGNALS.GROUP_DENSITY_LOW;
      reasons.push(`${densityPct}% density (low, small group)`);
    }

    if (data.hitCount >= 10) {
      confidence += SIGNALS.GROUP_MANY_HITS;
      reasons.push(`${data.hitCount} hits in scan sample`);
    } else if (data.hitCount >= 5) {
      confidence += SIGNALS.GROUP_FEW_HITS;
    }

    const allNameKw = [...nameKw.hard, ...nameKw.discord];
    const allDescKw = [...descKw.hard, ...descKw.discord];

    if (allNameKw.length > 0) {
      confidence += SIGNALS.GROUP_NAME_KEYWORD;
      reasons.push(`Name keywords: ${allNameKw.slice(0, 3).join(', ')}`);
    }
    if (allDescKw.length > 0) {
      confidence += SIGNALS.GROUP_DESC_KEYWORD;
      reasons.push(`Desc keywords: ${allDescKw.slice(0, 3).join(', ')}`);
    }

    if (confidence < 20) continue;

    const reason = reasons.join(' | ');
    const saved = await saveFinding('group', groupId, data.name, reason, confidence, {
      density:          densityPct,
      dbFlaggedInCheck: dbFlaggedCount,
      checkedSample:    memberIds.length,
      totalMembers:     data.memberCount,
      sampleHits:       data.hitCount,
      foundVia:         data.foundVia.slice(0, 10),
      keywords:         [...allNameKw, ...allDescKw].slice(0, 5),
    });

    if (saved) {
      savedCount++;
      logger.info(`[SASS] Group found: "${data.name}" (${densityPct}% density, confidence=${Math.min(100, confidence)})`);
      _activity(`★ "${data.name}" saved — ${densityPct}% density, ${Math.min(100, confidence)}% confidence`, 'hit');
    }
  }

  logger.info(`[SASS] Phase 1 complete: ${savedCount} suspicious groups`);
  return savedCount;
}

// ─── Phase 2: Group Keyword Scanner ──────────────────────────────────────────
/**
 * Directly scan group names and descriptions for NSFW/condo keywords.
 * Groups with explicit keywords in their name or description are flagged
 * regardless of member density — the name alone is enough signal.
 *
 * Does NOT duplicate Phase 1 work: skips groups already processed.
 */
async function scanGroupKeywords(sampleSize = 150) {
  logger.info(`[SASS] Phase 2: Group keyword scan (sample=${sampleSize})`);

  const flaggedUsers  = await getFlaggedUserSample(sampleSize);
  const checkedGroups = new Set();
  let savedCount      = 0;

  for (const user of flaggedUsers) {
    await sleep(350);
    _activity(`[@${user.roblox_username || user.roblox_id}] Checking groups for keywords…`, 'check');
    const groups = await fetchUserGroups(user.roblox_id);

    for (const gd of groups) {
      const g = gd.group;
      if (!g?.id) continue;

      const gid = String(g.id);
      if (checkedGroups.has(gid)) continue;
      checkedGroups.add(gid);

      // Skip groups larger than 100k
      if ((g.memberCount || 0) > 100_000) continue;

      if (await isGroupWatched(gid)) continue;
      if (await findingExists('group', gid)) continue;

      // Check group name first (free — no API call)
      const nameKw = scanKeywords(g.name || '');
      const hasNameHit = nameKw.hard.length > 0 || nameKw.discord.length > 0;

      // Only fetch full info if name didn't already hit (saves API calls)
      let descKw = { hard: [], soft: [], discord: [] };
      if (!hasNameHit) {
        await sleep(300);
        const info = await fetchGroupInfo(gid);
        if (info) descKw = scanKeywords(info.description || '');
      }

      const allHardKw = [...nameKw.hard, ...nameKw.discord, ...descKw.hard, ...descKw.discord];
      if (allHardKw.length === 0) continue;

      let confidence = 0;
      const reasons  = [];

      if (nameKw.hard.length > 0 || nameKw.discord.length > 0) {
        confidence += SIGNALS.GROUP_NAME_KEYWORD;
        reasons.push(`Name: "${[...nameKw.hard, ...nameKw.discord].join(', ')}"`);
      }
      if (descKw.hard.length > 0 || descKw.discord.length > 0) {
        confidence += SIGNALS.GROUP_DESC_KEYWORD;
        reasons.push(`Description: "${[...descKw.hard, ...descKw.discord].join(', ')}"`);
      }

      const reason = `Suspicious keywords in group — ${reasons.join('; ')}`;
      const saved  = await saveFinding('group', gid, g.name || gid, reason, confidence, {
        keywords: allHardKw.slice(0, 10),
        foundVia: user.roblox_username || user.roblox_id,
        totalMembers: g.memberCount || 0,
      });

      if (saved) {
        savedCount++;
        logger.info(`[SASS] Keyword group found: "${g.name}" (${allHardKw.join(', ')})`);
        _activity(`★ "${g.name || gid}" — keywords: ${allHardKw.slice(0, 4).join(', ')}`, 'hit');
      }
    }
  }

  logger.info(`[SASS] Phase 2 complete: ${savedCount} keyword-flagged groups`);
  return savedCount;
}

// ─── Phase 3: User Bio & Username Scanner ────────────────────────────────────
/**
 * Scan friends of flagged users for suspicious bios and usernames.
 *
 * Priority signals (highest confidence first):
 *   1. Discord invite link in bio → very likely NSFW distribution
 *   2. Hard NSFW/condo keywords in bio
 *   3. Suspicious username
 *   4. Soft keywords (edating, morphs, etc.)
 *
 * Minimum confidence threshold of 50 to reduce false positives.
 */
async function scanUserBios(sampleSize = 75) {
  logger.info(`[SASS] Phase 3: Bio/username scan (sample=${sampleSize})`);

  const flaggedUsers = await getFlaggedUserSample(sampleSize);
  const checked      = new Set();
  let savedCount     = 0;

  for (const user of flaggedUsers) {
    await sleep(400);
    _activity(`[@${user.roblox_username || user.roblox_id}] Fetching friends for bio scan…`, 'check');
    const friends = await fetchUserFriends(user.roblox_id);

    for (const friend of friends.slice(0, 50)) {
      if (checked.has(friend.id)) continue;
      checked.add(friend.id);

      if (await isUserFlagged(friend.id)) continue;
      if (await findingExists('user', friend.id)) continue;

      // Check username first — no API call needed
      const usernameKw = scanKeywords(friend.name);
      _activity(`Checking bio: @${friend.name}`, 'check');

      await sleep(300);
      const profile = await fetchUserProfile(friend.id);
      const bioKw   = profile ? scanKeywords(profile.description) : { hard: [], soft: [], discord: [] };

      // Accumulate signals
      let confidence = 0;
      const reasons  = [];

      if (bioKw.discord.length > 0) {
        confidence += SIGNALS.USER_DISCORD_LINK;
        reasons.push('Discord invite in bio');
      }
      if (bioKw.hard.length > 0) {
        confidence += SIGNALS.USER_NSFW_KEYWORDS;
        reasons.push(`Bio keywords: ${bioKw.hard.slice(0, 3).join(', ')}`);
      }
      if (usernameKw.hard.length > 0) {
        confidence += SIGNALS.USER_BAD_USERNAME;
        reasons.push(`Username: ${usernameKw.hard.slice(0, 2).join(', ')}`);
      }
      if (bioKw.soft.length > 0) {
        confidence += SIGNALS.USER_SOFT_KEYWORDS;
        reasons.push(`Soft keywords: ${bioKw.soft.slice(0, 2).join(', ')}`);
      }

      // Caesar cipher evasion check — only when no plaintext hit found
      let caesarHit = null;
      if (bioKw.hard.length === 0 && bioKw.discord.length === 0 && profile?.description) {
        caesarHit = scanCaesarCipher(profile.description);
        if (caesarHit) {
          confidence += SIGNALS.USER_CAESAR_BIO;
          reasons.push(`Caesar+${caesarHit.shift} decode: ${caesarHit.keywords.slice(0, 3).join(', ')}`);
        }
      }

      // Bonus: new accounts with any suspicion are higher risk
      if (profile && confidence > 0) {
        const ageDays = (Date.now() - new Date(profile.created).getTime()) / 86_400_000;
        if (ageDays < 30) {
          confidence += SIGNALS.USER_NEW_ACCOUNT;
          reasons.push(`New account (${Math.floor(ageDays)}d old)`);
        }
      }

      // Higher threshold than v1 (50 vs 30) to reduce false positives
      if (confidence < 50) continue;

      const reason = reasons.join(' | ');
      const saved  = await saveFinding('user', friend.id, friend.name, reason, confidence, {
        signals:       reasons,
        bioPreview:    profile?.description?.substring(0, 200) || '',
        keywords:      [...bioKw.hard, ...bioKw.discord, ...bioKw.soft, ...usernameKw.hard].slice(0, 10),
        foundVia:      user.roblox_username || user.roblox_id,
        caesarShift:   caesarHit?.shift   ?? null,
        caesarDecoded: caesarHit?.decoded?.substring(0, 200) ?? null,
      });

      if (saved) {
        savedCount++;
        logger.info(`[SASS] Bio user found: ${friend.name} (confidence=${Math.min(100, confidence)})`);
        _activity(`★ @${friend.name} — ${reasons.join(' | ')} (${Math.min(100, confidence)}%)`, 'hit');
      }
    }
  }

  logger.info(`[SASS] Phase 3 complete: ${savedCount} suspicious users`);
  return savedCount;
}

// ─── Phase 4: Flagged Friend Network ─────────────────────────────────────────
/**
 * Find non-flagged users who are connected to many flagged users.
 *
 * Raised threshold from 3 to 8 flagged friends to reduce false positives.
 * Someone with 3 flagged friends is likely just a Roblox player who
 * happens to know some flagged people. Someone with 10+ is notable.
 */
async function analyzeUserConnections(sampleSize = 150) {
  logger.info(`[SASS] Phase 4: Friend network analysis (sample=${sampleSize})`);

  const flaggedUsers    = await getFlaggedUserSample(sampleSize);
  const connectionCount = new Map(); // userId → { name, count }

  for (const user of flaggedUsers) {
    await sleep(400);
    _activity(`[@${user.roblox_username || user.roblox_id}] Mapping friend connections…`, 'check');
    const friends = await fetchUserFriends(user.roblox_id);

    for (const friend of friends) {
      if (await isUserFlagged(friend.id)) continue;
      const existing = connectionCount.get(friend.id);
      if (existing) {
        existing.count++;
      } else {
        connectionCount.set(friend.id, { name: friend.name, count: 1 });
      }
    }
  }

  let savedCount = 0;

  for (const [userId, data] of connectionCount) {
    // Raised minimum: 8 flagged friends required (was 3 in v1)
    if (data.count < 8) continue;

    if (await findingExists('user', userId)) continue;

    let confidence = 0;
    if (data.count >= 15) confidence += SIGNALS.USER_MANY_FLAGS + 20;
    else if (data.count >= 10) confidence += SIGNALS.USER_MANY_FLAGS;
    else confidence += SIGNALS.USER_SOME_FLAGS;

    confidence = Math.min(100, confidence);
    const reason = `Connected to ${data.count} flagged users`;

    const saved = await saveFinding('user', userId, data.name, reason, confidence, {
      flaggedConnectionCount: data.count,
    });
    if (saved) {
      savedCount++;
      _activity(`★ @${data.name} — ${data.count} flagged connections (${Math.min(100, confidence)}%)`, 'hit');
    }
  }

  logger.info(`[SASS] Phase 4 complete: ${savedCount} highly-connected suspicious users`);
  return savedCount;
}

// ─── Phase 5: Mutual Friend Cluster Detection ─────────────────────────────────
/**
 * Detect clusters of suspicious users who are connected to each other
 * AND to multiple flagged users.
 *
 * The idea: if User A and User B are both friends with 5 flagged users
 * AND they are also friends with each other → they belong to the same
 * suspicious network, not just random Roblox players who happen to know
 * a flagged person.
 *
 * Algorithm:
 *   1. Sample flagged users → collect all their friends → candidateMap
 *   2. Filter candidates with >= 3 flagged friend connections
 *   3. For each qualified candidate: fetch their own friend list
 *   4. Count how many of their friends are ALSO candidates (= peer overlap)
 *   5. Score = flaggedFriendCount weight + peerOverlapCount weight
 *   6. Save if score >= 30 (either many flagged friends OR cluster peers)
 */
async function detectFriendClusters(sampleSize = 150) {
  logger.info(`[SASS] Phase 5: Mutual friend cluster detection (sample=${sampleSize})`);

  const flaggedUsers = await getFlaggedUserSample(sampleSize);
  if (flaggedUsers.length === 0) return 0;

  // Step 1: Build candidate map — who appears as a friend of flagged users?
  const candidateMap = new Map(); // userId → { name, flaggedFriendIds: Set }

  for (const user of flaggedUsers) {
    await sleep(400);
    _activity(`[@${user.roblox_username || user.roblox_id}] Building cluster map…`, 'check');
    const friends = await fetchUserFriends(user.roblox_id);

    for (const friend of friends) {
      if (await isUserFlagged(friend.id)) continue;

      const existing = candidateMap.get(friend.id);
      if (existing) {
        existing.flaggedFriendIds.add(user.roblox_id);
      } else {
        candidateMap.set(friend.id, {
          name:            friend.name,
          flaggedFriendIds: new Set([user.roblox_id]),
        });
      }
    }
  }

  // Step 2: Keep only candidates with >= 3 flagged connections,
  //         sorted by count descending, cap at 80 to limit API calls
  const qualified = [...candidateMap.entries()]
    .filter(([, d]) => d.flaggedFriendIds.size >= 3)
    .sort((a, b) => b[1].flaggedFriendIds.size - a[1].flaggedFriendIds.size)
    .slice(0, 80);

  if (qualified.length === 0) {
    logger.info('[SASS] Phase 5: No qualified candidates found');
    return 0;
  }

  // Build a Set of all qualified candidate IDs for fast lookup
  const qualifiedIds = new Set(qualified.map(([id]) => id));

  logger.info(`[SASS] Phase 5: ${qualified.length} candidates — checking peer overlaps`);
  _activity(`${qualified.length} candidates with ≥3 flagged connections — checking peer overlaps…`, 'info');

  let savedCount = 0;

  // Step 3 & 4: For each candidate, fetch their friend list and count peers
  for (const [userId, data] of qualified) {
    if (await findingExists('user', userId)) continue;

    await sleep(400);
    _activity(`Checking cluster peers for @${data.name} (${data.flaggedFriendIds.size} flagged friends)…`, 'check');
    const friends = await fetchUserFriends(userId);

    // Peers = friends who are also in our qualified candidate set
    const suspectPeers = friends.filter(f => qualifiedIds.has(f.id));
    const flaggedCount = data.flaggedFriendIds.size;
    const peerCount    = suspectPeers.length;

    // Need either: many flagged friends (strong solo signal)
    //           OR: fewer flagged friends but real peer overlap (cluster signal)
    if (flaggedCount < 8 && peerCount < 2) continue;

    // Build confidence from both signals
    let confidence = 0;
    const reasons  = [];

    if (flaggedCount >= 10) {
      confidence += SIGNALS.USER_MANY_FLAGS;
      reasons.push(`${flaggedCount} flagged connections`);
    } else if (flaggedCount >= 5) {
      confidence += SIGNALS.USER_SOME_FLAGS;
      reasons.push(`${flaggedCount} flagged connections`);
    } else {
      confidence += 15;
      reasons.push(`${flaggedCount} flagged connections`);
    }

    if (peerCount >= 5) {
      confidence += SIGNALS.CLUSTER_MANY_PEERS;
      reasons.push(`${peerCount} mutual suspicious peers`);
    } else if (peerCount >= 2) {
      confidence += SIGNALS.CLUSTER_SOME_PEERS;
      reasons.push(`${peerCount} mutual suspicious peers`);
    } else if (peerCount === 1) {
      confidence += SIGNALS.CLUSTER_ONE_PEER;
      reasons.push(`1 mutual suspicious peer`);
    }

    if (confidence < 30) continue;

    const reason = `Suspicious cluster member — ${reasons.join(', ')}`;
    const saved  = await saveFinding('user', userId, data.name, reason, confidence, {
      flaggedFriendCount: flaggedCount,
      suspectPeerCount:   peerCount,
      suspectPeerNames:   suspectPeers.slice(0, 5).map(f => f.name),
      phase:              'cluster',
    });

    if (saved) {
      savedCount++;
      logger.info(`[SASS] Cluster member: ${data.name} (${flaggedCount} flagged friends, ${peerCount} suspect peers)`);
      _activity(`★ @${data.name} — ${flaggedCount} flagged friends + ${peerCount} cluster peers`, 'hit');
    }
  }

  logger.info(`[SASS] Phase 5 complete: ${savedCount} cluster members found`);
  return savedCount;
}

// ─── Phase 6: Game Creator Scanner ───────────────────────────────────────────
/**
 * Find non-flagged users who created games containing NSFW/condo keywords.
 * Creating a game is an active intent signal — stronger than joining a group.
 *
 * Algorithm:
 *   1. Sample flagged users → fetch each user's friends (up to 50)
 *   2. For each non-flagged, not-already-found friend: fetch their created games
 *   3. Scan each game's name + description for hard/discord keywords
 *   4. Accumulate GAME_NSFW_KEYWORDS per hit game (capped at 100)
 *   5. Save any user with confidence > 0
 */
async function scanGameCreators(sampleSize = 75) {
  logger.info(`[SASS] Phase 6: Game creator scan (sample=${sampleSize})`);

  const flaggedUsers = await getFlaggedUserSample(sampleSize);
  const checked      = new Set();
  let savedCount     = 0;

  for (const user of flaggedUsers) {
    await sleep(400);
    _activity(`[@${user.roblox_username || user.roblox_id}] Fetching friends for game scan…`, 'check');
    const friends = await fetchUserFriends(user.roblox_id);

    for (const friend of friends.slice(0, 50)) {
      if (checked.has(friend.id)) continue;
      checked.add(friend.id);

      if (await isUserFlagged(friend.id)) continue;
      if (await findingExists('user', friend.id)) continue;

      await sleep(350);
      _activity(`Checking games by @${friend.name}…`, 'check');
      const games = await fetchUserGames(friend.id);
      if (games.length === 0) continue;

      let confidence = 0;
      const hitGames = [];

      for (const game of games) {
        const nameKw = scanKeywords(game.name || '');
        const descKw = scanKeywords(game.description || '');
        const allKw  = [...nameKw.hard, ...nameKw.discord, ...descKw.hard, ...descKw.discord];
        if (allKw.length === 0) continue;

        confidence = Math.min(100, confidence + SIGNALS.GAME_NSFW_KEYWORDS);
        hitGames.push({ id: game.id, name: game.name, keywords: allKw.slice(0, 5) });
      }

      if (confidence <= 0) continue;

      const reason = `Created ${hitGames.length} game(s) with NSFW keywords: ${hitGames.map(g => `"${g.name}"`).join(', ')}`;
      const saved  = await saveFinding('user', friend.id, friend.name, reason, confidence, {
        phase:    'game_creator',
        hitGames: hitGames.slice(0, 5),
        foundVia: user.roblox_username || user.roblox_id,
      });

      if (saved) {
        savedCount++;
        logger.info(`[SASS] Game creator found: ${friend.name} (${hitGames.length} NSFW games, confidence=${Math.min(100, confidence)})`);
        _activity(`★ @${friend.name} — created ${hitGames.length} NSFW game(s): ${hitGames.map(g => `"${g.name}"`).join(', ')}`, 'hit');
      }
    }
  }

  logger.info(`[SASS] Phase 6 complete: ${savedCount} game creators found`);
  return savedCount;
}

// ─── Phase 7: Avatar Item Scanner ────────────────────────────────────────────
/**
 * Find non-flagged users who have suspicious items equipped on their avatar.
 *
 * Algorithm:
 *   1. Sample flagged users → fetch each user's friends (up to 50)
 *   2. For each non-flagged, not-already-found friend: fetch their avatar
 *   3. Check each equipped asset: keyword in name → +AVATAR_KEYWORD_ITEM
 *                                 known asset ID  → +AVATAR_KNOWN_ASSET
 *   4. Save if confidence >= 35 (at least one keyword item match)
 */
async function scanAvatarItems(sampleSize = 75) {
  logger.info(`[SASS] Phase 7: Avatar item scan (sample=${sampleSize})`);

  const flaggedUsers = await getFlaggedUserSample(sampleSize);
  const checked      = new Set();
  let savedCount     = 0;

  for (const user of flaggedUsers) {
    await sleep(400);
    _activity(`[@${user.roblox_username || user.roblox_id}] Fetching friends for avatar scan…`, 'check');
    const friends = await fetchUserFriends(user.roblox_id);

    for (const friend of friends.slice(0, 50)) {
      if (checked.has(friend.id)) continue;
      checked.add(friend.id);

      if (await isUserFlagged(friend.id)) continue;
      if (await findingExists('user', friend.id)) continue;

      await sleep(350);
      _activity(`Checking avatar of @${friend.name}…`, 'check');
      const avatarData = await fetchUserAvatar(friend.id);
      if (!avatarData) continue;

      const assets = Array.isArray(avatarData.assets) ? avatarData.assets : [];
      if (assets.length === 0) continue;

      let confidence    = 0;
      const reasons     = [];
      const hitItems    = [];

      for (const item of assets) {
        const nameKw     = scanKeywords(item.name || '');
        const allKw      = [...nameKw.hard, ...nameKw.discord, ...nameKw.soft];
        const isKnownBad = SUSPICIOUS_ASSET_IDS.has(item.id);

        if (allKw.length > 0) {
          confidence += SIGNALS.AVATAR_KEYWORD_ITEM;
          reasons.push(`Item keyword: "${item.name}" (${allKw.slice(0, 2).join(', ')})`);
          hitItems.push({ id: item.id, name: item.name, keywords: allKw.slice(0, 3) });
        }
        if (isKnownBad) {
          confidence += SIGNALS.AVATAR_KNOWN_ASSET;
          reasons.push(`Known suspicious asset: ${item.id} ("${item.name}")`);
          if (!hitItems.find(h => h.id === item.id)) {
            hitItems.push({ id: item.id, name: item.name, known: true });
          }
        }
      }

      if (confidence < 35) continue;

      const reason = reasons.join(' | ');
      const saved  = await saveFinding('user', friend.id, friend.name, reason, confidence, {
        phase:    'avatar_scan',
        hitItems: hitItems.slice(0, 10),
        foundVia: user.roblox_username || user.roblox_id,
      });

      if (saved) {
        savedCount++;
        logger.info(`[SASS] Avatar user found: ${friend.name} (confidence=${Math.min(100, confidence)})`);
        _activity(`★ @${friend.name} — suspicious avatar items: ${hitItems.map(h => `"${h.name}"`).join(', ')}`, 'hit');
      }
    }
  }

  logger.info(`[SASS] Phase 7 complete: ${savedCount} avatar-flagged users`);
  return savedCount;
}

// ─── Phase 8: Follower Network Scanner ───────────────────────────────────────
/**
 * Find users who follow many flagged accounts.
 * Following is lower-friction than friending — someone following 8+ flagged
 * users is likely part of the same network.
 *
 * Algorithm:
 *   1. Sample 100 flagged users → fetch who follows each of them
 *   2. Build followsMap: follower userId → count of flagged accounts they follow
 *   3. Users appearing 5+ times → save finding
 *
 * Confidence:
 *   >=8 follows → FOLLOWER_MANY_FLAGS (45)
 *    5–7 follows → FOLLOWER_SOME_FLAGS (28)
 */
async function scanFollowerNetwork(sampleSize = 100) {
  logger.info(`[SASS] Phase 8: Follower network scan (sample=${sampleSize})`);

  const flaggedUsers = await getFlaggedUserSample(sampleSize);
  const followsMap   = new Map(); // followerId → { name, count }

  for (const user of flaggedUsers) {
    await sleep(400);
    _activity(`[@${user.roblox_username || user.roblox_id}] Fetching followers…`, 'check');
    const followers = await fetchUserFollowers(user.roblox_id);

    for (const follower of followers) {
      if (await isUserFlagged(follower.id)) continue;

      const existing = followsMap.get(follower.id);
      if (existing) {
        existing.count++;
      } else {
        followsMap.set(follower.id, { name: follower.name, count: 1 });
      }
    }
  }

  _activity(`${followsMap.size} unique followers tracked — filtering by threshold…`, 'info');
  let savedCount = 0;

  for (const [userId, data] of followsMap) {
    if (data.count < 5) continue;

    if (await findingExists('user', userId)) continue;

    let confidence = 0;
    if (data.count >= 8) {
      confidence += SIGNALS.FOLLOWER_MANY_FLAGS;
    } else {
      confidence += SIGNALS.FOLLOWER_SOME_FLAGS;
    }

    const reason = `Follows ${data.count} flagged users`;
    const saved  = await saveFinding('user', userId, data.name, reason, confidence, {
      phase:             'follower_network',
      flaggedFollowCount: data.count,
    });

    if (saved) {
      savedCount++;
      logger.info(`[SASS] Follower network user: ${data.name} (follows ${data.count} flagged accounts)`);
      _activity(`★ @${data.name} — follows ${data.count} flagged accounts`, 'hit');
    }
  }

  logger.info(`[SASS] Phase 8 complete: ${savedCount} follower-network users`);
  return savedCount;
}

// ─── Pause / Resume ───────────────────────────────────────────────────────────

/**
 * Save scan state to DB and signal abort.
 * Called on SIGTERM so the scan can be resumed after the deployment finishes.
 */
async function pauseScan() {
  if (!scanState.running || scanState.aborting) return;
  logger.info('[SASS] Pausing scan for deployment…');

  const pauseData = {
    pausedAtPhase:  scanState.phaseNum,
    phasesComplete: scanState.phasesComplete,
    results:        scanState.results,
    startedAt:      scanState.startedAt?.toISOString() || new Date().toISOString(),
    pausedAt:       new Date().toISOString(),
  };

  try {
    await db.run(
      `INSERT INTO discovery_settings (key, value) VALUES ('sass_paused_scan', $1)
       ON CONFLICT (key) DO UPDATE SET value = $1`,
      [JSON.stringify(pauseData)]
    );
    logger.info(`[SASS] Scan state saved — will resume from phase ${pauseData.pausedAtPhase}`);
  } catch (err) {
    logger.error(`[SASS] Failed to save scan state: ${err.message}`);
  }

  scanState.aborting = true;
  scanState.paused   = true;
  _activity(`Scan paused at Phase ${scanState.phaseNum} — will resume after deployment`, 'info');
  ws.broadcast('sass:paused', { phaseNum: scanState.phaseNum, phase: scanState.phase });
}

/** Read saved pause state from DB. Returns null if none. */
async function checkPausedScan() {
  try {
    const row = await db.getOne(
      "SELECT value FROM discovery_settings WHERE key = 'sass_paused_scan'"
    );
    return row ? JSON.parse(row.value) : null;
  } catch { return null; }
}

/** Delete saved pause state from DB. */
async function clearPausedScan() {
  try {
    await db.run("DELETE FROM discovery_settings WHERE key = 'sass_paused_scan'");
  } catch { /* non-critical */ }
}

// ─── Full Scan ────────────────────────────────────────────────────────────────

async function runFullScan(options = {}, resumeFrom = null) {
  const {
    groupDensitySample  = 250,
    groupKeywordSample  = 150,
    bioScanSample       = 75,
    connectionSample    = 150,
    clusterSample       = 150,
    gameCreatorSample   = 75,
    avatarScanSample    = 75,
    followerScanSample  = 100,
  } = options;

  if (scanState.running) throw new Error('A SASS scan is already running');

  const isResume       = !!resumeFrom;
  const startFromPhase = resumeFrom?.pausedAtPhase ?? 1;

  // Reset state
  scanState.running        = true;
  scanState.paused         = false;
  scanState.aborting       = false;
  scanState.startedAt      = isResume ? new Date(resumeFrom.startedAt) : new Date();
  scanState.completedAt    = null;
  scanState.phase          = isResume ? `Resuming Phase ${startFromPhase}…` : null;
  scanState.phaseNum       = isResume ? startFromPhase : 0;
  scanState.phasesComplete = isResume ? (resumeFrom.phasesComplete || []) : [];
  scanState.results        = {};
  scanState.error          = null;

  // Start with results from completed phases, zeros for the rest
  const results = {
    groupsByDensity:   0,
    groupsByKeyword:   0,
    usersByBio:        0,
    usersByConnection: 0,
    usersByCluster:    0,
    usersByGame:       0,
    usersByAvatar:     0,
    usersByFollower:   0,
    startedAt:         scanState.startedAt,
    completedAt:       null,
    ...(isResume ? resumeFrom.results : {}),
  };

  const sync = () => { scanState.results = { ...results }; };

  if (isResume) {
    logger.info(`[SASS v2] Resuming scan from phase ${startFromPhase}`);
    _activity(`Resuming scan from Phase ${startFromPhase} — ${scanState.phasesComplete.length} phase(s) already done`, 'info');
    ws.broadcast('sass:resuming', {
      fromPhase:      startFromPhase,
      totalPhases:    8,
      phasesComplete: scanState.phasesComplete,
      startedAt:      scanState.startedAt,
    });
  } else {
    await clearPausedScan();
    logger.info('[SASS v2] Starting full scan');
    ws.broadcast('sass:scan_start', { totalPhases: 8, startedAt: scanState.startedAt });
    _activity('Full SASS scan started — 8 phases', 'info');
  }

  const phases = [
    { num: 1, name: 'Group Density',     fn: () => analyzeGroupDensity(groupDensitySample),  key: 'groupsByDensity'   },
    { num: 2, name: 'Group Keywords',    fn: () => scanGroupKeywords(groupKeywordSample),     key: 'groupsByKeyword'   },
    { num: 3, name: 'Bio / Username',    fn: () => scanUserBios(bioScanSample),               key: 'usersByBio'        },
    { num: 4, name: 'Friend Network',    fn: () => analyzeUserConnections(connectionSample),  key: 'usersByConnection' },
    { num: 5, name: 'Cluster Detection', fn: () => detectFriendClusters(clusterSample),       key: 'usersByCluster'    },
    { num: 6, name: 'Game Creators',     fn: () => scanGameCreators(gameCreatorSample),       key: 'usersByGame'       },
    { num: 7, name: 'Avatar Items',      fn: () => scanAvatarItems(avatarScanSample),         key: 'usersByAvatar'     },
    { num: 8, name: 'Follower Network',  fn: () => scanFollowerNetwork(followerScanSample),   key: 'usersByFollower'   },
  ];

  try {
    for (let i = 0; i < phases.length; i++) {
      const phase = phases[i];
      if (phase.num < startFromPhase) continue;         // skip already-completed phases
      if (phase.num > startFromPhase) await sleep(2000); // 2s gap between phases
      results[phase.key] = await _phaseRun(phase.num, phase.name, phase.fn);
      sync();
    }

    const cleanup = await cleanupFindings();

    results.completedAt   = new Date();
    results.cleaned       = cleanup.total;
    scanState.running     = false;
    scanState.completedAt = results.completedAt;
    scanState.phase       = 'Complete';
    scanState.results     = { ...results };
    await clearPausedScan();
    ws.broadcast('sass:scan_complete', { results });
    logger.info('[SASS v2] Full scan complete', results);
  } catch (err) {
    if (err.isAbort) {
      // pauseScan() already saved state — just exit cleanly
      scanState.running  = false;
      scanState.aborting = false;
      logger.info('[SASS v2] Scan paused by deployment');
      return null;
    }
    scanState.running = false;
    scanState.error   = err.message;
    scanState.phase   = `Failed in phase ${scanState.phaseNum}`;
    ws.broadcast('sass:scan_error', { error: err.message, phaseNum: scanState.phaseNum, phase: scanState.phase });
    logger.error(`[SASS v2] Scan failed: ${err.message}`);
    throw err;
  }

  return results;
}

// ─── Finding Management ───────────────────────────────────────────────────────

/**
 * Remove pending findings that fail quality thresholds:
 *   1. Confidence < 30
 *   2. Group with more than 100k members
 *
 * Only touches 'pending' rows — approved/rejected have already been reviewed.
 */
async function cleanupFindings() {
  const [lowConf, bigGroup, alreadyWatched] = await Promise.all([
    db.run(
      `DELETE FROM sass_findings
       WHERE status = 'pending' AND confidence < 30`
    ),
    db.run(
      `DELETE FROM sass_findings
       WHERE type = 'group'
         AND status = 'pending'
         AND (source_info->>'totalMembers')::numeric > 100000`
    ),
    db.run(
      `DELETE FROM sass_findings
       WHERE type = 'group'
         AND status = 'pending'
         AND target_id IN (SELECT group_id FROM watched_groups)`
    ),
  ]);

  const removed = (lowConf.rowCount || 0) + (bigGroup.rowCount || 0) + (alreadyWatched.rowCount || 0);
  if (removed > 0) {
    logger.info(`[SASS] Cleanup: removed ${lowConf.rowCount} low-confidence, ${bigGroup.rowCount} oversized-group, ${alreadyWatched.rowCount} already-watched findings`);
  }
  return {
    lowConfidence:  lowConf.rowCount       || 0,
    oversizedGroup: bigGroup.rowCount      || 0,
    alreadyWatched: alreadyWatched.rowCount || 0,
    total:          removed,
  };
}

async function getFindings(status = 'pending', limit = 50) {
  return db.getAll(
    `SELECT * FROM sass_findings
     WHERE status = $1
       AND NOT (type = 'group' AND target_id IN (SELECT group_id FROM watched_groups))
     ORDER BY confidence DESC, found_at DESC
     LIMIT $2`,
    [status, limit]
  );
}

async function getFindingStats() {
  const [pending, approved, rejected] = await Promise.all([
    db.getOne("SELECT COUNT(*) AS n FROM sass_findings WHERE status = 'pending'"),
    db.getOne("SELECT COUNT(*) AS n FROM sass_findings WHERE status = 'approved'"),
    db.getOne("SELECT COUNT(*) AS n FROM sass_findings WHERE status = 'rejected'"),
  ]);
  return {
    pending:  parseInt(pending.n),
    approved: parseInt(approved.n),
    rejected: parseInt(rejected.n),
  };
}

async function approveFinding(findingId, reviewedBy, customReason) {
  const finding = await db.getOne('SELECT * FROM sass_findings WHERE id = $1', [findingId]);
  if (!finding) throw new Error('Finding not found');
  if (finding.status !== 'pending') throw new Error('Finding already processed');

  // Use custom reason if provided, otherwise fall back to the auto-generated one
  const reason = (typeof customReason === 'string' && customReason.trim())
    ? customReason.trim()
    : finding.reason;

  await db.transaction(async (client) => {
    await client.query(
      `UPDATE sass_findings
       SET status = 'approved', reviewed_at = NOW(), reviewed_by = $1, reason = $2
       WHERE id = $3`,
      [reviewedBy, reason, findingId]
    );

    if (finding.type === 'user') {
      await client.query(
        `INSERT INTO flagged_players (roblox_id, roblox_username, reason, flagged_by, source)
         VALUES ($1, $2, $3, $4, 'sass')
         ON CONFLICT (roblox_id) DO UPDATE SET
           reason     = EXCLUDED.reason,
           flagged_by = EXCLUDED.flagged_by`,
        [finding.target_id, finding.target_name, reason, reviewedBy]
      );
    } else if (finding.type === 'group') {
      await client.query(
        `INSERT INTO watched_groups (group_id, group_name, added_by, scan_reason, auto_rescan)
         VALUES ($1, $2, $3, $4, TRUE)
         ON CONFLICT (group_id) DO NOTHING`,
        [finding.target_id, finding.target_name, reviewedBy, reason]
      );
    }
  });

  // Immediately scan the group in the background — don't wait for the scheduler
  if (finding.type === 'group') {
    const cookieSetting = await db.getOne(
      "SELECT value FROM discovery_settings WHERE key = 'roblox_cookie'"
    );
    const cookie = cookieSetting?.value?.trim() || null;

    scanGroup(finding.target_id, reviewedBy, finding.reason, cookie)
      .then(r => logger.info(`[SASS] Auto-scan of approved group ${finding.target_id} complete — ${r.totalFlagged} flagged`))
      .catch(err => logger.error(`[SASS] Auto-scan of approved group ${finding.target_id} failed: ${err.message}`));

    logger.info(`[SASS] Finding ${findingId} approved — group scan started in background`);
  } else {
    logger.info(`[SASS] Finding ${findingId} approved by ${reviewedBy}`);
  }

  ws.broadcast('findings:status_change', { id: findingId, status: 'approved' });
  ws.broadcastStats();
  return finding;
}

async function rejectFinding(findingId, reviewedBy) {
  const result = await db.run(
    `UPDATE sass_findings
     SET status = 'rejected', reviewed_at = NOW(), reviewed_by = $1
     WHERE id = $2 AND status = 'pending'`,
    [reviewedBy, findingId]
  );
  if (result.rowCount === 0) throw new Error('Finding not found or already processed');
  logger.info(`[SASS] Finding ${findingId} rejected by ${reviewedBy}`);
  ws.broadcast('findings:status_change', { id: findingId, status: 'rejected' });
}

async function bulkApprove(findingIds, reviewedBy) {
  let approved = 0;
  for (const id of findingIds) {
    try {
      await approveFinding(id, reviewedBy);
      approved++;
    } catch (err) {
      logger.warn(`[SASS] bulkApprove skipped ${id}: ${err.message}`);
    }
  }
  if (approved > 0) {
    ws.broadcast('findings:bulk_change', { action: 'approved', count: approved });
    ws.broadcastStats();
  }
  return approved;
}

async function bulkReject(findingIds, reviewedBy) {
  const result = await db.run(
    `UPDATE sass_findings
     SET status = 'rejected', reviewed_at = NOW(), reviewed_by = $1
     WHERE id = ANY($2) AND status = 'pending'`,
    [reviewedBy, findingIds]
  );
  if (result.rowCount > 0) {
    ws.broadcast('findings:bulk_change', { action: 'rejected', count: result.rowCount });
  }
  return result.rowCount;
}

module.exports = {
  runFullScan,
  getScanState,
  pauseScan,
  checkPausedScan,
  cleanupFindings,
  analyzeGroupDensity,
  scanGroupKeywords,
  scanUserBios,
  analyzeUserConnections,
  detectFriendClusters,
  scanGameCreators,
  scanAvatarItems,
  scanFollowerNetwork,
  getFindings,
  getFindingStats,
  approveFinding,
  rejectFinding,
  bulkApprove,
  bulkReject,
};
