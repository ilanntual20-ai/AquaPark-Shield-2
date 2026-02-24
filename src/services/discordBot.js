'use strict';

const { Client, GatewayIntentBits, Partials } = require('discord.js');
const db     = require('../database');
const logger = require('../utils/logger');

let client = null;

// ─── Bot client (singleton) ───────────────────────────────────────────────────

function buildClient() {
  const c = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
    ],
    partials: [Partials.GuildMember],
  });

  c.on('error', (err) => logger.error('[DiscordBot] Client error', { error: err.message }));
  c.on('warn',  (msg) => logger.warn('[DiscordBot] Warning', { msg }));

  return c;
}

function getClient() {
  if (!client) client = buildClient();
  return client;
}

// ─── Login ────────────────────────────────────────────────────────────────────

async function startBot() {
  const token = process.env.DISCORD_BOT_TOKEN;

  if (!token || token === 'your-discord-bot-token-here') {
    logger.warn('[DiscordBot] DISCORD_BOT_TOKEN not set — Discord scanning disabled');
    return false;
  }

  const bot = getClient();
  if (bot.isReady()) return true;

  await bot.login(token);
  logger.info(`[DiscordBot] Logged in as ${bot.user?.tag}`);
  return true;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function extractInviteCode(input) {
  const match = input.match(/(?:discord\.gg\/|discord\.com\/invite\/)([a-zA-Z0-9-]+)/);
  return match ? match[1] : input.trim();
}

function waitForGuild(bot, guildId, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    // Already in cache (bot was already in the server)
    const cached = bot.guilds.cache.get(guildId);
    if (cached) return resolve(cached);

    const timer = setTimeout(() => {
      bot.removeListener('guildCreate', handler);
      reject(new Error(`Timed out waiting for guild ${guildId} to appear`));
    }, timeoutMs);

    function handler(guild) {
      if (guild.id === guildId) {
        clearTimeout(timer);
        resolve(guild);
      }
    }

    bot.on('guildCreate', handler);
  });
}

// ─── Public: scan a Discord server ───────────────────────────────────────────

/**
 * Accepts a Discord invite, scans all non-bot members, stores them,
 * then leaves the server.
 * Returns { scanId, serverName, guildId, totalFlagged }.
 */
async function scanDiscordServer(inviteInput, flaggedBy = 'system') {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token || token === 'your-discord-bot-token-here') {
    throw new Error('DISCORD_BOT_TOKEN is not configured');
  }

  const bot = getClient();
  if (!bot.isReady()) await startBot();

  const inviteCode = extractInviteCode(inviteInput);

  const { lastInsertRowid: scanId } = db.prepare(`
    INSERT INTO scan_logs (scan_type, target_id, status)
    VALUES ('discord_server', ?, 'running')
  `).run(inviteCode);

  let guild = null;

  try {
    logger.info(`[DiscordBot] Accepting invite: ${inviteCode}`);

    // Use the Discord REST API to accept / resolve the invite.
    // Response shape: { code, guild: { id, name, ... }, ... }
    let inviteData;
    try {
      inviteData = await bot.rest.post(`/invites/${inviteCode}`);
    } catch (err) {
      // 40006 = already in this server
      if (err.code === 40006 || /already a member/i.test(err.message)) {
        logger.info('[DiscordBot] Bot is already in this server, continuing...');
        // Resolve invite to get guild id without joining
        const resolved = await bot.rest.get(`/invites/${inviteCode}?with_counts=true`);
        inviteData = resolved;
      } else {
        throw new Error(`Failed to accept invite "${inviteCode}": ${err.message}`);
      }
    }

    const guildId   = inviteData?.guild?.id;
    const guildName = inviteData?.guild?.name || guildId;

    if (!guildId) {
      throw new Error('Could not resolve a guild ID from the invite response');
    }

    logger.info(`[DiscordBot] Waiting for guild "${guildName}" (${guildId}) to be ready...`);
    guild = await waitForGuild(bot, guildId);

    db.prepare("UPDATE scan_logs SET target_name = ? WHERE id = ?").run(guild.name, scanId);
    logger.info(`[DiscordBot] Fetching all members of "${guild.name}"...`);

    // GUILD_MEMBERS intent must be enabled in the Developer Portal
    await guild.members.fetch();
    const allMembers = guild.members.cache;

    const humanMembers = [...allMembers.values()].filter((m) => !m.user.bot);
    logger.info(`[DiscordBot] Fetched ${humanMembers.length} human members (${allMembers.size} total)`);

    // Bulk-upsert discord_flagged
    const upsert = db.prepare(`
      INSERT INTO discord_flagged (discord_id, discord_username, server_id, server_name, flagged_by)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(discord_id) DO UPDATE SET
        discord_username = excluded.discord_username,
        server_id        = excluded.server_id,
        server_name      = excluded.server_name
    `);

    const bulkInsert = db.transaction((members) => {
      for (const m of members) {
        upsert.run(
          m.user.id,
          m.user.tag ?? m.user.username,
          guild.id,
          guild.name,
          flaggedBy
        );
      }
    });

    bulkInsert(humanMembers);

    // Upsert watched_servers
    db.prepare(`
      INSERT INTO watched_servers (server_id, server_name, last_scanned, member_count, added_by)
      VALUES (?, ?, datetime('now'), ?, ?)
      ON CONFLICT(server_id) DO UPDATE SET
        server_name  = excluded.server_name,
        last_scanned = excluded.last_scanned,
        member_count = excluded.member_count
    `).run(guild.id, guild.name, humanMembers.length, flaggedBy);

    // Finalise scan log
    db.prepare(`
      UPDATE scan_logs
      SET status = 'completed', total_found = ?, completed_at = datetime('now')
      WHERE id = ?
    `).run(humanMembers.length, scanId);

    logger.info(`[DiscordBot] Leaving "${guild.name}"...`);
    await guild.leave();
    logger.info(`[DiscordBot] Scan complete — "${guild.name}": ${humanMembers.length} members flagged`);

    return { scanId, serverName: guild.name, guildId: guild.id, totalFlagged: humanMembers.length };

  } catch (err) {
    db.prepare(`
      UPDATE scan_logs
      SET status = 'failed', error_message = ?, completed_at = datetime('now')
      WHERE id = ?
    `).run(err.message, scanId);

    // Best-effort leave on failure
    if (guild) {
      try { await guild.leave(); } catch (_) {}
    }

    logger.error('[DiscordBot] Scan failed', { error: err.message });
    throw err;
  }
}

module.exports = { startBot, scanDiscordServer };
