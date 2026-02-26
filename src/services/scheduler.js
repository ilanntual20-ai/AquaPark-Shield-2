'use strict';

const cron            = require('node-cron');
const db              = require('../database');
const { scanGroup }   = require('./robloxScanner');
const { runDiscovery } = require('./autoDiscovery');
const logger          = require('../utils/logger');

let scheduledTask   = null;
let discoveryTask   = null;

async function rescanAllGroups() {
  const groups = await db.getAll(
    'SELECT * FROM watched_groups WHERE auto_rescan = TRUE ORDER BY last_scanned ASC NULLS FIRST'
  );

  if (groups.length === 0) {
    logger.debug('[Scheduler] No groups to rescan');
    return;
  }

  // Get stored Roblox cookie
  const cookieSetting = await db.getOne(
    "SELECT value FROM discovery_settings WHERE key = 'roblox_cookie'"
  );
  const robloxCookie = cookieSetting?.value?.trim() || null;

  if (robloxCookie) {
    logger.info(`[Scheduler] Using stored Roblox cookie for rescans`);
  }

  logger.info(`[Scheduler] Starting rescan of ${groups.length} group(s)`);

  for (const group of groups) {
    try {
      await scanGroup(group.group_id, 'scheduler', group.scan_reason || '', robloxCookie);
    } catch (err) {
      logger.error(`[Scheduler] Rescan failed for group ${group.group_id}`, { error: err.message });
    }
    await new Promise((r) => setTimeout(r, 3_000));
  }

  logger.info('[Scheduler] Rescan complete');
}

function startScheduler() {
  const expr = process.env.RESCAN_CRON || '0 */6 * * *';

  if (!cron.validate(expr)) {
    logger.error(`[Scheduler] Invalid RESCAN_CRON expression: "${expr}" — not started`);
    return;
  }

  scheduledTask = cron.schedule(expr, () => {
    rescanAllGroups().catch((err) =>
      logger.error('[Scheduler] Unhandled rescan error', { error: err.message })
    );
  });

  logger.info(`[Scheduler] Started — cron: "${expr}"`);
}

function stopScheduler() {
  if (scheduledTask)  { scheduledTask.stop();  scheduledTask  = null; }
  if (discoveryTask)  { discoveryTask.stop();  discoveryTask  = null; }
}

async function runDiscoveryIfEnabled() {
  try {
    const setting = await db.getOne(
      "SELECT value FROM discovery_settings WHERE key = 'enabled'"
    );
    if (setting?.value !== 'true') {
      logger.debug('[Scheduler] Auto-discovery is disabled');
      return;
    }

    logger.info('[Scheduler] Starting auto-discovery run');
    await runDiscovery();
  } catch (err) {
    logger.error('[Scheduler] Auto-discovery failed', { error: err.message });
  }
}

function startDiscoveryScheduler() {
  const expr = process.env.DISCOVERY_CRON || '0 3 * * *'; // Default: 3 AM daily

  if (!cron.validate(expr)) {
    logger.error(`[Scheduler] Invalid DISCOVERY_CRON expression: "${expr}"`);
    return;
  }

  discoveryTask = cron.schedule(expr, () => {
    runDiscoveryIfEnabled().catch((err) =>
      logger.error('[Scheduler] Unhandled discovery error', { error: err.message })
    );
  });

  logger.info(`[Scheduler] Discovery scheduler started — cron: "${expr}"`);
}

module.exports = {
  startScheduler,
  stopScheduler,
  rescanAllGroups,
  startDiscoveryScheduler,
  runDiscoveryIfEnabled,
};
