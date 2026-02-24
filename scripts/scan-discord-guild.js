#!/usr/bin/env node
'use strict';

/**
 * scan-discord-guild.js
 *
 * Fetches all human members of a Discord guild via the bot token
 * and flags them in Technified Shield via the admin API.
 *
 * Requirements:
 *   - DISCORD_BOT_TOKEN must be set in .env (bot must be in the target guild)
 *   - ADMIN_KEY must be set in .env
 *   - API_BASE_URL must be set in .env (or defaults to http://localhost:3000)
 *
 * Usage:
 *   node scripts/scan-discord-guild.js <guildId> [notes]
 *
 * Examples:
 *   node scripts/scan-discord-guild.js 123456789012345678
 *   node scripts/scan-discord-guild.js 123456789012345678 "Condo server members"
 */

require('dotenv').config();
const axios = require('axios');

// ─── Args & env ───────────────────────────────────────────────────────────────

const GUILD_ID  = process.argv[2];
const BOT_TOKEN = process.env.DISCORD_BOT_TOKEN;
const ADMIN_KEY = process.env.ADMIN_KEY;
const API_BASE  = (process.env.API_BASE_URL || 'http://localhost:3000').replace(/\/$/, '');
const NOTES     = process.argv[3] || 'Member of flagged Discord server';

if (!GUILD_ID) {
  console.error('\nUsage: node scripts/scan-discord-guild.js <guildId> [notes]\n');
  process.exit(1);
}
if (!BOT_TOKEN || BOT_TOKEN === 'your-discord-bot-token-here') {
  console.error('\nError: DISCORD_BOT_TOKEN is not set in .env\n');
  process.exit(1);
}
if (!ADMIN_KEY || ADMIN_KEY === 'change-this-admin-key-immediately') {
  console.error('\nError: ADMIN_KEY is not set in .env\n');
  process.exit(1);
}

// ─── HTTP clients ─────────────────────────────────────────────────────────────

const discord = axios.create({
  baseURL: 'https://discord.com/api/v10',
  headers: { Authorization: `Bot ${BOT_TOKEN}` },
  timeout: 15_000,
});

const api = axios.create({
  baseURL: API_BASE,
  headers: { 'X-Admin-Key': ADMIN_KEY, 'Content-Type': 'application/json' },
  timeout: 10_000,
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ─── Discord helpers ──────────────────────────────────────────────────────────

async function getGuildName(guildId) {
  try {
    const res = await discord.get(`/guilds/${guildId}`);
    return res.data.name;
  } catch (e) {
    if (e.response?.status === 403 || e.response?.status === 404) {
      console.error(`\nError: Bot is not in guild ${guildId} or the guild does not exist.`);
      console.error('Invite the bot to the server first, then re-run this script.\n');
      process.exit(1);
    }
    return guildId; // fallback
  }
}

async function fetchAllMembers(guildId) {
  const members = [];
  let after = '0';

  process.stdout.write('  Fetching members');

  while (true) {
    let res;
    try {
      res = await discord.get(`/guilds/${guildId}/members?limit=1000&after=${after}`);
    } catch (e) {
      if (e.response?.status === 429) {
        const wait = (e.response.data?.retry_after ?? 1) * 1000;
        process.stdout.write(` [rate limited, waiting ${Math.ceil(wait / 1000)}s]`);
        await sleep(wait);
        continue;
      }
      throw e;
    }

    const batch = res.data;
    if (!batch.length) break;

    for (const m of batch) {
      if (!m.user?.bot) {
        members.push({ id: m.user.id, username: m.user.username });
      }
    }

    process.stdout.write('.');

    if (batch.length < 1000) break;
    after = batch[batch.length - 1].user.id;
    await sleep(300); // stay under rate limit
  }

  process.stdout.write('\n');
  return members;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║     Technified Shield — Discord Guild Scanner    ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  // 1. Resolve guild name
  console.log(`Guild ID : ${GUILD_ID}`);
  const guildName = await getGuildName(GUILD_ID);
  console.log(`Guild    : ${guildName}`);
  console.log(`API      : ${API_BASE}\n`);

  // 2. Fetch all members
  const members = await fetchAllMembers(GUILD_ID);
  console.log(`  → ${members.length} human members found\n`);

  if (members.length === 0) {
    console.log('Nothing to flag.\n');
    process.exit(0);
  }

  const notes = `${NOTES} (${guildName})`;

  // 3. Flag each member via the API
  console.log('Flagging members via API...');
  let success = 0, skipped = 0, failed = 0;

  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    try {
      await api.post('/admin/discord-flagged', {
        discordId: m.id,
        username:  m.username,
        notes,
      });
      success++;
    } catch (e) {
      if (e.response?.status === 400) {
        skipped++; // already flagged or invalid
      } else {
        failed++;
      }
    }

    // Progress every 25 members
    if ((i + 1) % 25 === 0 || i + 1 === members.length) {
      process.stdout.write(
        `\r  ${i + 1}/${members.length} — ✓ ${success} flagged  ↷ ${skipped} skipped  ✗ ${failed} failed   `
      );
    }

    await sleep(40); // gentle on the API
  }

  console.log('\n');
  console.log('─────────────────────────────');
  console.log(`  Flagged  : ${success}`);
  console.log(`  Skipped  : ${skipped}`);
  console.log(`  Failed   : ${failed}`);
  console.log(`  Total    : ${members.length}`);
  console.log('─────────────────────────────\n');
  console.log('Done! Check the Discord section in the dashboard.\n');
}

main().catch((err) => {
  const msg = err.response?.data?.message ?? err.message;
  console.error(`\nFatal error: ${msg}\n`);
  process.exit(1);
});
