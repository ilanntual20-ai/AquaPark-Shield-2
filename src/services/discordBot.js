'use strict';

const { Client, GatewayIntentBits, ActivityType } = require('discord.js');
const logger = require('../utils/logger');

let client = null;

async function startBot() {
  const token = process.env.DISCORD_BOT_TOKEN;

  if (!token) {
    logger.info('[DiscordBot] No DISCORD_BOT_TOKEN set — bot disabled');
    return;
  }

  client = new Client({
    intents: [GatewayIntentBits.Guilds],
  });

  client.once('ready', () => {
    logger.info(`[DiscordBot] Logged in as ${client.user.tag}`);

    // Set status
    client.user.setPresence({
      status: 'online',
      activities: [{
        name: process.env.DISCORD_BOT_STATUS || 'Protecting Games',
        type: ActivityType.Watching,
      }],
    });
  });

  client.on('error', (err) => {
    logger.error('[DiscordBot] Error', { error: err.message });
  });

  try {
    await client.login(token);
  } catch (err) {
    logger.error('[DiscordBot] Failed to login', { error: err.message });
  }
}

function stopBot() {
  if (client) {
    client.destroy();
    client = null;
  }
}

module.exports = { startBot, stopBot };
