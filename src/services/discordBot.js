'use strict';

const {
  Client,
  GatewayIntentBits,
  ActivityType,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
} = require('discord.js');
const axios = require('axios');
const logger = require('../utils/logger');
const db = require('../database');

let client = null;

// Slash command definitions
const commands = [
  new SlashCommandBuilder()
    .setName('check')
    .setDescription('Check if a Roblox player is flagged')
    .addStringOption(opt =>
      opt.setName('player')
        .setDescription('Roblox username or ID')
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName('stats')
    .setDescription('Show Shield statistics'),

  new SlashCommandBuilder()
    .setName('request-status')
    .setDescription('Check the status of your API key request'),

  new SlashCommandBuilder()
    .setName('flag')
    .setDescription('Flag a Roblox player (Admin only)')
    .addStringOption(opt =>
      opt.setName('player')
        .setDescription('Roblox username or ID')
        .setRequired(true)
    )
    .addStringOption(opt =>
      opt.setName('reason')
        .setDescription('Reason for flagging')
        .setRequired(true)
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),
].map(cmd => cmd.toJSON());

async function registerCommands(clientId) {
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_BOT_TOKEN);

  try {
    logger.info('[DiscordBot] Registering slash commands...');
    await rest.put(Routes.applicationCommands(clientId), { body: commands });
    logger.info('[DiscordBot] Slash commands registered');
  } catch (err) {
    logger.error('[DiscordBot] Failed to register commands', { error: err.message });
  }
}

// Resolve username to Roblox ID
async function resolvePlayer(input) {
  const trimmed = input.trim().replace(/^@/, '');

  // If it's already a numeric ID
  if (/^\d+$/.test(trimmed)) {
    try {
      const res = await axios.get(`https://users.roblox.com/v1/users/${trimmed}`, { timeout: 8000 });
      return { id: String(res.data.id), username: res.data.name };
    } catch {
      return { id: trimmed, username: null };
    }
  }

  // Resolve username to ID
  try {
    const res = await axios.post(
      'https://users.roblox.com/v1/usernames/users',
      { usernames: [trimmed], excludeBannedUsers: false },
      { timeout: 8000 }
    );
    if (res.data.data?.length > 0) {
      const user = res.data.data[0];
      return { id: String(user.id), username: user.name };
    }
  } catch {}

  return null;
}

// Command handlers
async function handleCheck(interaction) {
  await interaction.deferReply();

  const input = interaction.options.getString('player');
  const player = await resolvePlayer(input);

  if (!player) {
    return interaction.editReply({
      embeds: [new EmbedBuilder()
        .setColor(0xef4444)
        .setTitle('Player Not Found')
        .setDescription(`Could not find Roblox player: **${input}**`)
      ],
    });
  }

  const flagged = await db.getOne(
    'SELECT roblox_id, roblox_username, reason, flagged_at FROM flagged_players WHERE roblox_id = $1',
    [player.id]
  );

  if (flagged) {
    return interaction.editReply({
      embeds: [new EmbedBuilder()
        .setColor(0xef4444)
        .setTitle('Player Flagged')
        .setDescription(`**${player.username || player.id}** is flagged in Shield.`)
        .addFields(
          { name: 'Roblox ID', value: player.id, inline: true },
          { name: 'Reason', value: flagged.reason || 'No reason provided', inline: false },
          { name: 'Flagged At', value: new Date(flagged.flagged_at).toLocaleDateString(), inline: true },
        )
        .setThumbnail(`https://www.roblox.com/headshot-thumbnail/image?userId=${player.id}&width=150&height=150&format=png`)
      ],
    });
  }

  return interaction.editReply({
    embeds: [new EmbedBuilder()
      .setColor(0x22c55e)
      .setTitle('Player Clean')
      .setDescription(`**${player.username || player.id}** is not flagged.`)
      .addFields(
        { name: 'Roblox ID', value: player.id, inline: true },
      )
      .setThumbnail(`https://www.roblox.com/headshot-thumbnail/image?userId=${player.id}&width=150&height=150&format=png`)
    ],
  });
}

async function handleStats(interaction) {
  await interaction.deferReply();

  try {
    const [players, groups, keys] = await Promise.all([
      db.getOne('SELECT COUNT(*) AS n FROM flagged_players'),
      db.getOne('SELECT COUNT(*) AS n FROM watched_groups'),
      db.getOne('SELECT COUNT(*) AS n FROM api_keys WHERE is_active = TRUE'),
    ]);

    return interaction.editReply({
      embeds: [new EmbedBuilder()
        .setColor(0xffffff)
        .setTitle('Shield Statistics')
        .addFields(
          { name: 'Flagged Players', value: parseInt(players.n).toLocaleString(), inline: true },
          { name: 'Watched Groups', value: parseInt(groups.n).toLocaleString(), inline: true },
          { name: 'Protected Games', value: parseInt(keys.n).toLocaleString(), inline: true },
        )
        .setFooter({ text: 'Shield by Technified' })
        .setTimestamp()
      ],
    });
  } catch (err) {
    return interaction.editReply({
      embeds: [new EmbedBuilder()
        .setColor(0xef4444)
        .setTitle('Error')
        .setDescription('Failed to fetch statistics.')
      ],
    });
  }
}

async function handleRequestStatus(interaction) {
  await interaction.deferReply({ ephemeral: true });

  const discordId = interaction.user.id;

  const request = await db.getOne(
    'SELECT * FROM api_requests WHERE discord_id = $1 ORDER BY created_at DESC LIMIT 1',
    [discordId]
  );

  if (!request) {
    return interaction.editReply({
      embeds: [new EmbedBuilder()
        .setColor(0x525252)
        .setTitle('No Request Found')
        .setDescription('You have not submitted an API key request.\n\nVisit [shield.technified.xyz](https://shield.technified.xyz) to request access.')
      ],
    });
  }

  const statusColors = {
    pending: 0xeab308,
    approved: 0x22c55e,
    rejected: 0xef4444,
  };

  const statusEmojis = {
    pending: '⏳',
    approved: '✅',
    rejected: '❌',
  };

  const embed = new EmbedBuilder()
    .setColor(statusColors[request.status] || 0x525252)
    .setTitle(`${statusEmojis[request.status] || ''} Request Status: ${request.status.charAt(0).toUpperCase() + request.status.slice(1)}`)
    .addFields(
      { name: 'Game', value: request.game, inline: true },
      { name: 'Submitted', value: new Date(request.created_at).toLocaleDateString(), inline: true },
    );

  if (request.status === 'rejected' && request.response_message) {
    embed.addFields({ name: 'Reason', value: request.response_message });
  }

  if (request.status === 'pending') {
    embed.setFooter({ text: 'We typically respond within 24 hours.' });
  }

  return interaction.editReply({ embeds: [embed] });
}

async function handleFlag(interaction) {
  await interaction.deferReply();

  const input = interaction.options.getString('player');
  const reason = interaction.options.getString('reason');
  const player = await resolvePlayer(input);

  if (!player) {
    return interaction.editReply({
      embeds: [new EmbedBuilder()
        .setColor(0xef4444)
        .setTitle('Player Not Found')
        .setDescription(`Could not find Roblox player: **${input}**`)
      ],
    });
  }

  // Check if already flagged
  const existing = await db.getOne(
    'SELECT roblox_id FROM flagged_players WHERE roblox_id = $1',
    [player.id]
  );

  const flaggedBy = `${interaction.user.tag} (Discord)`;

  await db.run(`
    INSERT INTO flagged_players (roblox_id, roblox_username, reason, flagged_by, source)
    VALUES ($1, $2, $3, $4, 'discord')
    ON CONFLICT (roblox_id) DO UPDATE SET
      roblox_username = EXCLUDED.roblox_username,
      reason = EXCLUDED.reason,
      flagged_by = EXCLUDED.flagged_by
  `, [player.id, player.username, reason, flaggedBy]);

  logger.info(`[DiscordBot] Player flagged via Discord: ${player.id}`, {
    by: interaction.user.tag,
    reason,
  });

  return interaction.editReply({
    embeds: [new EmbedBuilder()
      .setColor(0x22c55e)
      .setTitle(existing ? 'Player Updated' : 'Player Flagged')
      .setDescription(`**${player.username || player.id}** has been ${existing ? 'updated' : 'flagged'}.`)
      .addFields(
        { name: 'Roblox ID', value: player.id, inline: true },
        { name: 'Reason', value: reason, inline: false },
        { name: 'Flagged By', value: interaction.user.tag, inline: true },
      )
      .setThumbnail(`https://www.roblox.com/headshot-thumbnail/image?userId=${player.id}&width=150&height=150&format=png`)
      .setTimestamp()
    ],
  });
}

async function startBot() {
  const token = process.env.DISCORD_BOT_TOKEN;

  if (!token) {
    logger.info('[DiscordBot] No DISCORD_BOT_TOKEN set — bot disabled');
    return;
  }

  client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages],
  });

  client.once('ready', async () => {
    logger.info(`[DiscordBot] Logged in as ${client.user.tag}`);

    // Register slash commands
    await registerCommands(client.user.id);

    // Set status
    client.user.setPresence({
      status: 'online',
      activities: [{
        name: process.env.DISCORD_BOT_STATUS || 'Protecting Games',
        type: ActivityType.Watching,
      }],
    });
  });

  // Handle slash commands
  client.on('interactionCreate', async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    try {
      switch (interaction.commandName) {
        case 'check':
          await handleCheck(interaction);
          break;
        case 'stats':
          await handleStats(interaction);
          break;
        case 'request-status':
          await handleRequestStatus(interaction);
          break;
        case 'flag':
          await handleFlag(interaction);
          break;
      }
    } catch (err) {
      logger.error(`[DiscordBot] Command error: ${interaction.commandName}`, { error: err.message });
      const reply = { content: 'An error occurred while processing this command.', ephemeral: true };
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply(reply).catch(() => {});
      } else {
        await interaction.reply(reply).catch(() => {});
      }
    }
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
    logger.warn(`[DiscordBot] Failed to send DM to ${userId}`, { error: err.message });
    return false;
  }
}

function isReady() {
  return client?.isReady() ?? false;
}

module.exports = { startBot, stopBot, sendDM, isReady };
