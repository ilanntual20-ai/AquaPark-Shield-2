'use strict';

const { Client, GatewayIntentBits, Partials } = require('discord.js');
const db     = require('../database');
const logger = require('../utils/logger');

let client = null;

function buildClient() {
  const c = new Client({
    intents:  [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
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

function extractInviteCode(input) {
  const match = input.match(/(?:discord\.gg\/|discord\.com\/invite\/)([a-zA-Z0-9-]+)/);
  return match ? match[1] : input.trim();
}

function waitForGuild(bot, guildId, timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const cached = bot.guilds.cache.get(guildId);
    if (cached) return resolve(cached);

    const timer = setTimeout(() => {
      bot.removeListener('guildCreate', handler);
      reject(new Error(`Timed out waiting for guild ${guildId}`));
    }, timeoutMs);

    function handler(guild) {
      if (guild.id === guildId) { clearTimeout(timer); resolve(guild); }
    }
    bot.on('guildCreate', handler);
  });
}

async function scanDiscordServer(inviteInput, flaggedBy = 'system') {
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token || token === 'your-discord-bot-token-here') throw new Error('DISCORD_BOT_TOKEN is not configured');

  const bot = getClient();
  if (!bot.isReady()) await startBot();

  const inviteCode = extractInviteCode(inviteInput);

  const { rows: [{ id: scanId }] } = await db.run(
    "INSERT INTO scan_logs (scan_type, target_id, status) VALUES ('discord_server', $1, 'running') RETURNING id",
    [inviteCode]
  );

  let guild = null;

  try {
    logger.info(`[DiscordBot] Accepting invite: ${inviteCode}`);

    let inviteData;
    try {
      inviteData = await bot.rest.post(`/invites/${inviteCode}`);
    } catch (err) {
      if (err.code === 40006 || /already a member/i.test(err.message)) {
        logger.info('[DiscordBot] Already in this server');
        inviteData = await bot.rest.get(`/invites/${inviteCode}?with_counts=true`);
      } else {
        throw new Error(`Failed to accept invite "${inviteCode}": ${err.message}`);
      }
    }

    const guildId = inviteData?.guild?.id;
    if (!guildId) throw new Error('Could not resolve a guild ID from the invite response');

    guild = await waitForGuild(bot, guildId);
    await db.run('UPDATE scan_logs SET target_name = $1 WHERE id = $2', [guild.name, scanId]);

    logger.info(`[DiscordBot] Fetching all members of "${guild.name}"...`);
    await guild.members.fetch();

    const humanMembers = [...guild.members.cache.values()].filter((m) => !m.user.bot);
    logger.info(`[DiscordBot] ${humanMembers.length} human members`);

    await db.transaction(async (client) => {
      for (const m of humanMembers) {
        await client.query(`
          INSERT INTO discord_flagged (discord_id, discord_username, server_id, server_name, flagged_by)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (discord_id) DO UPDATE SET
            discord_username = EXCLUDED.discord_username,
            server_id        = EXCLUDED.server_id,
            server_name      = EXCLUDED.server_name
        `, [m.user.id, m.user.tag ?? m.user.username, guild.id, guild.name, flaggedBy]);
      }
    });

    await db.run(`
      INSERT INTO watched_servers (server_id, server_name, last_scanned, member_count, added_by)
      VALUES ($1, $2, NOW(), $3, $4)
      ON CONFLICT (server_id) DO UPDATE SET
        server_name  = EXCLUDED.server_name,
        last_scanned = EXCLUDED.last_scanned,
        member_count = EXCLUDED.member_count
    `, [guild.id, guild.name, humanMembers.length, flaggedBy]);

    await db.run(`
      UPDATE scan_logs SET status = 'completed', total_found = $1, completed_at = NOW() WHERE id = $2
    `, [humanMembers.length, scanId]);

    logger.info(`[DiscordBot] Leaving "${guild.name}"...`);
    await guild.leave();
    logger.info(`[DiscordBot] Scan complete — "${guild.name}": ${humanMembers.length} members flagged`);

    return { scanId, serverName: guild.name, guildId: guild.id, totalFlagged: humanMembers.length };

  } catch (err) {
    await db.run(`
      UPDATE scan_logs SET status = 'failed', error_message = $1, completed_at = NOW() WHERE id = $2
    `, [err.message, scanId]);

    if (guild) { try { await guild.leave(); } catch (_) {} }
    logger.error('[DiscordBot] Scan failed', { error: err.message });
    throw err;
  }
}

module.exports = { startBot, scanDiscordServer };
