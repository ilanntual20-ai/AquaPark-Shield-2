#!/usr/bin/env node
'use strict';

require('dotenv').config();

const readline = require('readline');
const { v4: uuidv4 } = require('uuid');

const db     = require('../src/database');
const logger = require('../src/utils/logger');

const rl  = readline.createInterface({ input: process.stdin, output: process.stdout });
const ask = (q) => new Promise((resolve) => rl.question(q, resolve));

async function main() {
  console.log('\n╔══════════════════════════════════════════╗');
  console.log('║        Technified Shield — Setup         ║');
  console.log('╚══════════════════════════════════════════╝\n');

  // ── Initialise schema ────────────────────────────────────────────────────────
  console.log('Connecting to PostgreSQL and initialising schema…');
  await db.initDB();
  console.log('✓  Database schema ready.\n');

  // ── Check ADMIN_KEY ─────────────────────────────────────────────────────────
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey || adminKey === 'change-this-admin-key-immediately') {
    console.log('⚠  WARNING: ADMIN_KEY is not set (or still the default).');
    console.log('   Set it as a Railway environment variable before deploying.\n');
  } else {
    console.log('✓  ADMIN_KEY is configured.\n');
  }

  // ── Check Discord token ──────────────────────────────────────────────────────
  const discordToken = process.env.DISCORD_BOT_TOKEN;
  if (!discordToken || discordToken === 'your-discord-bot-token-here') {
    console.log('ℹ  DISCORD_BOT_TOKEN is not set — Discord scanning will be unavailable.');
    console.log('   See README.md → "Discord Bot Setup" for instructions.\n');
  } else {
    console.log('✓  DISCORD_BOT_TOKEN is configured.\n');
  }

  // ── Create initial API key? ──────────────────────────────────────────────────
  const existing = await db.getOne('SELECT COUNT(*) AS n FROM api_keys');
  const count    = parseInt(existing?.n ?? 0);

  if (count > 0) {
    console.log(`ℹ  Database already has ${count} API key(s). Skipping key creation.\n`);
  } else {
    const create = await ask('Create an initial game-developer API key? (Y/n): ');
    if (!create.trim() || create.trim().toLowerCase() !== 'n') {
      const name  = (await ask('  Key name  (e.g. "My Sword Fight Game"): ')).trim();
      const owner = (await ask('  Owner     (your Roblox username, optional): ')).trim();

      if (!name) {
        console.log('  Skipped — no name provided.\n');
      } else {
        const key = `ts_${uuidv4().replace(/-/g, '')}`;
        await db.run(
          'INSERT INTO api_keys (key_value, name, owner, is_admin) VALUES ($1, $2, $3, FALSE)',
          [key, name, owner || null]
        );
        console.log('\n✓  API key created:');
        console.log(`   Name  : ${name}`);
        console.log(`   Key   : ${key}`);
        console.log('   ⚠  Save this key now — it cannot be recovered!\n');
      }
    }
  }

  // ── Done ────────────────────────────────────────────────────────────────────
  console.log('Setup complete!\n');
  console.log('  Start the API : npm start');
  console.log('  Dev mode      : npm run dev\n');

  rl.close();
  process.exit(0);
}

main().catch((err) => {
  console.error('\nSetup failed:', err.message);
  process.exit(1);
});
