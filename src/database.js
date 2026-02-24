'use strict';

require('dotenv').config();
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), 'data', 'moderation.db');

// Ensure the data directory exists
const dataDir = path.dirname(path.resolve(DB_PATH));
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new Database(DB_PATH);

// Performance & safety pragmas
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('synchronous = NORMAL');

db.exec(`
  -- Players flagged by Roblox ID (used by game check endpoint)
  CREATE TABLE IF NOT EXISTS flagged_players (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    roblox_id        TEXT    UNIQUE NOT NULL,
    roblox_username  TEXT,
    reason           TEXT    DEFAULT 'NSFW/Condo community member',
    flagged_at       TEXT    DEFAULT (datetime('now')),
    flagged_by       TEXT    DEFAULT 'system',
    source           TEXT    DEFAULT 'manual',
    notes            TEXT
  );

  -- Discord members flagged by Discord ID
  CREATE TABLE IF NOT EXISTS discord_flagged (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    discord_id       TEXT    UNIQUE NOT NULL,
    discord_username TEXT,
    server_id        TEXT,
    server_name      TEXT,
    flagged_at       TEXT    DEFAULT (datetime('now')),
    flagged_by       TEXT    DEFAULT 'system',
    notes            TEXT
  );

  -- API keys for game developers and admins
  CREATE TABLE IF NOT EXISTS api_keys (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    key_value     TEXT    UNIQUE NOT NULL,
    name          TEXT    NOT NULL,
    owner         TEXT,
    is_admin      INTEGER DEFAULT 0,
    is_active     INTEGER DEFAULT 1,
    created_at    TEXT    DEFAULT (datetime('now')),
    last_used     TEXT,
    request_count INTEGER DEFAULT 0
  );

  -- History of all scan jobs
  CREATE TABLE IF NOT EXISTS scan_logs (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    scan_type     TEXT    NOT NULL,
    target_id     TEXT    NOT NULL,
    target_name   TEXT,
    total_found   INTEGER DEFAULT 0,
    status        TEXT    DEFAULT 'pending',
    started_at    TEXT    DEFAULT (datetime('now')),
    completed_at  TEXT,
    error_message TEXT
  );

  -- Roblox groups being watched (auto-rescanned on schedule)
  CREATE TABLE IF NOT EXISTS watched_groups (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id     TEXT    UNIQUE NOT NULL,
    group_name   TEXT,
    added_at     TEXT    DEFAULT (datetime('now')),
    added_by     TEXT    DEFAULT 'admin',
    last_scanned TEXT,
    member_count INTEGER DEFAULT 0,
    auto_rescan  INTEGER DEFAULT 1
  );

  -- Discord servers that have been scanned
  CREATE TABLE IF NOT EXISTS watched_servers (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id    TEXT    UNIQUE NOT NULL,
    server_name  TEXT,
    added_at     TEXT    DEFAULT (datetime('now')),
    added_by     TEXT    DEFAULT 'admin',
    last_scanned TEXT,
    member_count INTEGER DEFAULT 0
  );

  -- Indexes for hot-path lookups
  CREATE INDEX IF NOT EXISTS idx_fp_roblox_id   ON flagged_players(roblox_id);
  CREATE INDEX IF NOT EXISTS idx_df_discord_id  ON discord_flagged(discord_id);
  CREATE INDEX IF NOT EXISTS idx_ak_key_value   ON api_keys(key_value);
  CREATE INDEX IF NOT EXISTS idx_sl_started_at  ON scan_logs(started_at DESC);
`);

module.exports = db;
