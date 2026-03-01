'use strict';

const cron            = require('node-cron');
const db              = require('../database');
const { scanGroup }   = require('./robloxScanner');
const logger          = require('../utils/logger');

let scheduledTask = null;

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
  if (scheduledTask) {
    scheduledTask.stop();
    scheduledTask = null;
  }
}

module.exports = {
  startScheduler,
  stopScheduler,
  rescanAllGroups,
};
