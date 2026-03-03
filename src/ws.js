'use strict';

/**
 * WebSocket broadcast server.
 *
 * All connected, authenticated admin clients receive live events:
 *   sass:scan_start   – full scan begun
 *   sass:phase_start  – individual phase started  { phaseNum, phase, totalPhases }
 *   sass:phase_done   – phase finished            { phaseNum, phase, result, durationMs }
 *   sass:finding      – new finding saved         { type, targetId, targetName, confidence }
 *   sass:scan_complete – full scan finished       { results }
 *   sass:scan_error   – scan failed               { error }
 *   scan:start        – group scan started        { scanId, groupId, groupName }
 *   scan:progress     – members fetched so far    { scanId, groupId, groupName, count }
 *   scan:complete     – group scan done           { scanId, groupId, groupName, total }
 *   scan:error        – group scan failed         { scanId, groupId, error }
 */

const { WebSocketServer } = require('ws');
const logger = require('./utils/logger');
const db     = require('./database');

let wss            = null;
const admins       = new Set(); // authenticated sockets only

async function _isValidAdminKey(key) {
  if (!key) return false;
  if (key === process.env.ADMIN_KEY) return true;
  try {
    const row = await db.getOne(
      'SELECT 1 FROM api_keys WHERE key_value = $1 AND is_admin = TRUE AND is_active = TRUE',
      [key]
    );
    return !!row;
  } catch { return false; }
}

function init(server) {
  wss = new WebSocketServer({ server, path: '/ws' });

  wss.on('connection', (socket) => {
    let authed = false;

    // Client must authenticate within 8 seconds or get dropped
    const authTimeout = setTimeout(() => {
      if (!authed) socket.close(4001, 'Auth timeout');
    }, 8_000);

    socket.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (!authed && msg.type === 'auth') {
          if (await _isValidAdminKey(msg.key)) {
            authed = true;
            clearTimeout(authTimeout);
            admins.add(socket);
            socket.send(JSON.stringify({ type: 'auth:ok' }));
            logger.debug('[WS] Admin client connected');
          } else {
            socket.send(JSON.stringify({ type: 'auth:fail' }));
            socket.close(4003, 'Unauthorized');
          }
        }
      } catch { /* ignore malformed messages */ }
    });

    socket.on('close', () => {
      clearTimeout(authTimeout);
      admins.delete(socket);
    });

    socket.on('error', () => {
      admins.delete(socket);
    });
  });

  logger.info(`[WS] WebSocket server ready on /ws (${admins.size} clients)`);
}

/**
 * Broadcast an event to all authenticated admin clients.
 * @param {string} type   Event name e.g. 'sass:phase_start'
 * @param {object} data   Payload
 */
function broadcast(type, data = {}) {
  if (!wss || admins.size === 0) return;
  const msg = JSON.stringify({ type, data, ts: Date.now() });
  for (const socket of admins) {
    if (socket.readyState === 1 /* OPEN */) {
      socket.send(msg, (err) => { if (err) admins.delete(socket); });
    }
  }
}

module.exports = { init, broadcast };
