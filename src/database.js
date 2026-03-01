'use strict';

const { Pool } = require('pg');
const logger   = require('./utils/logger');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Railway requires SSL in production
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
  max: 20,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 5_000,
});

pool.on('error', (err) => {
  logger.error('[DB] Unexpected pool error', { error: err.message });
});

// ─── Convenience wrappers ─────────────────────────────────────────────────────

/** Run a query and return the full pg Result object. */
async function run(sql, params = []) {
  return pool.query(sql, params);
}

/** Return the first row, or null. */
async function getOne(sql, params = []) {
  const result = await pool.query(sql, params);
  return result.rows[0] ?? null;
}

/** Return all rows. */
async function getAll(sql, params = []) {
  const result = await pool.query(sql, params);
  return result.rows;
}

/** Run fn(client) inside a BEGIN/COMMIT transaction. Rolls back on error. */
async function transaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ─── Schema init ──────────────────────────────────────────────────────────────

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS flagged_players (
      id              SERIAL PRIMARY KEY,
      roblox_id       TEXT UNIQUE NOT NULL,
      roblox_username TEXT,
      reason          TEXT        DEFAULT 'NSFW/Condo community member',
      flagged_at      TIMESTAMPTZ DEFAULT NOW(),
      flagged_by      TEXT        DEFAULT 'system',
      source          TEXT        DEFAULT 'manual',
      notes           TEXT
    );

    CREATE TABLE IF NOT EXISTS discord_flagged (
      id               SERIAL PRIMARY KEY,
      discord_id       TEXT UNIQUE NOT NULL,
      discord_username TEXT,
      server_id        TEXT,
      server_name      TEXT,
      flagged_at       TIMESTAMPTZ DEFAULT NOW(),
      flagged_by       TEXT        DEFAULT 'system',
      notes            TEXT
    );

    CREATE TABLE IF NOT EXISTS api_keys (
      id            SERIAL PRIMARY KEY,
      key_value     TEXT UNIQUE NOT NULL,
      name          TEXT        NOT NULL,
      owner         TEXT,
      is_admin      BOOLEAN     DEFAULT FALSE,
      is_active     BOOLEAN     DEFAULT TRUE,
      created_at    TIMESTAMPTZ DEFAULT NOW(),
      last_used     TIMESTAMPTZ,
      request_count INTEGER     DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS scan_logs (
      id            SERIAL PRIMARY KEY,
      scan_type     TEXT        NOT NULL,
      target_id     TEXT        NOT NULL,
      target_name   TEXT,
      total_found   INTEGER     DEFAULT 0,
      status        TEXT        DEFAULT 'pending',
      started_at    TIMESTAMPTZ DEFAULT NOW(),
      completed_at  TIMESTAMPTZ,
      error_message TEXT
    );

    CREATE TABLE IF NOT EXISTS watched_groups (
      id           SERIAL PRIMARY KEY,
      group_id     TEXT UNIQUE NOT NULL,
      group_name   TEXT,
      added_at     TIMESTAMPTZ DEFAULT NOW(),
      added_by     TEXT        DEFAULT 'admin',
      last_scanned TIMESTAMPTZ,
      member_count INTEGER     DEFAULT 0,
      auto_rescan  BOOLEAN     DEFAULT TRUE
    );

    CREATE TABLE IF NOT EXISTS watched_servers (
      id           SERIAL PRIMARY KEY,
      server_id    TEXT UNIQUE NOT NULL,
      server_name  TEXT,
      added_at     TIMESTAMPTZ DEFAULT NOW(),
      added_by     TEXT        DEFAULT 'admin',
      last_scanned TIMESTAMPTZ,
      member_count INTEGER     DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_fp_roblox_id  ON flagged_players(roblox_id);
    CREATE INDEX IF NOT EXISTS idx_df_discord_id ON discord_flagged(discord_id);
    CREATE INDEX IF NOT EXISTS idx_ak_key_value  ON api_keys(key_value);
    CREATE INDEX IF NOT EXISTS idx_sl_started_at ON scan_logs(started_at DESC);

    ALTER TABLE watched_groups ADD COLUMN IF NOT EXISTS scan_reason TEXT;
    ALTER TABLE scan_logs      ADD COLUMN IF NOT EXISTS scan_reason TEXT;

    CREATE TABLE IF NOT EXISTS discovery_settings (
      id                 SERIAL PRIMARY KEY,
      key                TEXT UNIQUE NOT NULL,
      value              TEXT NOT NULL,
      updated_at         TIMESTAMPTZ DEFAULT NOW()
    );

    INSERT INTO discovery_settings (key, value) VALUES
      ('enabled', 'false'),
      ('risk_threshold', '25'),
      ('friend_threshold', '3'),
      ('sample_size', '50'),
      ('roblox_cookie', '')
    ON CONFLICT (key) DO NOTHING;

    CREATE TABLE IF NOT EXISTS api_requests (
      id                SERIAL PRIMARY KEY,
      discord_id        TEXT NOT NULL,
      discord_username  TEXT NOT NULL,
      roblox_username   TEXT NOT NULL,
      game              TEXT NOT NULL,
      group_id          TEXT,
      reason            TEXT,
      status            TEXT DEFAULT 'pending',
      created_at        TIMESTAMPTZ DEFAULT NOW(),
      reviewed_at       TIMESTAMPTZ,
      reviewed_by       TEXT,
      response_message  TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_ar_status ON api_requests(status);
    CREATE INDEX IF NOT EXISTS idx_ar_discord_id ON api_requests(discord_id);

    ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS roblox_group_id TEXT;
    ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS discord_id TEXT;

    -- SASS (Shield Automatic Search System) findings
    CREATE TABLE IF NOT EXISTS sass_findings (
      id              SERIAL PRIMARY KEY,
      type            TEXT NOT NULL,  -- 'user' or 'group'
      target_id       TEXT NOT NULL,
      target_name     TEXT,
      reason          TEXT NOT NULL,
      confidence      INTEGER DEFAULT 0,  -- 0-100 confidence score
      source_info     JSONB,              -- details about how it was found
      status          TEXT DEFAULT 'pending',  -- pending, approved, rejected
      found_at        TIMESTAMPTZ DEFAULT NOW(),
      reviewed_at     TIMESTAMPTZ,
      reviewed_by     TEXT,
      UNIQUE(type, target_id)
    );

    CREATE INDEX IF NOT EXISTS idx_sass_status ON sass_findings(status);
    CREATE INDEX IF NOT EXISTS idx_sass_type ON sass_findings(type);
    CREATE INDEX IF NOT EXISTS idx_sass_found_at ON sass_findings(found_at DESC);
  `);

  logger.info('[DB] Schema ready');
}

module.exports = { pool, run, getOne, getAll, transaction, initDB };
