'use strict';

const cron     = require('node-cron');
const db       = require('../database');
const { scanGroup } = require('./robloxScanner');
const logger   = require('../utils/logger');

let scheduledTask = null;

// ─── Core rescan logic ────────────────────────────────────────────────────────

async function rescanAllGroups() {
  const groups = db.prepare(
    'SELECT * FROM watched_groups WHERE auto_rescan = 1 ORDER BY last_scanned ASC NULLS FIRST'
  ).all();

  if (groups.length === 0) {
    logger.debug('[Scheduler] No groups to rescan');
    return;
  }

  logger.info(`[Scheduler] Starting scheduled rescan of ${groups.length} group(s)`);

  for (const group of groups) {
    try {
      await scanGroup(group.group_id, 'scheduler');
    } catch (err) {
      logger.error(`[Scheduler] Rescan failed for group ${group.group_id}`, { error: err.message });
    }

    // Pause between groups to be kind to the Roblox API
    await new Promise((r) => setTimeout(r, 3_000));
  }

  logger.info('[Scheduler] Scheduled rescan complete');
}

// ─── Public API ───────────────────────────────────────────────────────────────

function startScheduler() {
  const expr = process.env.RESCAN_CRON || '0 */6 * * *';

  if (!cron.validate(expr)) {
    logger.error(`[Scheduler] Invalid RESCAN_CRON expression: "${expr}" — scheduler not started`);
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
    logger.info('[Scheduler] Stopped');
  }
}

module.exports = { startScheduler, stopScheduler, rescanAllGroups };
