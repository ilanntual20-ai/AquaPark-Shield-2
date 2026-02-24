'use strict';

require('dotenv').config();

const path    = require('path');
const express = require('express');

const logger         = require('./utils/logger');
const db             = require('./database');
const { startBot }   = require('./services/discordBot');
const { startScheduler } = require('./services/scheduler');

const checkRouter = require('./routes/check');
const adminRouter = require('./routes/admin');
const scanRouter  = require('./routes/scan');

const app  = express();
const PORT = parseInt(process.env.PORT) || 3000;

// ─── Static dashboard (served before any API routes) ─────────────────────────
app.use(express.static(path.join(__dirname, '..', 'public')));

// ─── Global middleware ────────────────────────────────────────────────────────
app.set('trust proxy', 1); // needed for rate-limit keyGenerator to see real IPs behind a proxy
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));

// Simple request logger
app.use((req, _res, next) => {
  logger.debug(`→ ${req.method} ${req.path}`);
  next();
});

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/api/check', checkRouter);
app.use('/admin/scan', scanRouter);   // must be mounted before /admin so it matches first
app.use('/admin', adminRouter);

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  const flagged = db.prepare('SELECT COUNT(*) as n FROM flagged_players').get().n;
  res.json({
    status:        'ok',
    version:       '1.0.0',
    flaggedPlayers: flagged,
    uptime:        Math.floor(process.uptime()),
  });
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
app.listen(PORT, async () => {
  logger.info(`Technified Shield listening on port ${PORT}`);

  // Warn if admin key is still the default
  if (!process.env.ADMIN_KEY || process.env.ADMIN_KEY === 'change-this-admin-key-immediately') {
    logger.warn('ADMIN_KEY is not set or is the default — please update your .env before going live!');
  }

  // Start Discord bot (non-blocking — bot is optional)
  startBot().catch((err) =>
    logger.warn('Discord bot did not start', { error: err.message })
  );

  // Start cron-based group rescanner
  startScheduler();
});

module.exports = app; // exported for testing
