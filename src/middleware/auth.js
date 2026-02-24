'use strict';

const db = require('../database');
const logger = require('../utils/logger');

// ─── Game Developer Auth ──────────────────────────────────────────────────────
// Checks X-API-Key header against the api_keys table.
function requireApiKey(req, res, next) {
  const key = req.headers['x-api-key'] || req.query.api_key;

  if (!key) {
    return res.status(401).json({ error: 'API key required (X-API-Key header)' });
  }

  const apiKey = db.prepare(
    'SELECT * FROM api_keys WHERE key_value = ? AND is_active = 1'
  ).get(key);

  if (!apiKey) {
    return res.status(401).json({ error: 'Invalid or inactive API key' });
  }

  // Track usage (fire-and-forget, non-blocking)
  db.prepare(
    "UPDATE api_keys SET last_used = datetime('now'), request_count = request_count + 1 WHERE id = ?"
  ).run(apiKey.id);

  req.apiKey = apiKey;
  next();
}

// ─── Admin Auth ────────────────────────────────────────────────────────────────
// Checks X-Admin-Key header first against ADMIN_KEY env var, then database admin keys.
function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'] || req.headers['x-api-key'];

  if (!key) {
    return res.status(401).json({ error: 'Admin key required (X-Admin-Key header)' });
  }

  // Allow the master env key
  if (process.env.ADMIN_KEY && key === process.env.ADMIN_KEY) {
    req.isAdmin = true;
    req.apiKey  = { name: 'master-admin', is_admin: 1 };
    logger.debug('Admin request via master key');
    return next();
  }

  // Allow database admin keys
  const apiKey = db.prepare(
    'SELECT * FROM api_keys WHERE key_value = ? AND is_admin = 1 AND is_active = 1'
  ).get(key);

  if (!apiKey) {
    return res.status(403).json({ error: 'Invalid admin key or insufficient permissions' });
  }

  db.prepare(
    "UPDATE api_keys SET last_used = datetime('now'), request_count = request_count + 1 WHERE id = ?"
  ).run(apiKey.id);

  req.isAdmin = true;
  req.apiKey  = apiKey;
  next();
}

module.exports = { requireApiKey, requireAdmin };
