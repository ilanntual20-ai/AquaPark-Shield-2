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
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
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

/**
 * Send a direct message to a Discord user
 * @param {string} userId - Discord user ID
 * @param {string} message - Message content
 * @returns {Promise<boolean>} - Whether the DM was sent successfully
 */
async function sendDM(userId, message) {
  if (!client) {
    logger.warn('[DiscordBot] Cannot send DM — bot not initialized');
    return false;
  }

  try {
    const user = await client.users.fetch(userId);
    await user.send(message);
    logger.info(`[DiscordBot] DM sent to ${user.tag} (${userId})`);
    return true;
  } catch (err) {
    // Common errors: user has DMs disabled, not in shared server, invalid user ID
    logger.warn(`[DiscordBot] Failed to send DM to ${userId}`, { error: err.message });
    return false;
  }
}

/**
 * Check if the bot is connected and ready
 * @returns {boolean}
 */
function isReady() {
  return client?.isReady() ?? false;
}

module.exports = { startBot, stopBot, sendDM, isReady };
