'use strict';

const axios = require('axios');
const db = require('../database');
const logger = require('../utils/logger');

const DISCORD_API = 'https://discord.com/api/v10';

// Create axios instance for Discord API — user token edition
function createDiscordClient(userToken) {
  return axios.create({
    baseURL: DISCORD_API,
    timeout: 15000,
    headers: {
      'Authorization':      userToken,          // user tokens: no "Bot " prefix
      'Content-Type':       'application/json',
      'User-Agent':         'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'X-Discord-Locale':   'en-US',
      'X-Debug-Options':    'bugReporterEnabled',
      'X-Super-Properties': Buffer.from(JSON.stringify({
        os:                  'Windows',
        browser:             'Chrome',
        device:              '',
        system_locale:       'en-US',
        browser_user_agent:  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        browser_version:     '124.0.0.0',
        os_version:          '10',
        referrer:            '',
        referring_domain:    '',
        referrer_current:    '',
        referring_domain_current: '',
        release_channel:     'stable',
        client_build_number: 317640,
        client_event_source: null,
      })).toString('base64'),
    },
  });
}

// Rate limit handler with delay
async function rateLimitedRequest(client, method, url, data = null, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      const response = method === 'get'
        ? await client.get(url)
        : await client.post(url, data);
      return response.data;
    } catch (err) {
      if (err.response?.status === 429) {
        const retryAfter = err.response.data?.retry_after || 5;
        logger.warn(`[DiscordScanner] Rate limited, waiting ${retryAfter}s`);
        await new Promise(r => setTimeout(r, retryAfter * 1000));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Max retries exceeded');
}

// Verify token by getting current user
async function verifyToken(userToken) {
  const client = createDiscordClient(userToken);
  try {
    const me = await rateLimitedRequest(client, 'get', '/users/@me');
    return { valid: true, user: me };
  } catch (err) {
    return { valid: false, error: err.message };
  }
}

// Lookup Discord user by ID (checks our DB, Discord API limited)
async function lookupDiscordUser(userToken, userId) {
  const client = createDiscordClient(userToken);

  // First verify token works
  const tokenCheck = await verifyToken(userToken);
  if (!tokenCheck.valid) {
    return { error: 'Invalid Discord token', status: 401 };
  }

  // Check if user is flagged in our DB first
  const flagRecord = await db.getOne(
    'SELECT * FROM discord_flagged WHERE discord_id = $1',
    [userId]
  );

  // Try to get user from Discord API (may fail for non-mutual users)
  let user = null;
  try {
    user = await rateLimitedRequest(client, 'get', `/users/${userId}`);
  } catch (err) {
    // Discord API doesn't allow looking up arbitrary users with user tokens
    // Fall back to just showing what we have in our database
    if (err.response?.status === 403 || err.response?.status === 404) {
      // Calculate account creation from snowflake ID
      const createdAt = new Date(Number(BigInt(userId) >> 22n) + 1420070400000).toISOString();

      return {
        user: {
          id: userId,
          username: flagRecord?.discord_username || 'Unknown',
          globalName: null,
          discriminator: '0',
          avatar: null,
          banner: null,
          accentColor: null,
          publicFlags: 0,
          createdAt,
        },
        isFlagged: !!flagRecord,
        flagInfo: flagRecord || null,
        limited: true, // Indicate we couldn't fetch full Discord data
      };
    }
    throw err;
  }

  // Success - we got the user from Discord
  return {
    user: {
      id: user.id,
      username: user.username,
      globalName: user.global_name || null,
      discriminator: user.discriminator,
      avatar: user.avatar
        ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png`
        : null,
      banner: user.banner
        ? `https://cdn.discordapp.com/banners/${user.id}/${user.banner}.png`
        : null,
      accentColor: user.accent_color || null,
      publicFlags: user.public_flags || 0,
      createdAt: new Date(Number(BigInt(user.id) >> 22n) + 1420070400000).toISOString(),
    },
    isFlagged: !!flagRecord,
    flagInfo: flagRecord || null,
  };
}

// Get Discord server info — user token compatible
// with_counts=true is bot-only; user tokens use /guilds/{id} directly
async function getServerInfo(userToken, serverId) {
  const client = createDiscordClient(userToken);

  try {
    // /guilds/{id} works with user tokens (must be a member of the guild)
    const guild = await rateLimitedRequest(client, 'get', `/guilds/${serverId}`);
    return {
      id:           guild.id,
      name:         guild.name,
      icon:         guild.icon
                      ? `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.png`
                      : null,
      ownerId:      guild.owner_id,
      memberCount:  guild.member_count || null,   // available when user is in guild
      description:  guild.description || null,
      vanityUrl:    guild.vanity_url_code || null,
      createdAt:    new Date(Number(BigInt(guild.id) >> 22n) + 1420070400000).toISOString(),
    };
  } catch (err) {
    if (err.response?.status === 404 || err.response?.status === 403) {
      return { error: 'Server not found or token account is not a member of this server', status: err.response.status };
    }
    throw err;
  }
}

// Scan Discord server members
async function scanDiscordServer(userToken, serverId, flagBy = 'admin') {
  const client = createDiscordClient(userToken);
  const scanId = await createScanLog('discord_server', serverId);

  try {
    // Get server info first
    const serverInfo = await getServerInfo(userToken, serverId);
    if (serverInfo.error) {
      await updateScanLog(scanId, 'error', 0, serverInfo.error);
      return { error: serverInfo.error };
    }

    // Fetch all members (paginated)
    // User tokens: max limit=100 per request (1000 is bot-only)
    const members = [];
    let after = '0';

    while (true) {
      const batch = await rateLimitedRequest(
        client,
        'get',
        `/guilds/${serverId}/members?limit=100&after=${after}`
      );

      if (!batch || batch.length === 0) break;

      members.push(...batch);
      after = batch[batch.length - 1].user.id;

      logger.info(`[DiscordScanner] Fetched ${members.length} members from ${serverInfo.name}`);

      await new Promise(r => setTimeout(r, 800));

      if (batch.length < 100) break;
    }

    // Update or insert watched server
    await db.run(`
      INSERT INTO watched_servers (server_id, server_name, member_count, last_scanned)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (server_id) DO UPDATE SET
        server_name = $2,
        member_count = $3,
        last_scanned = NOW()
    `, [serverId, serverInfo.name, members.length]);

    // Cross-reference with existing flagged Discord users
    const memberIds = members.map(m => m.user.id);
    const flaggedInDb = memberIds.length > 0
      ? await db.getAll(
          'SELECT discord_id, discord_username FROM discord_flagged WHERE discord_id = ANY($1::text[])',
          [memberIds]
        )
      : [];

    await updateScanLog(scanId, 'completed', members.length);

    return {
      server: serverInfo,
      totalMembers: members.length,
      flaggedInServer: flaggedInDb.length,
      flaggedMembers: flaggedInDb,
      members: members.map(m => ({
        id: m.user.id,
        username: m.user.username,
        globalName: m.user.global_name || null,
        joinedAt: m.joined_at,
        roles: m.roles,
      })),
    };
  } catch (err) {
    await updateScanLog(scanId, 'error', 0, err.message);
    throw err;
  }
}

// Discord server risk analysis
async function analyzeServerRisk(userToken, serverId) {
  const client = createDiscordClient(userToken);

  try {
    // Get server info
    const serverInfo = await getServerInfo(userToken, serverId);
    if (serverInfo.error) {
      return { error: serverInfo.error };
    }

    // Fetch members — user token compatible (limit=100)
    const members = [];
    let after = '0';

    while (true) {
      const batch = await rateLimitedRequest(
        client,
        'get',
        `/guilds/${serverId}/members?limit=100&after=${after}`
      );

      if (!batch || batch.length === 0) break;
      members.push(...batch);
      after = batch[batch.length - 1].user.id;
      await new Promise(r => setTimeout(r, 800));
      if (batch.length < 100) break;
    }

    const memberIds = members.map(m => m.user.id);

    // Check how many members are flagged
    const flaggedMembers = memberIds.length > 0
      ? await db.getAll(
          'SELECT discord_id, discord_username, notes FROM discord_flagged WHERE discord_id = ANY($1::text[])',
          [memberIds]
        )
      : [];

    // Check if any members are in other watched servers
    const watchedServers = await db.getAll('SELECT server_id, server_name FROM watched_servers');

    // Calculate risk percentage
    const flaggedCount = flaggedMembers.length;
    const percentage = members.length > 0
      ? Math.round((flaggedCount / members.length) * 1000) / 10
      : 0;

    // Risk classification
    let risk;
    if (percentage >= 40) risk = 'Very High';
    else if (percentage >= 20) risk = 'High';
    else if (percentage >= 5) risk = 'Moderate';
    else risk = 'Low';

    // Check server age (newer servers can be more suspicious)
    const serverCreated = new Date(Number(BigInt(serverId) >> 22n) + 1420070400000);
    const serverAgeMonths = (Date.now() - serverCreated.getTime()) / (1000 * 60 * 60 * 24 * 30);

    // Risk factors
    const riskFactors = [];
    if (percentage >= 5) riskFactors.push(`${percentage}% of members are flagged`);
    if (serverAgeMonths < 1) riskFactors.push('Server is less than 1 month old');
    if (serverAgeMonths < 3) riskFactors.push('Server is less than 3 months old');
    if (!serverInfo.description) riskFactors.push('No server description');

    return {
      server: serverInfo,
      analysis: {
        totalMembers: members.length,
        flaggedCount,
        percentage,
        risk,
        riskFactors,
        serverAgeMonths: Math.round(serverAgeMonths * 10) / 10,
      },
      flaggedMembers: flaggedMembers.slice(0, 100), // Limit to first 100
    };
  } catch (err) {
    throw err;
  }
}

// Flag Discord users from a server
async function flagServerMembers(userToken, serverId, reason, flagBy = 'admin') {
  const scanResult = await scanDiscordServer(userToken, serverId, flagBy);

  if (scanResult.error) {
    return scanResult;
  }

  let flaggedCount = 0;

  for (const member of scanResult.members) {
    try {
      await db.run(`
        INSERT INTO discord_flagged (discord_id, discord_username, server_id, server_name, flagged_by, notes)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (discord_id) DO UPDATE SET
          discord_username = $2,
          server_id = $3,
          server_name = $4,
          notes = COALESCE(discord_flagged.notes || ' | ', '') || $6
      `, [
        member.id,
        member.username,
        serverId,
        scanResult.server.name,
        flagBy,
        reason || 'Member of flagged server'
      ]);
      flaggedCount++;
    } catch (err) {
      logger.error(`[DiscordScanner] Failed to flag user ${member.id}`, { error: err.message });
    }
  }

  return {
    server: scanResult.server,
    totalMembers: scanResult.totalMembers,
    flaggedCount,
  };
}

// Scan Discord server for members with linked Roblox accounts
async function scanRobloxLinks(userToken, serverId) {
  const client = createDiscordClient(userToken);
  const scanId = await createScanLog('discord_roblox_links', serverId);

  try {
    // Get server info
    const serverInfo = await getServerInfo(userToken, serverId);
    if (serverInfo.error) {
      await updateScanLog(scanId, 'error', 0, serverInfo.error);
      return { error: serverInfo.error };
    }

    // Fetch all members — user token compatible (limit=100)
    const members = [];
    let after = '0';

    while (true) {
      const batch = await rateLimitedRequest(
        client,
        'get',
        `/guilds/${serverId}/members?limit=100&after=${after}`
      );

      if (!batch || batch.length === 0) break;
      members.push(...batch);
      after = batch[batch.length - 1].user.id;

      logger.info(`[DiscordScanner] Roblox Links: Fetched ${members.length} members from ${serverInfo.name}`);

      await new Promise(r => setTimeout(r, 800));
      if (batch.length < 100) break;
    }

    // Check each member's profile for Roblox connections
    const robloxLinks = [];
    let checked = 0;
    let skipped = 0;

    for (const member of members) {
      try {
        // Try guild-specific member profile first (more likely to work)
        let profile = null;
        try {
          profile = await rateLimitedRequest(
            client,
            'get',
            `/guilds/${serverId}/members/${member.user.id}/profile?with_mutual_guilds=false`
          );
        } catch (guildErr) {
          // Fall back to regular user profile
          if (guildErr.response?.status === 403 || guildErr.response?.status === 404) {
            try {
              profile = await rateLimitedRequest(
                client,
                'get',
                `/users/${member.user.id}/profile?with_mutual_guilds=false&with_mutual_friends=false`
              );
            } catch {
              // Both failed, skip this user
              skipped++;
              continue;
            }
          } else {
            throw guildErr;
          }
        }

        if (!profile) {
          skipped++;
          continue;
        }

        // Check for Roblox connection
        const connections = profile.connected_accounts || profile.user?.connected_accounts || [];
        const robloxConnection = connections.find(c => c.type === 'roblox');

        if (robloxConnection) {
          // Check if this Roblox user is flagged
          const flagRecord = await db.getOne(
            'SELECT * FROM flagged_players WHERE roblox_id = $1',
            [robloxConnection.id]
          );

          robloxLinks.push({
            discord: {
              id: member.user.id,
              username: member.user.username,
              globalName: member.user.global_name || null,
              avatar: member.user.avatar
                ? `https://cdn.discordapp.com/avatars/${member.user.id}/${member.user.avatar}.png`
                : null,
            },
            roblox: {
              id: robloxConnection.id,
              username: robloxConnection.name,
              verified: robloxConnection.verified || false,
            },
            isFlagged: !!flagRecord,
            flagInfo: flagRecord || null,
          });
        }

        checked++;

        // Progress log every 50 users
        if (checked % 50 === 0) {
          logger.info(`[DiscordScanner] Roblox Links: Checked ${checked}/${members.length} profiles, found ${robloxLinks.length} links`);
        }

        // Delay to avoid rate limits (profile endpoint is more restricted)
        await new Promise(r => setTimeout(r, 200));
      } catch (err) {
        // Skip users whose profiles we can't access
        skipped++;
        if (err.response?.status !== 403 && err.response?.status !== 404) {
          logger.warn(`[DiscordScanner] Failed to get profile for ${member.user.id}`, { error: err.message });
        }
      }
    }

    await updateScanLog(scanId, 'completed', robloxLinks.length);

    logger.info(`[DiscordScanner] Roblox Links completed: ${checked} checked, ${skipped} skipped, ${robloxLinks.length} links found`);

    // Sort: flagged users first
    robloxLinks.sort((a, b) => b.isFlagged - a.isFlagged);

    return {
      server: serverInfo,
      totalMembers: members.length,
      checkedProfiles: checked,
      skippedProfiles: skipped,
      robloxLinks,
      flaggedCount: robloxLinks.filter(l => l.isFlagged).length,
    };
  } catch (err) {
    await updateScanLog(scanId, 'error', 0, err.message);
    throw err;
  }
}

// Helper: Create scan log
async function createScanLog(scanType, targetId, targetName = null) {
  const result = await db.run(
    'INSERT INTO scan_logs (scan_type, target_id, target_name) VALUES ($1, $2, $3) RETURNING id',
    [scanType, targetId, targetName]
  );
  return result.rows[0].id;
}

// Helper: Update scan log
async function updateScanLog(scanId, status, totalFound, errorMessage = null) {
  await db.run(
    'UPDATE scan_logs SET status = $1, total_found = $2, completed_at = NOW(), error_message = $3 WHERE id = $4',
    [status, totalFound, errorMessage, scanId]
  );
}

module.exports = {
  lookupDiscordUser,
  getServerInfo,
  scanDiscordServer,
  analyzeServerRisk,
  flagServerMembers,
  scanRobloxLinks,
};
