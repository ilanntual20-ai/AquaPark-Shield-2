'use strict';

require('dotenv').config();

const http    = require('http');
const path    = require('path');
const express = require('express');

const logger = require('./utils/logger');
const db     = require('./database');
const ws     = require('./ws');
const sass   = require('./services/sass');
const { startScheduler } = require('./services/scheduler');
const { startBot } = require('./services/discordBot');

const checkRouter    = require('./routes/check');
const adminRouter    = require('./routes/admin');
const scanRouter     = require('./routes/scan');
const lookupRouter   = require('./routes/lookup');
const requestsRouter = require('./routes/requests');

const app    = express();
const server = http.createServer(app);
const PORT   = parseInt(process.env.PORT) || 3000;

// ─── Static dashboard (served before any API routes) ─────────────────────────
app.use(express.static(path.join(__dirname, '..', 'public')));

// Serve admin.html for /admin path (before API routes)
app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, '..', 'public', 'admin.html'));
});

// ─── Global middleware ────────────────────────────────────────────────────────
app.set('trust proxy', 1);
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

app.use((req, _res, next) => {
  logger.debug(`→ ${req.method} ${req.path}`);
  next();
});

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/api/check',    checkRouter);
app.use('/api/requests', requestsRouter);
app.use('/admin/scan',   scanRouter);
app.use('/admin/lookup', lookupRouter);
app.use('/admin',        adminRouter);

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', async (_req, res) => {
  try {
    const [players, groups, keys] = await Promise.all([
      db.getOne('SELECT COUNT(*) AS n FROM flagged_players'),
      db.getOne('SELECT COUNT(*) AS n FROM watched_groups'),
      db.getOne('SELECT COUNT(*) AS n FROM api_keys WHERE is_active = TRUE'),
    ]);
    res.json({
      status:         'ok',
      version:        '1.0.0',
      flaggedPlayers: parseInt(players?.n ?? 0),
      watchedGroups:  parseInt(groups?.n ?? 0),
      apiKeys:        parseInt(keys?.n ?? 0),
      uptime:         Math.floor(process.uptime()),
    });
  } catch (err) {
    res.status(503).json({ status: 'error', error: err.message });
  }
});

// ─── 404 ──────────────────────────────────────────────────────────────────────
app.use((_req, res) => res.status(404).json({ error: 'Not found' }));

// ─── Error handler ────────────────────────────────────────────────────────────
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  logger.error('Unhandled error', { message: err.message, stack: err.stack });
  res.status(500).json({ error: 'Internal server error' });
});

// ─── Start ────────────────────────────────────────────────────────────────────
async function start() {
  // Initialise PostgreSQL schema before accepting requests
  await db.initDB();
  logger.info('[DB] Schema ready');

  if (!process.env.ADMIN_KEY || process.env.ADMIN_KEY === 'change-this-admin-key-immediately') {
    logger.warn('ADMIN_KEY is not set or is the default — please update before going live!');
  }

  ws.init(server);

  server.listen(PORT, () => {
    logger.info(`Technified Shield listening on port ${PORT}`);

    startScheduler();
    startBot();

    // Auto-resume any SASS scan that was paused by the previous deployment
    setTimeout(async () => {
      try {
        const paused = await sass.checkPausedScan();
        if (paused && !sass.getScanState().running) {
          logger.info(`[SASS] Found paused scan — auto-resuming from phase ${paused.pausedAtPhase}`);
          sass.runFullScan({}, paused).catch(err =>
            logger.error(`[SASS] Auto-resume failed: ${err.message}`)
          );
        }
      } catch (err) {
        logger.error(`[SASS] Failed to check for paused scan: ${err.message}`);
      }
    }, 5_000);
  });
}

start().catch((err) => {
  logger.error('Failed to start server', { error: err.message });
  process.exit(1);
});

// ─── Graceful shutdown (Railway / Docker SIGTERM) ─────────────────────────────
process.on('SIGTERM', async () => {
  logger.info('[Server] SIGTERM received — broadcasting shutdown to admin clients');
  // Pause any running SASS scan so it can resume after the deployment
  await sass.pauseScan();
  ws.broadcastShutdown();
  // Give clients 1s to receive the messages before the process dies
  setTimeout(() => process.exit(0), 1_000);
});

module.exports = app;
