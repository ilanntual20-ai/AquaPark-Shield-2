'use strict';

const db     = require('../database');
const logger = require('../utils/logger');

// ─── Game Developer Auth ──────────────────────────────────────────────────────
async function requireApiKey(req, res, next) {
  try {
    const key = req.headers['x-api-key'] || req.query.api_key;
    if (!key) return res.status(401).json({ error: 'API key required (X-API-Key header)' });

    const apiKey = await db.getOne(
      'SELECT * FROM api_keys WHERE key_value = $1 AND is_active = TRUE',
      [key]
    );
    if (!apiKey) return res.status(401).json({ error: 'Invalid or inactive API key' });

    // Fire-and-forget usage tracking
    db.run(
      'UPDATE api_keys SET last_used = NOW(), request_count = request_count + 1 WHERE id = $1',
      [apiKey.id]
    ).catch(() => {});

    req.apiKey = apiKey;
    next();
  } catch (err) {
    next(err);
  }
}

// ─── Admin Auth ────────────────────────────────────────────────────────────────
async function requireAdmin(req, res, next) {
  try {
    const key = req.headers['x-admin-key'] || req.headers['x-api-key'];
    if (!key) return res.status(401).json({ error: 'Admin key required (X-Admin-Key header)' });

    // Master env key
    if (process.env.ADMIN_KEY && key === process.env.ADMIN_KEY) {
      req.isAdmin = true;
      req.apiKey  = { name: 'master-admin', is_admin: true };
      return next();
    }

    // Database admin key
    const apiKey = await db.getOne(
      'SELECT * FROM api_keys WHERE key_value = $1 AND is_admin = TRUE AND is_active = TRUE',
      [key]
    );
    if (!apiKey) return res.status(403).json({ error: 'Invalid admin key or insufficient permissions' });

    db.run(
      'UPDATE api_keys SET last_used = NOW(), request_count = request_count + 1 WHERE id = $1',
      [apiKey.id]
    ).catch(() => {});

    req.isAdmin = true;
    req.apiKey  = apiKey;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = { requireApiKey, requireAdmin };
